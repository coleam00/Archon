/**
 * What the home backup schedule's last run did, recorded by the job (`archon home
 * backup-schedule run`) and read by `status`. The job's output goes to a log nobody reads, so
 * this record is how an operator tells a failing schedule from a working one. It holds paths,
 * backup names, refusal codes and messages, never file contents or environment values.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const recordSchema = z.object({
  /**
   * The launch key of the timer that ran (`ARCHON_SCHEDULE_KEY`). Only a run a timer started
   * records, and `status` reports a record only when this is the installed timer's key, so a
   * run by hand or by an earlier definition is never shown as the installed timer's result.
   */
  key: z.string(),
  at: z.string(),
  /** The backup checked, and retention removed every backup it meant to. */
  ok: z.boolean(),
  to: z.string(),
  keep: z.number(),
  backup: z.object({ path: z.string(), takenAt: z.string() }).optional(),
  /** Why the backup operation refused: its code and message, which name paths, never values. */
  refusal: z.object({ code: z.string(), message: z.string() }).optional(),
  /** What the run threw, by message. */
  error: z.string().optional(),
  /** What retention removed, by backup name, and what it could not remove, and why. */
  retention: z
    .object({
      removed: z.array(z.string()),
      failed: z.array(z.object({ name: z.string(), reason: z.string() })),
    })
    .optional(),
});
export type HomeBackupScheduleRecord = z.infer<typeof recordSchema>;

/** Where the job of `target` records its last run. `schedules/` is never backed up. */
export function homeBackupScheduleRecordPath(target: { id: string; archonHome: string }): string {
  return join(target.archonHome, 'schedules', `${target.id}.last-result.json`);
}

/**
 * The last run's record: `none` before the job first records one, `unreadable` with why for a
 * record that exists but does not read, which is not the same as never having run.
 */
export type HomeBackupScheduleRecordRead =
  | { kind: 'none' }
  | { kind: 'read'; record: HomeBackupScheduleRecord }
  | { kind: 'unreadable'; reason: string };

export async function readHomeBackupScheduleRecord(
  path: string
): Promise<HomeBackupScheduleRecordRead> {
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
  const parsed = recordSchema.safeParse(document);
  return parsed.success
    ? { kind: 'read', record: parsed.data }
    : { kind: 'unreadable', reason: z.prettifyError(parsed.error) };
}

/** Replaces the record whole, owner-only, so `status` never reads half of one. */
export async function writeHomeBackupScheduleRecord(
  path: string,
  record: HomeBackupScheduleRecord
): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
