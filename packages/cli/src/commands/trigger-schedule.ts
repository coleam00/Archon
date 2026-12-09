/**
 * `archon trigger schedule`: the operating system timer that fires one timer binding. The
 * timer's id is keyed on the home's identity (`archonHomeIdentity`), so another spelling of
 * the same home names the same job.
 */
import { createHash } from 'node:crypto';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import type { TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  inspectNativeSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  shellQuote,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { writeJsonLine } from '../utils/stdout';

export type ScheduleOperation = 'install' | 'remove' | 'status';

export interface ScheduleRequest {
  operation: ScheduleOperation;
  config: TriggerConfig;
  /** The binding file, absolute: the timer's job runs `trigger fire --config` with it. */
  configPath: string;
  schedules: NativeScheduleOptions;
  /** Install only: refuses a binding whose run-as user this install does not know. */
  assertKnownRunAsUser: () => Promise<void>;
}

/** The id of the binding's timer in the install whose identity is `identity`. */
function timerId(identity: string, config: TriggerConfig): string {
  return createHash('sha256')
    .update(JSON.stringify([identity, config.sourceInstanceId, config.binding.bindingId]))
    .digest('hex');
}

export async function scheduleTimer(request: ScheduleRequest): Promise<void> {
  const { operation, config, schedules } = request;
  // The job records the home as spelled, as every other process on the install reads it.
  const target = { id: timerId(archonHomeIdentity(), config), archonHome: getArchonHome() };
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
      removed: await removeNativeSchedule(target, schedules),
    });
  await installTimer(request, target);
  await writeJsonLine({ bindingId, schedule: operation });
}

async function installTimer(request: ScheduleRequest, target: NativeScheduleTarget): Promise<void> {
  const { config, configPath, schedules } = request;
  const bindingId = config.binding.bindingId;
  if (!config.schedule)
    throw new Error(
      `Binding '${bindingId}' is fire-only: its configuration has no schedule, so there is no timer to install. Start it with: archon trigger fire --binding ${shellQuote(configPath)}`
    );
  await request.assertKnownRunAsUser();
  const [executable, ...prefix] = scheduledCliProgramArguments();
  await installNativeSchedule(
    {
      id: target.id,
      // `--config`, not `--binding`: the job an earlier release installed under this id spells
      // it that way, and a reinstall compares the definitions before replacing one.
      programArguments: [executable, ...prefix, 'trigger', 'fire', '--config', configPath],
      workingDirectory: config.binding.launch.cwd,
      archonHome: target.archonHome,
      path: process.env.PATH ?? '',
      schedule: config.schedule,
      output: 'log',
      removeCommand: `archon trigger schedule remove --config ${shellQuote(configPath)}`,
      installCommand: `archon trigger schedule install --config ${shellQuote(configPath)}`,
    },
    schedules
  );
}
