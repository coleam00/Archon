/**
 * `archon trigger schedule`: the operating system timer that fires one timer binding. The
 * timer's id is keyed on the home's identity (`archonHomeIdentity`), so another spelling of
 * the same home names the same job. `pack bindings --apply` installs and removes timers
 * through `installTimer` and `unscheduleJob` here too.
 */
import { shellWord } from '@archon/paths/shell-word';
import { createHash } from 'node:crypto';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { isRecord } from '@archon/paths/record';
import { replaceFileAsync } from '@archon/paths/replace-file';
import type { TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  checkNativeSchedule,
  inspectNativeSchedule,
  installNativeSchedule,
  type InstalledJob,
  type InstalledSchedule,
  removeNativeSchedule,
  replaceNativeSchedule,
  scheduleId,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { timerProgramArguments } from '../triggers/timer-job';
import { writeJsonLine } from '../utils/stdout';
import { readPackFile } from './pack-apply-plan';
import { withMark } from './pack-apply-standing';
import { fileText } from './pack-generated';
import type { ScheduleOperation } from './schedule-command';

/** A timer binding to install: its file and where the scheduler is. */
export interface TimerRequest {
  config: TriggerConfig;
  /** The binding file, absolute: the timer's job runs `trigger fire --config` with it. */
  configPath: string;
  schedules: NativeScheduleOptions;
  /** Refuses a binding whose run-as user this install does not know. */
  assertKnownRunAsUser: () => Promise<void>;
}

export interface ScheduleRequest extends TimerRequest {
  operation: ScheduleOperation;
}

/** The binding's timer in this install: its id is keyed on the home's identity. */
function timerTarget(config: TriggerConfig): NativeScheduleTarget {
  const id = createHash('sha256')
    .update(
      JSON.stringify([archonHomeIdentity(), config.sourceInstanceId, config.binding.bindingId])
    )
    .digest('hex');
  // The job records the resolved home, as every other process on the install reads it.
  return { id, archonHome: getArchonHome() };
}

export async function scheduleTimer(request: ScheduleRequest): Promise<void> {
  const { operation, config, schedules } = request;
  const target = timerTarget(config);
  const bindingId = config.binding.bindingId;
  if (operation === 'status') {
    // Status needs no schedule, so a timer whose file lost its `schedule` can still be read.
    const status = await inspectNativeSchedule(target, schedules);
    return writeJsonLine({
      bindingId,
      schedule: operation,
      ...(status ? { installed: true, ...status } : { installed: false }),
    });
  }
  if (operation === 'remove')
    return writeJsonLine({
      bindingId,
      schedule: operation,
      removed: await turnOffTimer(request),
    });
  await installTimer(request);
  await writeJsonLine({ bindingId, schedule: operation });
}

/**
 * Removes the binding's timer and marks a pack's file as turned off (`pack-apply-standing`), so
 * no `pack bindings --apply` installs it again. Also when no job was there: the operator said so.
 */
async function turnOffTimer({ config, configPath, schedules }: ScheduleRequest): Promise<boolean> {
  const removed = await removeNativeSchedule(timerTarget(config), schedules);
  const file = config.schedule && (await readPackFile(configPath));
  if (file?.pack !== undefined && isRecord(file.value))
    await replaceFileAsync(configPath, fileText(withMark(file.value, true)));
  return removed;
}

/** The job a timer binding is installed as; throws for a fire-only binding, which has none. */
function timerSchedule({ config, configPath }: TimerRequest): NativeScheduleConfig {
  if (!config.schedule)
    throw new Error(
      `Binding '${config.binding.bindingId}' is fire-only: its configuration has no schedule, so there is no timer to install. Start it with: archon trigger fire --binding ${shellWord(configPath)}`
    );
  const target = timerTarget(config);
  return {
    id: target.id,
    programArguments: timerProgramArguments(configPath),
    workingDirectory: config.binding.launch.cwd,
    archonHome: target.archonHome,
    path: process.env.PATH ?? '',
    schedule: config.schedule,
    output: 'log',
    keyed: false,
    removeCommand: `archon trigger schedule remove --config ${shellWord(configPath)}`,
    installCommand: `archon trigger schedule install --config ${shellWord(configPath)}`,
  };
}

/**
 * Throws why `installTimer` would refuse the binding, without touching the scheduler, so a
 * caller can refuse before it removes the timer this one replaces.
 */
export async function checkTimer(request: TimerRequest): Promise<void> {
  const schedule = timerSchedule(request);
  await request.assertKnownRunAsUser();
  checkNativeSchedule(schedule, request.schedules);
}

/** Installs the binding's timer; an identical one is left alone and a different one refused. */
export async function installTimer(request: TimerRequest): Promise<void> {
  const schedule = timerSchedule(request);
  await request.assertKnownRunAsUser();
  await installNativeSchedule(schedule, request.schedules);
}

/**
 * Replaces an installed job, by the label the scheduler listed, with the binding's timer.
 * A failed install keeps the old job listed (`replaceNativeSchedule`).
 */
export async function replaceTimer(
  job: InstalledSchedule & InstalledJob,
  request: TimerRequest
): Promise<void> {
  const schedule = timerSchedule(request);
  await request.assertKnownRunAsUser();
  await replaceNativeSchedule(
    { id: scheduleId(job.label), archonHome: job.archonHome },
    schedule,
    request.schedules
  );
}

/**
 * Removes an installed job by the label the scheduler listed, not by an id recomputed from
 * its file, so exactly the job `trigger check` found goes. The scheduler stops firing it;
 * a start it already made runs on.
 */
export async function unscheduleJob(
  job: InstalledSchedule & InstalledJob,
  schedules: NativeScheduleOptions
): Promise<void> {
  await removeNativeSchedule({ id: scheduleId(job.label), archonHome: job.archonHome }, schedules);
}
