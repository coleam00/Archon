/**
 * What the wake watcher an install's job runs recorded about its latest pass: the one sign
 * of a watcher that runs but fails. Only the watcher the installed job's definition started
 * writes it (`archon workflow wake --watch`, with that definition's launch key in its
 * environment); `trigger check`, `wake schedule status`, `archon update` and the server read
 * it.
 *
 * Each loop of the watch records its own part; `ok` is false when any part failed.
 * `lastFailure` is this watcher's latest failed pass, kept after later passes succeed: a
 * long-running watch reuses what it read of an unchanged issue, so a label start it failed
 * to record fails one pass and then the passes after it report nothing. `lastExit` is the
 * latest watcher that ended with a failure, kept by the watchers after it: the job discards
 * their output and starts the next one within seconds. `lastRecordFailure` is the latest run
 * of writes of this record the watcher could not make, carried into the next one it makes.
 * `failing` is since when no wake pass has succeeded, across watchers.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from '@hono/zod-openapi';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import { replaceFile, replaceFileAsync } from '@archon/paths/replace-file';
import type { WakerAbsence } from '@archon/workflows/no-waker-item';

const partSchema = z.object({ at: z.string(), ok: z.boolean(), errors: z.array(z.string()) });

/**
 * What the watcher's latest retention pass did, beside its errors: the runs it cleared
 * whole, the bytes it freed, each run it kept with why, each run whose files it could not
 * locate, and the event rows it removed (absent on the file store, which keeps them). The
 * installed job discards the watcher's output, so this record is where an operator sees it.
 */
const retentionPartSchema = partSchema.extend({
  runs: z.number().optional(),
  bytes: z.number().optional(),
  kept: z
    .array(z.object({ runId: z.string(), reason: z.string(), detail: z.string().optional() }))
    .optional(),
  unlocated: z.array(z.object({ runId: z.string(), reason: z.string() })).optional(),
  events: z.number().optional(),
});
export type WakeRetentionResult = Required<
  Pick<z.infer<typeof retentionPartSchema>, 'runs' | 'bytes' | 'kept' | 'unlocated'>
> &
  Pick<z.infer<typeof retentionPartSchema>, 'events'>;

// A persisted document older and newer binaries both read: unknown keys are dropped, not refused.
export const wakeLastPassSchema = z.object({
  at: z.string(),
  pid: z.number(),
  /**
   * The host `pid` ran on (`currentProcessOwner.host`): a pid is provably gone only on its
   * own host. Absent from a record an older binary wrote.
   */
  host: z.string().optional(),
  ok: z.boolean(),
  parts: z.object({
    wake: partSchema.optional(),
    observe: partSchema.optional(),
    /** The latest look at the attention rules. Absent while the watch has followed none. */
    attention: partSchema.optional(),
    /** The run-file retention pass the watch runs every cleanup interval. */
    retention: retentionPartSchema.optional(),
  }),
  lastFailure: z.object({ at: z.string(), errors: z.array(z.string()) }).optional(),
  /**
   * The latest watch that exited with a failure: when, its process, the exit code and the
   * error that ended it, redacted. Absent from a record an older binary wrote.
   */
  lastExit: z
    .object({
      at: z.string(),
      pid: z.number(),
      host: z.string().optional(),
      code: z.number(),
      reason: z.string(),
    })
    .optional(),
  /**
   * The latest run of writes of this record this watcher could not make: `since` is the
   * first failed write of that run, `at` the last, `error` the filesystem's message. A
   * failed write never fails the pass, so the record that is written next carries it, and it
   * is kept for the watcher's life as history: the record shows the gap, and that failures in
   * it went unrecorded. A record that holds it was written, so the gap is over: readers do not
   * count it as a current problem. Absent from a record an older binary wrote.
   */
  lastRecordFailure: z
    .object({ since: z.string(), at: z.string(), path: z.string(), error: z.string() })
    .optional(),
  /**
   * Since when no wake pass has succeeded, the latest failure and its reason: a failed wake pass,
   * or a watcher that exited with a failure. Each watcher keeps it, and a wake pass that succeeds
   * removes it. A failure of another part does not set it. Absent from a record an older binary
   * wrote.
   */
  failing: z.object({ since: z.string(), at: z.string(), reason: z.string() }).optional(),
  /**
   * How soon the scheduler starts the watcher again once it ended, in seconds, from the job's
   * definition. Absent from a record an older binary wrote.
   */
  restartSeconds: z.number().optional(),
  /**
   * The hand-written sources file the watcher loaded. Only an older binary writes it: it shows
   * that such a watcher still runs on that file (`oldSourcesUses`).
   */
  sources: z.string().optional(),
  /**
   * Who wrote the record, so `archon update` and `wake schedule status` can tell the installed
   * job's own watch on the updated code from any other: `key`, the launch key of the job
   * definition that started the watch; `installation`, the install it ran (the CLI's
   * `installationOf`); `revision`, the code it loaded (`engineFingerprint`). Absent from a
   * record an older binary wrote, or when the watch could not name one.
   */
  key: z.string().optional(),
  installation: z.string().optional(),
  revision: z.string().optional(),
});
export type WakeLastPass = z.infer<typeof wakeLastPassSchema>;

