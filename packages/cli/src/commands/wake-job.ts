/**
 * What a `workflow wake --watch` started by the installed wake job knows about that job: the
 * job's definition file it follows and the record of its passes.
 * The env files and plugins a watch loaded are followed by every watch, job or not
 * (`watchedInputs`).
 * The job discards the watch's output, so this record is what `wake schedule status`,
 * `trigger check` and `archon update` read. The job's definition sets its launch key in the
 * watch's environment (`SCHEDULE_KEY_ENV`), and only a watch whose key is the installed
 * definition's follows the job: a watch started by hand, a copy of the job's command line,
 * or a watch an earlier definition started follows nothing and records nothing here. The key
 * guards against those accidents, not against someone who sets it on purpose.
 */
import { statSync } from 'node:fs';
import {
  installedScheduleInterval,
  installedScheduleKey,
  nativeScheduleDefinition,
  SCHEDULE_KEY_ENV,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import {
  readWakeLastPass,
  recordWakeLastExit,
  wakeStillFailing,
  wakeLastPassPath,
  writeWakeLastPass,
  type WakeLastPass,
  type WakeRetentionResult,
} from '@archon/core/workflows/wake-last-pass';
import { createLogger, getPluginsPath } from '@archon/paths';
import { installedPluginsPath } from '@archon/plugin-manifest/store';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { archonEnvFiles } from '@archon/paths/env-loader';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { installationOf } from '../utils/cli-program-arguments';
import { engineFingerprint } from '@archon/paths/engine-fingerprint';
import { installedPluginsIdentity, loadedPluginsIdentity } from '../utils/loaded-plugins';
import { drainFailureReasons } from '@archon/core/operations/queued-start-drain';
import { wakeFailureText, workflowWakeScheduleTarget } from './wake-schedule';

/**
 * The wake job's definition file as this watch found it: its path and the file's identity.
 * `lastPass` is where each pass is recorded. Every pass names its writer: `key`, the launch
 * key of the installed definition that started this watch, `installation` (`installationOf`) and
 * `revision`, the engine it loaded (`engineFingerprint`).
 */
export interface FollowedWakeJob {
  path: string;
  identity: string;
  lastPass: string;
  key: string;
  installation: string | undefined;
  revision: string | undefined;
  /** How soon the job starts a watcher that ended again; undefined when its definition does not say. */
  restartSeconds: number | undefined;
}

/** Which file is at `path` now; a file written again in its place is another one. */
function fileIdentity(path: string): string | undefined {
  const found = statSync(path, { throwIfNoEntry: false });
  return found && `${String(found.ino)}:${String(found.mtimeMs)}:${String(found.ctimeMs)}`;
}

/**
 * What a watch loaded once at boot and does not load again: an env file, or the installed
 * plugins. `stop` is the code its change is reported with, and `identity` which one it was.
 */
export interface WatchedInput {
  stop: 'env_changed' | 'plugins_changed';
  path: string;
  identity: string | undefined;
}

/**
 * The install's env files and plugins as a watch loaded them at boot. The continuations it
 * resumes and the starts it prepares run in its process on both, so every watch takes this
 * snapshot: the job's watch stops on a change, so the job restarts it on the new ones, and any
 * other watch warns. `archon update` replaces the binary before the plugins, so a watch started
 * between the two holds providers of the old version until it restarts for them. A one-shot wake
 * ends after its pass, so it follows none.
 */
export function watchedInputs(watch: boolean): WatchedInput[] {
  if (!watch) return [];
  const { user, repo } = archonEnvFiles();
  // A file absent at boot has no identity, so creating it later is a change too.
  const paths = repo === undefined ? [user] : [user, repo];
  return [
    ...paths.map(path => ({ stop: 'env_changed' as const, path, identity: fileIdentity(path) })),
    {
      stop: 'plugins_changed',
      path: installedPluginsPath(getPluginsPath()),
      identity: loadedPluginsIdentity(),
    },
  ];
}

/**
 * The first of `inputs` that is not the one loaded, with its identity now. Only file identities
 * are read, never contents.
 */
export function inputChange(inputs: readonly WatchedInput[]): WatchedInput | undefined {
  for (const input of inputs) {
    const identity =
      input.stop === 'plugins_changed' ? installedPluginsIdentity() : fileIdentity(input.path);
    if (identity !== input.identity) return { ...input, identity };
  }
  return undefined;
}

// Read once: the route's exit record, a start failure and the watch each ask for it.
let launch: { key: string | undefined } | undefined;

/**
 * The launch key this process was started with, taken out of its environment on the first
 * read so nothing it starts, such as a workflow run, inherits it. Set again (even to '')
 * before a later read, it is read again.
 */
function launchKey(): string | undefined {
  if (launch === undefined || SCHEDULE_KEY_ENV in process.env) {
    launch = { key: process.env[SCHEDULE_KEY_ENV] || undefined };
    delete process.env[SCHEDULE_KEY_ENV];
  }
  return launch.key;
}

/**
 * The wake job's definition file, when this watch was started by the definition installed as
 * it starts: its launch key is that definition's. Only launchd stops a running watcher when
 * its job is removed, so the watch stops itself once that file is gone or is another file:
 * `remove` deletes it, and an `install` after a `remove` writes a new one, even before this
 * watch next looks. Any other watch has nothing to follow and never stops for this; the env
 * files and plugins are followed by every watch (`watchedInputs`).
 * `revision` is the engine the watch loaded; `scheduler` reaches a scheduler's files elsewhere.
 */
export async function followedWakeJob(
  watch: boolean,
  revision: string | undefined,
  scheduler: NativeScheduleOptions = {}
): Promise<FollowedWakeJob | undefined> {
  if (!watch) return undefined;
  const launched = launchKey();
  const target = workflowWakeScheduleTarget();
  const path = nativeScheduleDefinition(target, scheduler);
  const identity = path === undefined ? undefined : fileIdentity(path);
  if (path === undefined || identity === undefined) return undefined;
  const key = await installedScheduleKey(target, scheduler);
  // The one rule that decides who writes the job's record: a watch the installed definition
  // started. Every pass it writes carries that definition's key.
  if (key === undefined || launched !== key) return undefined;
  return {
    path,
    identity,
    lastPass: wakeLastPassPath(target),
    key,
    installation: installationOf(archonCliInvocation()),
    revision,
    restartSeconds: await installedScheduleInterval(target, scheduler),
  };
}

/**
 * Why a watch stops (a watch its job follows) or must restart (the engine changed): the codes
 * its `--json` lines carry. A hand-started watch's warning carries a `WatchedInput` code too.
 */
export type WakeWatchStop =
  'job_removed' | 'job_replaced' | WatchedInput['stop'] | 'engine_changed';

/** A watched file that changed and why. Only the file's path is reported, never its contents. */
export interface WakeWatchChange {
  stop: Exclude<WakeWatchStop, 'engine_changed'>;
  path: string;
}

/**
 * Why the watch must stop for its job: the job was removed or replaced, or something it
 * loaded changed (`input`, from `inputChange`). The job checks come first, so a removed job is
 * reported ahead of a change seen in the same check. The job starts a new watch on its interval,
 * which loads everything again.
 */
export function wakeJobChange(
  job: FollowedWakeJob,
  input: WatchedInput | undefined
): WakeWatchChange | undefined {
  const now = fileIdentity(job.path);
  if (now === undefined) return { stop: 'job_removed', path: job.path };
  if (now !== job.identity) return { stop: 'job_replaced', path: job.path };
  return input && { stop: input.stop, path: input.path };
}

/** What a failed write of the record is logged with: its path and the filesystem's error. */
export interface RecordWriteFailure {
  path: string;
  code: string | undefined;
  error: string;
}

/**
 * Records each loop's latest pass for the installed job. Nothing is recorded by a watch that
 * follows no job, nor once the job was removed or replaced, so a pass that ends after
 * `remove` leaves no record behind. A record that cannot be written never fails the pass:
 * the failure is logged once per distinct error, through `warn`, and carried as
 * `lastRecordFailure` into the next record that is written, so `status` shows the gap.
 * `write` stores one record and `warn` logs a failed write; they are parameters so a test can
 * hold a write and see the queue, or fail one and see what is logged.
 */
export function lastPassRecorder(
  job: FollowedWakeJob | undefined,
  write: (path: string, pass: WakeLastPass) => Promise<void> = writeWakeLastPass,
  warn: (failure: RecordWriteFailure) => void = failure =>
    createLogger('cli.wake').warn(failure, 'wake.last_pass_record_failed')
): (
  part: keyof WakeLastPass['parts'],
  ok: boolean,
  errors: readonly string[],
  /** The retention pass's result, kept on its part. */
  result?: WakeRetentionResult
) => Promise<void> {
  const parts: WakeLastPass['parts'] = {};
  let lastFailure: WakeLastPass['lastFailure'];
  let lastRecordFailure: WakeLastPass['lastRecordFailure'];
  // The errors (each its code, or its message without one) logged in the run of failed writes
  // going on now, each once; emptied when a write succeeds, so a recurrence logs again.
  const logged = new Set<string>();
  let failing: WakeLastPass['failing'];
  // What an earlier watcher left, kept: this watcher's records replace the file whole.
  const lastExit =
    job === undefined
      ? undefined
      : readWakeLastPass(job.lastPass).then(read => {
          if (read.kind !== 'read') return undefined;
          failing = read.pass.failing;
          return read.pass.lastExit;
        });
  // One write, which never throws. The failure is read as the write runs, not as the record
  // was built, so a record queued behind a failed write still carries it.
  const attempt = async (path: string, pass: WakeLastPass): Promise<void> => {
    try {
      await write(path, lastRecordFailure ? { ...pass, lastRecordFailure } : pass);
      logged.clear();
    } catch (error) {
      const at = new Date().toISOString();
      const code = (error as NodeJS.ErrnoException).code;
      // Node's filesystem message names the code, the call and the path, and nothing else.
      const text = error instanceof Error ? error.message : String(error);
      lastRecordFailure = {
        since: logged.size > 0 && lastRecordFailure ? lastRecordFailure.since : at,
        at,
        path,
        error: text,
      };
      const key = code ?? text;
      if (!logged.has(key)) warn({ path, code, error: text });
      logged.add(key);
    }
  };
  // The watch's loops record concurrently, and every write goes through one temporary
  // path, so writes take turns.
  let writing: Promise<void> = Promise.resolve();
  return async (part, ok, errors, result) => {
    if (job === undefined || fileIdentity(job.path) !== job.identity) return;
    const at = new Date().toISOString();
    const exited = await lastExit;
    parts[part] = { at, ok, errors: [...errors], ...result };
    if (!ok) lastFailure = { at, errors: [...errors] };
    if (part === 'wake')
      failing = ok ? undefined : wakeStillFailing(failing, at, wakeFailureText(errors));
    const pass: WakeLastPass = {
      at,
      pid: process.pid,
      host: currentProcessOwner.host,
      ok: Object.values(parts).every(entry => entry?.ok !== false),
      // A snapshot of which entries this record saw, so a record still queued behind an
      // earlier write keeps the parts its own `ok` was computed from. A record replaces its
      // part's whole entry and never edits one, so a shallow copy is enough.
      parts: { ...parts },
      ...(lastFailure ? { lastFailure } : {}),
      ...(exited ? { lastExit: exited } : {}),
      ...(failing ? { failing } : {}),
      ...(job.restartSeconds === undefined ? {} : { restartSeconds: job.restartSeconds }),
      key: job.key,
      ...(job.installation ? { installation: job.installation } : {}),
      ...(job.revision ? { revision: job.revision } : {}),
    };
    writing = writing.then(() => attempt(job.lastPass, pass));
    await writing;
  };
}

/**
 * A watch the job started that failed before its first pass, such as on a store it cannot
 * open: recorded as a failed pass, or `status` would keep showing the last record a
 * healthy watcher wrote while every new one fails at start.
 */
export async function recordWakeStartFailure(error: string): Promise<void> {
  await lastPassRecorder(await followedWakeJob(true, engineFingerprint()))('observe', false, [
    error,
  ]);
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
    } catch (error) {
      // The process is exiting, so stderr is the only channel left: the logger may not flush
      // and is silent under --json. The installed job discards it; a watch run by hand shows it.
      const text = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Could not record the watch's exit in ${job.lastPass}: ${text}\n`);
    }
  });
  return { failed: text => void (reason = drainFailureReasons([text])) };
}
