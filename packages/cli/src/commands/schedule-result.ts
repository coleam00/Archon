/**
 * The result record of a scheduled job that runs and ends, as the CLI writes and reads it: the
 * job records how its run ended, and the job's `status` reads it back. The record's shape and
 * place are core's (`schedule-result-record`).
 */
import { unlink } from 'node:fs/promises';
import type { z } from 'zod';
import {
  readScheduleResult,
  scheduleResultPath,
  writeScheduleResult,
  type ScheduleResult,
} from '@archon/core/operations/schedule-result-record';
import { SCHEDULE_KEY_ENV, type NativeScheduleTarget } from '../triggers/native-schedule';
import type { PlainExit } from '../utils/exit-codes';
import type { JobResult } from './schedule-command';

/**
 * Records `result` for `status` and returns the job's exit code. Only a run that a timer started
 * records, with the launch key the timer set; a run by hand records nothing. The key is not
 * checked here: that would mean finding the installed definition, which the scheduler's
 * environment may place elsewhere. `status` compares it.
 */
export async function endScheduledRun(
  target: NativeScheduleTarget,
  result: Omit<ScheduleResult, 'key'>
): Promise<PlainExit> {
  const key = process.env[SCHEDULE_KEY_ENV] || undefined;
  if (key !== undefined) await writeScheduleResult(scheduleResultPath(target), { key, ...result });
  return result.ok ? 0 : 1;
}

/**
 * The installed job's own last result: only a record that its launch key wrote, so one an earlier
 * definition wrote says nothing of this job. `shown` is what `status --json` shows of it, and
 * `textOf` says in words what a run did, or why it failed.
 */
export async function installedJobResult<Result extends ScheduleResult>(
  target: NativeScheduleTarget,
  key: string | undefined,
  schema: z.ZodType<Result>,
  textOf: (record: Result) => string
): Promise<{ result: JobResult; shown: { lastResult?: Result; lastResultUnreadable?: string } }> {
  const read = await readScheduleResult(scheduleResultPath(target), schema);
  if (read.kind === 'unreadable')
    return {
      result: { recorded: false, reason: `its last-result record does not read: ${read.reason}` },
      shown: { lastResultUnreadable: read.reason },
    };
  if (read.kind === 'none' || read.record.key !== key)
    return { result: { recorded: false, reason: 'it has recorded no result yet' }, shown: {} };
  const { record } = read;
  return {
    result: { recorded: true, ok: record.ok, at: record.at, text: textOf(record) },
    shown: { lastResult: record },
  };
}

/** Deletes the job's record, when it has one. */
export async function removeJobResult(target: NativeScheduleTarget): Promise<void> {
  await unlink(scheduleResultPath(target)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}
