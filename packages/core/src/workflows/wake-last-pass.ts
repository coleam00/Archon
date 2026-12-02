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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from '@hono/zod-openapi';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import type { WakerAbsence } from '@archon/workflows/queue-items-without-run';

const partSchema = z.object({ at: z.string(), ok: z.boolean(), errors: z.array(z.string()) });

/**
 * What the watcher's latest retention pass did, beside its errors: the runs it cleared
 * whole, the bytes it freed, each run it kept with why, and each run whose files it could
 * not locate. The installed
 * job discards the watcher's output, so this record is where an operator sees it.
 */
const retentionPartSchema = partSchema.extend({
  runs: z.number().optional(),
  bytes: z.number().optional(),
  kept: z
    .array(z.object({ runId: z.string(), reason: z.string(), detail: z.string().optional() }))
    .optional(),
  unlocated: z.array(z.object({ runId: z.string(), reason: z.string() })).optional(),
});
export type WakeRetentionResult = Required<
  Pick<z.infer<typeof retentionPartSchema>, 'runs' | 'bytes' | 'kept' | 'unlocated'>
>;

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
 * the job record's shape with only a `wake` part. Each kind has its own record, so a reader
 * judges it by its own cadence; both are kept apart from the job's record, so `wake schedule
 * status` and `trigger check` report the job's watcher alone and `remove` leaves them.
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
  await writeWakeLastPass(path, {
    at,
    pid: process.pid,
    host: currentProcessOwner.host,
    ok,
    parts: { wake: { at, ok, errors: [...errors] } },
  });
}

/**
 * How long ago a one-shot waker's last successful scan may be before nothing is read as
 * passing: three runs of a five-minute schedule, so a cron of one-shot wakes at that cadence
 * keeps it fresh. A recurring waker gets three of its own passes (`WAKE_PASS_INTERVAL_MS`).
 */
export const ONCE_STALE_AFTER_MS = 15 * 60_000;

/** A record `wakerAbsence` reads and how old its last scan may be. */
export interface WakerRecord {
  path: string;
  staleAfterMs: number;
}

/** The job's watch and a hand-started watch or server pass recurringly; a one-shot does not. */
export function wakerRecords(archonHome = getArchonHome()): WakerRecord[] {
  const recurring = 3 * WAKE_PASS_INTERVAL_MS;
  return [
    { path: wakeLastPassPath({ id: wakeJobId(), archonHome }), staleAfterMs: recurring },
    { path: wakerPassPath('watch', archonHome), staleAfterMs: recurring },
    { path: wakerPassPath('once', archonHome), staleAfterMs: ONCE_STALE_AFTER_MS },
  ];
}

/**
 * Whether no waker passes on this install, from every waker's record (`wakerRecords`). Only
 * a successful `wake` part is a continuation scan: an `observe`-only record (a watch that
 * failed at start) and a pass whose scan failed are no coverage. Undefined, a waker that may
 * still pass, when a record does not read; when its recorder is not provably gone, which
 * needs the record's host to be this one (a watch or a server settling a long run between
 * passes, or a waker on another host sharing this home); when a successful scan is no older
 * than its record allows; or on PostgreSQL, where another home may wake the shared database
 * and nothing here can tell. Unknown is never absent.
 */
export async function wakerAbsence(
  now: Date,
  records: readonly WakerRecord[] = wakerRecords()
): Promise<WakerAbsence | undefined> {
  // Loaded here so a file-store read does not load the database adapters.
  if ((await import('../db/connection')).getDatabaseType() === 'postgresql') return undefined;
  let lastPass: string | null = null;
  for (const { path, staleAfterMs } of records) {
    const recorded = await readWakeLastPass(path);
    if (recorded.kind === 'unreadable') return undefined;
    if (recorded.kind === 'none') continue;
    const { host, pid, parts } = recorded.pass;
    if (host !== currentProcessOwner.host || !isPidProvablyGone(pid)) return undefined;
    const scan = parts.wake;
    if (scan?.ok !== true) continue;
    if (!(now.getTime() - Date.parse(scan.at) > staleAfterMs)) return undefined;
    if (lastPass === null || Date.parse(scan.at) > Date.parse(lastPass)) lastPass = scan.at;
  }
  return { lastPass };
}
