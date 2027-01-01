/**
 * Which files the installed timers of this ARCHON_HOME fire: the one read of the native
 * scheduler for `trigger check`, `pack bindings --apply` and a rule fired by name.
 */
import { getArchonHome } from '@archon/paths';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import {
  type InstalledJob,
  type InstalledSchedule,
  listNativeSchedules,
  type NativeScheduleOptions,
} from './native-schedule';
import { timerConfigPath } from './timer-job';

/** An installed timer job, readable, and the file it fires. */
export interface TimerJob {
  job: InstalledSchedule & InstalledJob;
  configPath: string;
}

/** A job whose definition does not read, so what it fires cannot be told. */
export interface UnreadableJob {
  job: InstalledSchedule & { unreadable: string };
  configPath: null;
}

/** What is wrong with a job that does not read, and its fix. */
export function unreadableJobReport({ job }: UnreadableJob): TriggerFileReport {
  return {
    file: job.definition,
    reason: `${job.unreadable}, so what it runs cannot be told`,
    fix: `fix it, or remove the job by hand: ${job.removeByHand}`,
  };
}

export async function installedTimers(
  schedules: NativeScheduleOptions
): Promise<(TimerJob | UnreadableJob)[]> {
  const timers: (TimerJob | UnreadableJob)[] = [];
  for (const job of await listNativeSchedules(getArchonHome(), schedules)) {
    if ('unreadable' in job) {
      timers.push({ job, configPath: null });
      continue;
    }
    const configPath = timerConfigPath(job.programArguments);
    // Not a trigger timer: another native job of this install (wake, isolation cleanup, home backup).
    if (configPath !== undefined) timers.push({ job, configPath });
  }
  return timers;
}
