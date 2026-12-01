/**
 * The latest wake pass on this install: the one sign of a watcher that runs but fails, and
 * the one sign that anything passes at all. The watch the installed job runs records every
 * loop of each pass (`archon workflow wake --watch` under the job); every other waker, a
 * one-shot `archon workflow wake`, a watch started without the job, or `archon serve`'s
 * continuation scheduler, records its `wake` part (`recordWakePass`). `trigger check`,
 * `wake schedule status`, the server and the attention queue's `no_waker` items read it.
 *
 * Each loop of the watch records its own part; `ok` is false when any part failed.
 * `lastFailure` is the job's watcher's latest failed pass, kept after later passes succeed:
 * a long-running watch reuses what it read of an unchanged issue, so a label start it failed
 * to record fails one pass and then the passes after it report nothing.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from '@hono/zod-openapi';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { isPidProvablyGone } from '@archon/paths/process-owner';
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

/** Where every waker on the install records its last pass. */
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

/**
 * Record a pass of a waker that does not follow the installed job: its `wake` part, the
 * time and its pid. The other parts, `lastFailure` and `sources` stay as the job's watcher
 * wrote them, since only it runs those loops.
 */
export async function recordWakePass(
  ok: boolean,
  errors: readonly string[],
  path = wakeLastPassPath()
): Promise<void> {
  const recorded = await readWakeLastPass(path);
  const earlier = recorded.kind === 'read' ? recorded.pass : undefined;
  const at = new Date().toISOString();
  const parts = { ...earlier?.parts, wake: { at, ok, errors: [...errors] } };
  await mkdir(dirname(path), { recursive: true });
  await writeWakeLastPass(path, {
    ...earlier,
    at,
    pid: process.pid,
    ok: Object.values(parts).every(part => part?.ok !== false),
    parts,
  });
}

/**
 * How old the last pass of a waker whose process is gone may be before nothing is read as
 * passing: three passes of a one-minute schedule, the shortest interval cron and Task
 * Scheduler repeat at, so a cron of one-shot wakes keeps it fresh.
 */
export const WAKER_STALE_AFTER_MS = 3 * 60_000;

/**
 * Whether no waker passes on this install, by its last-pass record: none was recorded, or
 * the last one was recorded by a process that is provably gone, longer than
 * `WAKER_STALE_AFTER_MS` ago. A record that does not read, a recording process that may
 * still run (a watch or a server settling a long run between passes), and a recent pass
 * are all a waker that may still pass, so they are undefined: unknown is never absent.
 */
export async function wakerAbsence(
  now: Date,
  path = wakeLastPassPath()
): Promise<WakerAbsence | undefined> {
  const recorded = await readWakeLastPass(path);
  if (recorded.kind === 'none') return { lastPass: null };
  if (recorded.kind === 'unreadable') return undefined;
  const { at, pid } = recorded.pass;
  if (!isPidProvablyGone(pid)) return undefined;
  return now.getTime() - Date.parse(at) >= WAKER_STALE_AFTER_MS ? { lastPass: at } : undefined;
}
