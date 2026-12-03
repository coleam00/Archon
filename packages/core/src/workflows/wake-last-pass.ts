/**
 * What the wake watcher an install's job runs recorded about its latest pass: the one sign
 * of a watcher that runs but fails. The watcher writes it (`archon workflow wake --watch`
 * under the installed job); `trigger check`, `wake schedule status` and the server read it.
 *
 * Each loop of the watch records its own part; `ok` is false when any part failed.
 * `lastFailure` is this watcher's latest failed pass, kept after later passes succeed: a
 * long-running watch reuses what it read of an unchanged issue, so a label start it failed
 * to record fails one pass and then the passes after it report nothing.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '@hono/zod-openapi';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import type { WakerAbsence } from '@archon/workflows/queue-items-without-run';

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

/**
 * A writer other than the record's latest pass. Two wakers can share a record (a hand
 * `--watch` and serve's scheduler), and the last writer alone proves nothing about the other.
 */
const wakeWriterSchema = z.object({
  at: z.string(),
  pid: z.number(),
  /**
   * `currentProcessOwner.host`, or `UNKNOWN_HOST` for a pass an older binary wrote without
   * one: that writer cannot be attributed to a host, so it is never provably gone.
   */
  host: z.string(),
});

/** The host of a pass an older binary wrote: unknown, so never this host's, so never gone. */
const UNKNOWN_HOST = 'unknown';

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
    /** The run-file retention pass the watch runs every cleanup interval. */
    retention: retentionPartSchema.optional(),
  }),
  lastFailure: z.object({ at: z.string(), errors: z.array(z.string()) }).optional(),
  /** The sources file the watcher loaded, so a reader can tell what the job observes. */
  sources: z.string().optional(),
  /**
   * Every writer whose pass is still evidence besides the top-level one, keyed by
   * `host:pid`. The top-level pass is the latest writer, so it is not repeated here; a
   * reader that does not know the field reads that pass, which is what an older binary
   * wrote and still writes.
   */
  writers: z.record(z.string(), wakeWriterSchema).optional(),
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
  | { kind: 'none' }
  | { kind: 'read'; pass: WakeLastPass }
  | { kind: 'unreadable'; reason: string };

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

/** Replaces the record whole, so a reader never sees half of one. */
export async function writeWakeLastPass(path: string, pass: WakeLastPass): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(pass)}\n`);
  await rename(temporary, path);
}

/** How often a recurring waker passes: a watch's wake loop and serve's scheduler. */
export const WAKE_PASS_INTERVAL_MS = 5_000;

/**
 * A waker that does not follow the installed job: `watch` passes every
 * `WAKE_PASS_INTERVAL_MS` (a watch started by hand, `archon serve`'s scheduler), `once` is a
 * one-shot `archon workflow wake`, whose schedule, if any, nothing here knows.
 */
export type WakerKind = 'watch' | 'once';

/**
 * Where a waker of `kind` that does not follow the installed job records its latest pass, in
 * the job record's shape with only a `wake` part. Each kind has its own record, since
 * `wakerAbsence` reads them by different rules; both are kept apart from the job's record,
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
  await mkdir(dirname(path), { recursive: true });
  const own = { at, pid: process.pid, host: currentProcessOwner.host };
  await withWakeRecordLock(path, async () => {
    const writers = await writersToKeep(path, own);
    await writeWakeLastPass(path, {
      ...own,
      ok,
      parts: { wake: { at, ok, errors: [...errors] } },
      writers,
    });
  });
}

/**
 * How long a pass waits for another waker's update. One update reads and writes a small
 * file, so contention is fleeting; waiting longer than a pass is pointless.
 */
const WAKE_RECORD_LOCK_WAIT_MS = 1_000;

/**
 * A lock this old belongs to a process that died holding it: no update takes a second.
 * Reclaiming it is safe because the writer that takes it merges the record again.
 */
const WAKE_RECORD_LOCK_STALE_MS = 30_000;

/**
 * Serializes record updates across wakers: the read `writersToKeep` merges and the write
 * that publishes it must not interleave, or the later writer erases a peer it never saw.
 */
async function withWakeRecordLock<T>(path: string, update: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      await writeFile(lock, `${String(process.pid)}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held = 0;
      try {
        held = Date.now() - (await stat(lock)).mtimeMs;
      } catch (statError) {
        // Released between the failed create and the stat: try again now.
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
      }
      if (held > WAKE_RECORD_LOCK_STALE_MS) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() - started > WAKE_RECORD_LOCK_WAIT_MS) {
        throw new Error(`wake last-pass record is locked at ${lock}`, { cause: error });
      }
      await delay(10);
    }
  }
  try {
    return await update();
  } finally {
    await rm(lock, { force: true });
  }
}

