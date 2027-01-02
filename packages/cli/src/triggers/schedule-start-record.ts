/**
 * On Windows, when a scheduled job's last start began and how it ended, written by the schedule
 * launcher (`windows-hidden-desktop.ts`) and read by the Task Scheduler backend. launchd and
 * systemd keep this themselves; Task Scheduler sees only the exit of `conhost`, which does not
 * pass on the launcher's. It says how the command ended, never what the job achieved.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import { replaceFile } from '@archon/paths/replace-file';
import type { LastStart } from './native-schedule';

// A persisted document older and newer binaries both read: unknown keys are dropped, not refused.
const startRecordSchema = z.object({
  startedAt: z.string(),
  /** The launcher, which lives until the job's wrapper ends, and its host. */
  pid: z.number(),
  host: z.string(),
  endedAt: z.string().optional(),
  /** The wrapper's exit code. */
  exitCode: z.number().optional(),
  /** Why the launcher could not run the wrapper. */
  error: z.string().optional(),
});
type StartRecord = z.infer<typeof startRecordSchema>;

/** Beside the job's wrapper, `<home>/schedules/<label>.cmd`. */
export function scheduleStartRecordPath(wrapper: string): string {
  return `${wrapper.slice(0, -'.cmd'.length)}.last-start.json`;
}

/** Undefined for a record that is missing or does not read: the start is then unknown. */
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
export function recordScheduleStart(
  path: string
): (end: { exitCode: number } | { error: string }) => void {
  const { pid, host } = currentProcessOwner;
  const started: StartRecord = { startedAt: new Date().toISOString(), pid, host };
  const write = (record: StartRecord): void => replaceFile(path, `${JSON.stringify(record)}\n`);
  write(started);
  return end => {
    const now = readStartRecord(path);
    if (now?.pid !== pid || now.startedAt !== started.startedAt) return;
    write({ ...started, endedAt: new Date().toISOString(), ...end });
  };
}

/** The job's last start, from its record; undefined when none reads. */
export function recordedLastStart(path: string): LastStart | undefined {
  const record = readStartRecord(path);
  if (record === undefined) return undefined;
  const at = record.endedAt ?? record.startedAt;
  if (record.error !== undefined) return { state: 'refused', reason: record.error, at };
  if (record.exitCode !== undefined) return { state: 'exited', code: record.exitCode, at };
  // A pid says something only on the host that wrote it.
  return record.host === currentProcessOwner.host && isPidProvablyGone(record.pid)
    ? { state: 'exited', code: null, reason: 'it was stopped before it ended', at }
    : { state: 'running', at };
}