/** One wake job per install: its id is keyed on the home's identity (`archonHomeIdentity`). */
export function wakeJobId(archonHome = archonHomeIdentity()): string {
  return `workflow-wake-${createHash('sha256').update(archonHome).digest('hex')}`;
}

/** Where a watcher that follows the installed job records its last pass. */
export function wakeLastPassPath(
  target: { id: string; archonHome: string } = { id: wakeJobId(), archonHome: getArchonHome() }
): string {
  return join(target.archonHome, 'schedules', `${target.id}.last-pass.json`);
}

/**
 * What the last-pass record says: `none` when no watcher has written one, `read` with the
 * pass, or `unreadable` with why, for a record that exists but cannot be read, is not JSON
 * or fails the schema. An unreadable record is not "no pass recorded": a reader that
 * conflated them would report a watcher that writes a broken record as one never run.
 */
export type WakeLastPassRead =
  { kind: 'none' } | { kind: 'read'; pass: WakeLastPass } | { kind: 'unreadable'; reason: string };

/** The last pass recorded for the installed job (`WakeLastPassRead`). */
export async function readWakeLastPass(path = wakeLastPassPath()): Promise<WakeLastPassRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', reason: (error as Error).message };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    return { kind: 'unreadable', reason: `not JSON: ${(error as Error).message}` };
  }
  const parsed = wakeLastPassSchema.safeParse(document);
  return parsed.success
    ? { kind: 'read', pass: parsed.data }
    : { kind: 'unreadable', reason: z.prettifyError(parsed.error) };
}

export type WakeLastExit = NonNullable<WakeLastPass['lastExit']>;

/** `failing` after one more failure at `at`: it keeps since when no wake pass has succeeded. */
export function wakeStillFailing(
  failing: WakeLastPass['failing'],
  at: string,
  reason: string
): NonNullable<WakeLastPass['failing']> {
  return { since: failing?.since ?? at, at, reason };
}

/**
 * Adds `lastExit`, which is a failure, to the record at `path`, synchronously, because it runs
 * as the process exits. A record that is missing or does not read is replaced by one that holds
 * only the exit, as a failed pass with no parts. Creates the record's directory when it is missing.
 */
export function recordWakeLastExit(path: string, lastExit: WakeLastExit): void {
  let pass: WakeLastPass | undefined;
  try {
    pass = wakeLastPassSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    pass = undefined;
  }
  const failing = wakeStillFailing(pass?.failing, lastExit.at, lastExit.reason);
  const { at, pid, host } = lastExit;
  const record: WakeLastPass = {
    ...(pass ?? { at, pid, host, ok: false, parts: {} }),
    lastExit,
    failing,
  };
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, `${JSON.stringify(record)}\n`);
}

/**
 * Replaces the record whole, so a reader never sees half of one, creating its directory
 * when it is missing: a lost `schedules/` directory comes back on the next write.
 */
export async function writeWakeLastPass(path: string, pass: WakeLastPass): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await replaceFileAsync(path, `${JSON.stringify(pass)}\n`);
}

/** How often a recurring waker passes: a watch's wake loop and serve's scheduler. */
export const WAKE_PASS_INTERVAL_MS = 5_000;

/**
 * A waker that does not follow the installed job: `watch` passes every
 * `WAKE_PASS_INTERVAL_MS` (a watch started by hand, `archon serve`'s scheduler), `once` is a
 * one-shot `archon workflow wake` a cron or a person runs, whose schedule, if any, nothing here
 * knows. The pass a followed `workflow run` starts for its own run is neither, and records none.
 */
export type WakerKind = 'watch' | 'once';

/**
 * Where a waker of `kind` that does not follow the installed job records its latest pass, in
 * the job record's shape with only a `wake` part. Each kind has its own record, since
 * `wakerStanding` reads them by different rules; both are kept apart from the job's record,
 * so `wake schedule status` and `trigger check` report the job's watcher alone and `remove`
 * leaves them.
 */
