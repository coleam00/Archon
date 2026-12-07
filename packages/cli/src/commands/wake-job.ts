/**
 * What a `workflow wake --watch` started by the installed wake job knows about that job: the
 * job's definition file it follows, the sources file it loaded, and the record of its passes.
 * The job discards the watch's output, so this record is what `wake schedule status` and
 * `trigger check` read. A watch started with no job installed follows nothing and records
 * nothing.
 */
import { statSync } from 'node:fs';
import { nativeScheduleDefinition } from '../triggers/native-schedule';
import {
  readWakeLastPass,
  recordWakeLastExit,
  wakeLastPassPath,
  writeWakeLastPass,
  type WakeLastPass,
  type WakeRetentionResult,
} from '@archon/core/workflows/wake-last-pass';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { drainFailureReasons } from '../utils/install-hosts';
import { workflowWakeScheduleTarget } from './wake-schedule';

/**
 * The wake job's definition file as this watch found it: its path and the file's identity.
 * `sources` is the sources file the watch loaded, when it names one, so an edit to it
 * restarts the watcher on the new configuration; `lastPass` is where each pass is recorded.
 */
export interface FollowedWakeJob {
  path: string;
  identity: string;
  sources?: { path: string; identity: string | undefined };
  lastPass: string;
}

/** Which file is at `path` now; a file written again in its place is another one. */
function fileIdentity(path: string): string | undefined {
  const found = statSync(path, { throwIfNoEntry: false });
  return found && `${String(found.ino)}:${String(found.mtimeMs)}:${String(found.ctimeMs)}`;
}

/**
 * The wake job's definition file, when the job is installed as this watch starts. Only
 * launchd stops a running watcher when its job is removed, so the watch stops itself once
 * that file is gone or is another file: `remove` deletes it, and an `install` after a
 * `remove` writes a new one, even before this watch next looks. A watch started with no job
 * installed has nothing to follow and never stops for this.
 */
export function followedWakeJob(watch: boolean): FollowedWakeJob | undefined {
  if (!watch) return undefined;
  const target = workflowWakeScheduleTarget();
  const path = nativeScheduleDefinition(target);
  const identity = path === undefined ? undefined : fileIdentity(path);
  if (path === undefined || identity === undefined) return undefined;
  const sources = process.env.ARCHON_WEBHOOK_SOURCES?.trim();
  return {
    path,
    identity,
    ...(sources ? { sources: { path: sources, identity: fileIdentity(sources) } } : {}),
    lastPass: wakeLastPassPath(target),
  };
}

/**
 * Why the watch must stop for its job: the job was removed or replaced, or the sources file
 * it loaded changed. The job starts a new watch on its interval, which loads the file again.
 */
export function wakeJobChange(
  job: FollowedWakeJob
): { reason: 'job removed' | 'job replaced' | 'sources changed'; definition: string } | undefined {
  const now = fileIdentity(job.path);
  if (now === undefined) return { reason: 'job removed', definition: job.path };
  if (now !== job.identity) return { reason: 'job replaced', definition: job.path };
  if (job.sources && fileIdentity(job.sources.path) !== job.sources.identity)
    return { reason: 'sources changed', definition: job.sources.path };
  return undefined;
}

/**
 * Records each loop's latest pass for the installed job. Nothing is recorded by a watch that
 * follows no job, nor once the job was removed or replaced, so a pass that ends after
 * `remove` leaves no record behind. A record that cannot be written never fails the pass.
 * `write` stores one record; it is a parameter so a test can hold a write and see the queue.
 */
export function lastPassRecorder(
  job: FollowedWakeJob | undefined,
  write: (path: string, pass: WakeLastPass) => Promise<void> = writeWakeLastPass
): (
  part: keyof WakeLastPass['parts'],
  ok: boolean,
  errors: readonly string[],
  /** The retention pass's result, kept on its part. */
  result?: WakeRetentionResult
) => Promise<void> {
  const parts: WakeLastPass['parts'] = {};
  let lastFailure: WakeLastPass['lastFailure'];
  // The exit of an earlier watcher, kept: this watcher's records replace the file whole.
  const lastExit =
    job === undefined
      ? undefined
      : readWakeLastPass(job.lastPass).then(read =>
          read.kind === 'read' ? read.pass.lastExit : undefined
        );
  // The watch's loops record concurrently, and every write goes through one temporary
  // path, so writes take turns.
  let writing: Promise<void> = Promise.resolve();
  return async (part, ok, errors, result) => {
    if (job === undefined || fileIdentity(job.path) !== job.identity) return;
    const at = new Date().toISOString();
    const exited = await lastExit;
    parts[part] = { at, ok, errors: [...errors], ...result };
    if (!ok) lastFailure = { at, errors: [...errors] };
    const pass: WakeLastPass = {
      at,
      pid: process.pid,
      ok: Object.values(parts).every(entry => entry?.ok !== false),
      // A snapshot of which entries this record saw, so a record still queued behind an
      // earlier write keeps the parts its own `ok` was computed from. A record replaces its
      // part's whole entry and never edits one, so a shallow copy is enough.
      parts: { ...parts },
      ...(lastFailure ? { lastFailure } : {}),
      ...(exited ? { lastExit: exited } : {}),
      ...(job.sources ? { sources: job.sources.path } : {}),
    };
    writing = writing.then(() => write(job.lastPass, pass).catch(() => undefined));
    await writing;
  };
}

/**
 * A watch the job started that failed before its first pass, such as on a sources file that
 * does not load: recorded as a failed pass, or `status` would keep showing the last record a
 * healthy watcher wrote while every new one fails at start.
 */
export async function recordWakeStartFailure(error: string): Promise<void> {
  await lastPassRecorder(followedWakeJob(true))('observe', false, [error]);
}

/**
 * Records in the job's last-pass record why this watch exits with a failure, as it exits,
 * whatever ends it: an error the command reports (`failed`), an uncaught exception, or an
 * unhandled rejection. The engine-changed exit (75) is a restart, not a failure. A watch
 * that follows no job records nothing, as for its passes.
 *
 * Bun ends the process on an unhandled rejection without the uncaught-exception monitor and
 * reports exit code 0 to `exit` listeners, so a rejection is caught here. When another
 * handler is installed, as the compiled binary installs one, that handler decides whether
 * the process exits; otherwise this one exits 1, as Bun would have.
 */
export function recordFatalWakeExit(
  job: FollowedWakeJob | undefined,
  engineChangedExit: number
): { failed: (reason: string) => void } {
  let reason = 'the watch exited with a failure without reporting an error';
  if (job === undefined) return { failed: () => undefined };
  const fatal = (error: unknown, origin: string): void => {
    reason = `${origin}: ${drainFailureReasons([error])}`;
  };
  process.on('uncaughtExceptionMonitor', error => fatal(error, 'uncaught exception'));
  process.on('unhandledRejection', error => {
    fatal(error, 'unhandled rejection');
    if (process.listenerCount('unhandledRejection') === 1) process.exit(1);
  });
  process.on('exit', code => {
    if (code === 0 || code === engineChangedExit) return;
    try {
      recordWakeLastExit(job.lastPass, {
        at: new Date().toISOString(),
        pid: process.pid,
        host: currentProcessOwner.host,
        code,
        reason,
      });
    } catch {
      // Nothing is left to report it to: the process is exiting and its output is discarded.
    }
  });
  return { failed: text => void (reason = drainFailureReasons([text])) };
}
