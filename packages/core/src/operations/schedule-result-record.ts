/**
 * What a scheduled job that runs and ends did in its last run, recorded by the job and read by
 * its `schedule status`. The job's output goes to a log nobody reads, so this record is how an
 * operator tells a failing schedule from a working one. It holds paths, names, refusal codes and
 * messages, never file contents or environment values. The wake job's watcher does not end, so
 * it records its passes instead (`../workflows/wake-last-pass.ts`).
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { mergedCleanupTotalsSchema } from '../services/cleanup/reports';

// Persisted documents older and newer binaries both read: unknown keys are dropped, not refused.
const scheduleResultSchema = z.object({
  /**
   * The launch key of the timer that ran (`ARCHON_SCHEDULE_KEY`). Only a run a timer started
   * records, and `status` reports a record only when this is the installed timer's key, so a
   * run by hand or by an earlier definition is never shown as the installed timer's result.
   */
  key: z.string(),
  at: z.string(),
  /** The run did everything it meant to. */
  ok: z.boolean(),
  /** What the run threw, by message. */
  error: z.string().optional(),
});
export type ScheduleResult = z.infer<typeof scheduleResultSchema>;

/** The home backup's result; `ok` when the backup checked and retention removed all it meant to. */
export const homeBackupResultSchema = scheduleResultSchema.extend({
  to: z.string(),
  keep: z.number(),
  backup: z.object({ path: z.string(), takenAt: z.string() }).optional(),
  /** Why the backup operation refused: its code and message, which name paths, never values. */
  refusal: z.object({ code: z.string(), message: z.string() }).optional(),
  /** What retention removed, by backup name, and what it could not remove, and why. */
  retention: z
    .object({
      removed: z.array(z.string()),
      failed: z.array(z.object({ name: z.string(), reason: z.string() })),
    })
    .optional(),
});
export type HomeBackupResult = z.infer<typeof homeBackupResultSchema>;

/** The merged cleanup's result; `ok` when no project and no worktree failed. */
export const isolationCleanupResultSchema = scheduleResultSchema.extend({
  /** Absent when the run ended on `error`. */
  totals: mergedCleanupTotalsSchema.optional(),
  /** Each project whose cleanup failed, or each of its branches whose removal did. */
  failures: z.array(
    z.object({ project: z.string(), branch: z.string().optional(), error: z.string() })
  ),
});
export type IsolationCleanupResult = z.infer<typeof isolationCleanupResultSchema>;

/** Where the job of `target` records its last run. `schedules/` is never backed up. */
export function scheduleResultPath(target: { id: string; archonHome: string }): string {
  return join(target.archonHome, 'schedules', `${target.id}.last-result.json`);
}

/**
 * The last run's record: `none` before the job first records one, `unreadable` with why for a
 * record that exists but does not read, which is not the same as never having run.
 */
export type ScheduleResultRead<Result extends ScheduleResult> =
  { kind: 'none' } | { kind: 'read'; record: Result } | { kind: 'unreadable'; reason: string };

export async function readScheduleResult<Result extends ScheduleResult>(
  path: string,
  schema: z.ZodType<Result>
): Promise<ScheduleResultRead<Result>> {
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
  const parsed = schema.safeParse(document);
  return parsed.success
    ? { kind: 'read', record: parsed.data }
    : { kind: 'unreadable', reason: z.prettifyError(parsed.error) };
}

/** Replaces the record whole, owner-only, so `status` never reads half of one. */
export async function writeScheduleResult(path: string, record: ScheduleResult): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await replaceFileAsync(path, `${JSON.stringify(record)}\n`, { permissions: 'owner-only' });
}