export function wakerPassPath(kind: WakerKind, archonHome = getArchonHome()): string {
  return join(archonHome, 'schedules', `waker-${kind}.last-pass.json`);
}

/** Record a wake pass of a waker of `kind` that does not follow the installed job. */
export async function recordWakePass(
  kind: WakerKind,
  ok: boolean,
  errors: readonly string[],
  path = wakerPassPath(kind)
): Promise<void> {
  const at = new Date().toISOString();
  await writeWakeLastPass(path, {
    at,
    pid: process.pid,
    host: currentProcessOwner.host,
    ok,
    parts: { wake: { at, ok, errors: [...errors] } },
  });
}

/**
 * How old the watch/serve record must be before its gone writer counts: a hand watch and
 * serve's scheduler can both write it, and a live co-writer rewrites it within one pass, so
 * the last writer being gone proves nothing until two passes have gone by.
 */
export const CO_WRITER_GRACE_MS = 2 * WAKE_PASS_INTERVAL_MS;

/**
 * Why a watch/serve record still keeps a waker possible, the first absence condition it
 * fails. The host checks come first, since no wait clears them:
 * - `no_host`: an older Archon wrote it without a host, so its pid cannot be checked;
 * - `other_host`: its pid is on another host, where it cannot be proven gone;
 * - `recent`: it is no older than `CO_WRITER_GRACE_MS`, so a live co-writer may rewrite it;
 * - `pid_live`: it names this host and is past the grace, but its pid is not provably gone.
 */
export type WatchUnproven = 'no_host' | 'other_host' | 'recent' | 'pid_live';

/**
 * Whether a waker passes on this install: `wakerStanding`'s verdict. `present` is a watch or
 * server proven to pass now, `absent` that none can, `unknown` that the records prove neither.
 * Unless absent, `record` names the first record that keeps a waker possible: `store` is a
 * PostgreSQL store, which another home may wake; `watch` is a watch or server record whose
 * writer may still be live, with its last pass and why it still counts; `unreadable` a watch or
 * server record that does not read.
 */
export type WakerVerdict = ({ standing: 'absent' } & WakerAbsence) | WakerNotAbsent;

/** A verdict that does not prove absence, with the record that keeps a waker possible. */
export type WakerNotAbsent = { standing: 'present' | 'unknown' } & (
  | { record: 'store' }
  | { record: 'job' | 'once' | 'unreadable'; path: string }
  | { record: 'watch'; path: string; lastPass: string; reason: WatchUnproven }
);

/**
 * Whether a waker passes on this install, from the records wakers write: the one rule every
 * reader asks.
 *
 * Present is proven only by the watch/serve record: it names this host, is no older than
 * `CO_WRITER_GRACE_MS`, and its pid is not provably gone. No other record hides it. It says
 * that a waker passes, not that a given run's continuation succeeds.
 *
 * Absent is proven only when all of these hold:
 * - the store is not PostgreSQL, where another home may wake the shared database;
 * - no installed job's record exists: its scheduler restarts it, and `wake schedule remove`
 *   deletes the record;
 * - no one-shot record exists: a cron or a person may run it again, and nothing here can know
 *   when;
 * - the watch/serve record is missing, or names this host, is older than
 *   `CO_WRITER_GRACE_MS`, and its pid is provably gone; otherwise the verdict's `reason`
 *   names the first of these that fails.
 *
 * Anything else is unknown, such as a record that does not read, or one an older Archon wrote
 * with no host. Whether a pass succeeded is the record's diagnostic, not evidence either way.
 */
export async function wakerStanding(
  now: Date,
  archonHome = getArchonHome()
): Promise<WakerVerdict> {
  const watchPath = wakerPassPath('watch', archonHome);
  const watch = await readWakeLastPass(watchPath);
  const standing = watch.kind === 'read' && watchPasses(watch.pass, now) ? 'present' : 'unknown';
  // Loaded here so a file-store read does not load the database adapters.
  if ((await import('../db/connection')).getDatabaseType() === 'postgresql')
    return { standing, record: 'store' };
  const jobPath = wakeLastPassPath({ id: wakeJobId(archonHomeIdentity(archonHome)), archonHome });
  if ((await readWakeLastPass(jobPath)).kind !== 'none')
    return { standing, record: 'job', path: jobPath };
  const oncePath = wakerPassPath('once', archonHome);
  if ((await readWakeLastPass(oncePath)).kind !== 'none')
    return { standing, record: 'once', path: oncePath };
  if (watch.kind === 'none') return { standing: 'absent', lastPass: null };
  if (watch.kind === 'unreadable') return { standing, record: 'unreadable', path: watchPath };
  const reason = watchUnproven(watch.pass, now);
  return reason === undefined
    ? { standing: 'absent', lastPass: watch.pass.at }
    : { standing, record: 'watch', path: watchPath, lastPass: watch.pass.at, reason };
}