/**
 * The peers this pass keeps: the previous top-level pass once it names another writer, plus
 * every peer a newer pass left, less the writers provably gone. This pass is not included:
 * it is the record's top-level fields.
 */
async function writersToKeep(
  path: string,
  own: { at: string; pid: number; host: string }
): Promise<Record<string, z.infer<typeof wakeWriterSchema>>> {
  const previous = await readWakeLastPass(path);
  if (previous.kind !== 'read') return {};
  const writers: Record<string, z.infer<typeof wakeWriterSchema>> = {
    ...previous.pass.writers,
  };
  const before = {
    at: previous.pass.at,
    pid: previous.pass.pid,
    host: previous.pass.host ?? UNKNOWN_HOST,
  };
  const beforeKey = writerKey(before);
  if (beforeKey !== writerKey(own)) writers[beforeKey] ??= before;
  for (const [key, writer] of Object.entries(writers))
    if (writerProvablyGone(writer, Date.parse(own.at))) delete writers[key];
  return writers;
}

function writerKey(writer: { host: string; pid: number }): string {
  return `${writer.host}:${String(writer.pid)}`;
}

/**
 * How old the watch/serve record must be before its gone writer counts: a hand watch and
 * serve's scheduler can both write it, and a live co-writer rewrites it within one pass, so
 * the last writer being gone proves nothing until two passes have gone by.
 */
export const CO_WRITER_GRACE_MS = 2 * WAKE_PASS_INTERVAL_MS;

/**
 * Whether this install provably has no waker that can pass, from the records wakers write.
 * Absence is proven only when all of these hold; anything else is unknown, and unknown is
 * never absent:
 * - the store is not PostgreSQL, where another home may wake the shared database;
 * - no installed job's record exists: its scheduler restarts it, and `wake schedule remove`
 *   deletes the record;
 * - no one-shot record exists: a cron or a person may run it again, and nothing here can know
 *   when;
 * - the watch/serve record is missing, or every writer it names — its latest pass and every
 *   peer — is on this host, older than `CO_WRITER_GRACE_MS`, and provably gone. The writers
 *   are the processes that wrote it, so a peer still mid-pass is not erased by one that exits.
 * A record that does not read, or one an older Archon wrote with no host, is unknown. Whether
 * a pass succeeded is the record's diagnostic, not evidence either way.
 */
export async function wakerAbsence(
  now: Date,
  archonHome = getArchonHome()
): Promise<WakerAbsence | undefined> {
  // Loaded here so a file-store read does not load the database adapters.
  if ((await import('../db/connection')).getDatabaseType() === 'postgresql') return undefined;
  const job = await readWakeLastPass(
    wakeLastPassPath({ id: wakeJobId(archonHomeIdentity(archonHome)), archonHome })
  );
  if (job.kind !== 'none') return undefined;
  if ((await readWakeLastPass(wakerPassPath('once', archonHome))).kind !== 'none') return undefined;
  const watch = await readWakeLastPass(wakerPassPath('watch', archonHome));
  if (watch.kind === 'none') return { lastPass: null };
  if (watch.kind === 'unreadable') return undefined;
  return everyWriterGone(now, watch.pass) ? { lastPass: watch.pass.at } : undefined;
}

/** Whether every writer this record names, including its latest pass, is provably gone. */
function everyWriterGone(now: Date, pass: WakeLastPass): boolean {
  return [pass, ...Object.values(pass.writers ?? {})].every(writer =>
    writerProvablyGone(writer, now.getTime())
  );
}

/** The one same-host, grace and pid-gone proof pruning and absence both use. */
function writerProvablyGone(
  writer: { at: string; pid: number; host?: string },
  nowMs: number
): boolean {
  return (
    writer.host === currentProcessOwner.host &&
    nowMs - Date.parse(writer.at) > CO_WRITER_GRACE_MS &&
    isPidProvablyGone(writer.pid)
  );
}
