/**
 * On Windows, how a scheduled job's last start ended. launchd and systemd keep this themselves;
 * Task Scheduler sees only the exit of `conhost`, which does not pass on the launcher's. So the
 * schedule launcher (`windows-hidden-desktop.ts`) records each start, and Task Scheduler says
 * whether that record is of its last one: when Archon itself cannot start, nothing is recorded.
 * It says how the command ended, never what the job achieved.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { replaceFile } from '@archon/paths/replace-file';
import type { LastStart } from './native-schedule';

// A persisted document older and newer binaries both read: unknown keys are dropped, not refused.
const startRecordSchema = z.object({
  startedAt: z.string(),
  /** The launcher, which lives until the job's wrapper ends. */
  pid: z.number(),
  endedAt: z.string().optional(),
  /** The wrapper's exit code. */
  exitCode: z.number().optional(),
  /** Why the launcher could not run the wrapper. */
  error: z.string().optional(),
});
type StartRecord = z.infer<typeof startRecordSchema>;

/** How a start ended: the wrapper's exit code, or why the launcher could not run it. */
export type ScheduleEnd = { exitCode: number } | { error: string };

/** What Task Scheduler says of a task that has run: when it last started it, and if it runs now. */
export interface TaskRun {
  startedAt: string;
  running: boolean;
}

/** Beside the job's wrapper, `<home>/schedules/<label>.cmd`. */
export function scheduleStartRecordPath(wrapper: string): string {
  return `${wrapper.slice(0, -'.cmd'.length)}.last-start.json`;
}

/** Undefined for a record that is missing or does not read: how the start ended is then unknown. */
function readStartRecord(path: string): StartRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return startRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Records that the job starts now, and returns what records its end. The end is written only
 * while the record is still this start's: removing the job deletes it, and a job installed
 * again starts before the watcher of the removed one has ended.
 */
export function recordScheduleStart(path: string): (end: ScheduleEnd) => void {
  const { pid } = process;
  const started: StartRecord = { startedAt: new Date().toISOString(), pid };
  const write = (record: StartRecord): void => replaceFile(path, `${JSON.stringify(record)}\n`);
  write(started);
  return end => {
    const now = readStartRecord(path);
    if (now?.pid !== pid || now.startedAt !== started.startedAt) return;
    write({ ...started, endedAt: new Date().toISOString(), ...end });
  };
}

/**
 * How `run`, the task's last, ended. The record is of an earlier run when that one was over
 * before `run` started, which then never reached the launcher's record. The record's end is what
 * counts: a tick that Task Scheduler ignores because the job still runs is no new run.
 */
export function lastStartOf(run: TaskRun, path: string): LastStart {
  if (run.running) return { state: 'running' };
  const record = readStartRecord(path);
  if (record === undefined)
    return {
      state: 'unrecorded',
      reason: `Task Scheduler started it at ${run.startedAt}, and nothing recorded how it ended`,
      at: run.startedAt,
    };
  const at = record.endedAt ?? record.startedAt;
  if (Date.parse(at) < Date.parse(run.startedAt))
    return {
      state: 'refused',
      reason: "its command ended before Archon's schedule launcher recorded a start",
      at: run.startedAt,
    };
  if (record.error !== undefined) return { state: 'refused', reason: record.error, at };
  return record.exitCode === undefined
    ? { state: 'exited', code: null, reason: 'it was stopped before it ended', at }
    : { state: 'exited', code: record.exitCode, at };
}