/** Why a watch/serve record still keeps a waker possible, or undefined once its writer is gone. */
function watchUnproven({ at, host, pid }: WakeLastPass, now: Date): WatchUnproven | undefined {
  if (host === undefined) return 'no_host';
  if (host !== currentProcessOwner.host) return 'other_host';
  if (now.getTime() - Date.parse(at) <= CO_WRITER_GRACE_MS) return 'recent';
  return isPidProvablyGone(pid) ? undefined : 'pid_live';
}

/** Whether a watch/serve record proves its writer passes: recent, on this host, and not gone. */
function watchPasses(pass: WakeLastPass, now: Date): boolean {
  return watchUnproven(pass, now) === 'recent' && !isPidProvablyGone(pass.pid);
}

/** The failed exit that the installed job's record shows after its latest pass, if any. */
function exitSincePass({ at, lastExit }: WakeLastPass): WakeLastExit | undefined {
  return lastExit !== undefined && Date.parse(lastExit.at) >= Date.parse(at) ? lastExit : undefined;
}

/** Whether the watcher `pass` shows last is provably gone; its pid proves that on its own host only. */
function watcherGone(pass: WakeLastPass): boolean {
  const { host, pid } = exitSincePass(pass) ?? pass;
  return host === currentProcessOwner.host && isPidProvablyGone(pid);
}

/**
 * How the installed job's watcher stands, from its record: `failed` when a watcher exited with a
 * failure and none has passed since (`exit`), or the latest pass failed; `stopped` when that pass
 * succeeded and its watcher is provably gone, so the next one is due; else `passed`.
 */
export type WakeJobState =
  | { state: 'failed'; at: string; exit?: WakeLastExit }
  | { state: 'stopped' | 'passed'; at: string };

export function wakeJobState(pass: WakeLastPass): WakeJobState {
  const exit = exitSincePass(pass);
  if (exit !== undefined) return { state: 'failed', at: exit.at, exit };
  const { at, ok } = pass;
  if (!ok) return { state: 'failed', at };
  return { state: watcherGone(pass) ? 'stopped' : 'passed', at };
}

/** How long the wake job fails, or has no watcher, before someone must look. */
const WAKE_JOB_FAILING_AFTER_MS = 5 * 60_000;

/** A wake job that keeps failing (`wakeJobFailure`). */
export type WakeJobFailure =
  | { state: 'failing'; since: string; cause: string }
  /** No watcher passes, and the scheduler started none in its place. */
  | { state: 'stopped'; since: string; cause: null };

/**
 * Whether the installed wake job keeps failing, from its record: the one rule, for the operator's
 * attention list. Undefined while it does not, when no job's record reads, and while another
 * waker is proven to pass (`wakerStanding`).
 *
 * `stopped` is how a job that cannot start Archon shows without asking a scheduler: the last
 * watcher is gone, and the time in which the scheduler starts the next one has passed twice.
 * `failing` counts from the first failure to the latest, so one that the next pass clears is
 * never listed.
 */
export async function wakeJobFailure(
  now: Date,
  archonHome = getArchonHome()
): Promise<WakeJobFailure | undefined> {
  const read = await readWakeLastPass(
    wakeLastPassPath({ id: wakeJobId(archonHomeIdentity(archonHome)), archonHome })
  );
  if (read.kind !== 'read') return undefined;
  const failure = keepsFailing(read.pass, now);
  if (failure === undefined) return undefined;
  return (await wakerStanding(now, archonHome)).standing === 'present' ? undefined : failure;
}

function keepsFailing(pass: WakeLastPass, now: Date): WakeJobFailure | undefined {
  const { at } = exitSincePass(pass) ?? pass;
  const startedBy = 2 * (pass.restartSeconds ?? 0) * 1000;
  if (
    now.getTime() - Date.parse(at) > Math.max(WAKE_JOB_FAILING_AFTER_MS, startedBy) &&
    watcherGone(pass)
  )
    return { state: 'stopped', since: at, cause: null };
  const { failing } = pass;
  if (
    failing === undefined ||
    Date.parse(failing.at) - Date.parse(failing.since) < WAKE_JOB_FAILING_AFTER_MS
  )
    return undefined;
  return { state: 'failing', since: failing.since, cause: failing.reason };
}
