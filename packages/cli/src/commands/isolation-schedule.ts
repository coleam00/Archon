/**
 * `archon isolation cleanup schedule`: the OS timer that runs the merged cleanup on an
 * install with no server. A server already sweeps on its own cleanup schedule.
 */
import { createHash } from 'node:crypto';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { envPath } from '@archon/paths/env-path';
import {
  isolationCleanupResultSchema,
  type IsolationCleanupResult,
} from '@archon/core/operations/schedule-result-record';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds } from '../utils/command-flags';
import {
  inspectInstalledSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  type NativeScheduleConfig,
} from '../triggers/native-schedule';
import {
  describeLastRun,
  describeScheduleHealth,
  lastRunOf,
  parseScheduleOperation,
  runScheduleCommand,
  type ScheduleOperation,
  type ScheduleOutcome,
} from './schedule-command';
import { cleanupTotalsText } from './isolation-operation-text';
import { installedJobResult, removeJobResult } from './schedule-result';
import type { PlainExit } from '../utils/exit-codes';

/** Six hours. */
export const ISOLATION_CLEANUP_INTERVAL_SECONDS = 21600;

/**
 * One job per install: the id is keyed on the home's identity, so any spelling of
 * `ARCHON_HOME` names the same job, and the job runs from the home because one pass covers
 * every project registered in that install.
 */
export function isolationCleanupScheduleConfig(
  intervalSeconds = ISOLATION_CLEANUP_INTERVAL_SECONDS,
  env: NodeJS.ProcessEnv = process.env
): NativeScheduleConfig {
  const archonHome = getArchonHome(env);
  const identity = archonHomeIdentity(archonHome);
  return {
    id: `isolation-cleanup-${createHash('sha256').update(identity).digest('hex')}`,
    // The job (`isolation-cleanup-job.ts`), which records how each run ended.
    programArguments: [
      ...scheduledCliProgramArguments(),
      'isolation',
      'cleanup',
      'schedule',
      'run',
    ],
    // The scheduler enters the directory as a path, so `x/../home` must already be resolved.
    workingDirectory: identity,
    archonHome,
    path: envPath(env) ?? '',
    schedule: { intervalSeconds, runAtLoad: true },
    output: 'log',
    // A run records its result with this key, so `status` reports only the installed timer's.
    keyed: true,
    removeCommand: 'archon isolation cleanup schedule remove',
    installCommand: `archon isolation cleanup schedule install --interval ${String(intervalSeconds)}`,
  };
}

type Values = Record<string, unknown>;

const NOT_INSTALLED = 'No merged cleanup timer is installed.';

async function install(config: NativeScheduleConfig): Promise<ScheduleOutcome> {
  const { path, log } = await installNativeSchedule(config);
  const every = String(config.schedule.intervalSeconds);
  return {
    result: { path, log },
    text: `Installed the merged cleanup timer (every ${every}s): ${path}`,
  };
}

async function remove(config: NativeScheduleConfig): Promise<ScheduleOutcome> {
  const removed = await removeNativeSchedule(config);
  await removeJobResult(config);
  return {
    result: { removed },
    text: removed ? 'Removed the merged cleanup timer.' : NOT_INSTALLED,
  };
}

/** What the run did, or why it failed. */
function resultText({ error, totals, failures }: IsolationCleanupResult): string {
  if (error !== undefined) return error;
  const failed = failures.map(
    failure =>
      `${failure.project}${failure.branch === undefined ? '' : ` ${failure.branch}`}: ${failure.error}`
  );
  return [...(totals ? [cleanupTotalsText(totals)] : []), ...failed].join('; ');
}

async function status(config: NativeScheduleConfig): Promise<ScheduleOutcome> {
  const inspected = await inspectInstalledSchedule(config);
  if (!inspected) return { result: { installed: false }, text: NOT_INSTALLED };
  const { status: installed, job } = inspected;
  const own = await installedJobResult(config, job?.key, isolationCleanupResultSchema, resultText);
  const lastRun = lastRunOf(installed, own.result);
  const result = { installed: true, ...installed, lastRun, ...own.shown };
  const reinstall =
    installed.intervalSeconds === null
      ? 'archon isolation cleanup schedule install'
      : `archon isolation cleanup schedule install --interval ${String(installed.intervalSeconds)}`;
  const repair = `Remove it, then install it again: ${config.removeCommand}, then ${reinstall}`;
  const ran = describeLastRun(lastRun, own.result, installed, repair);
  const unhealthy = describeScheduleHealth('merged cleanup timer', installed, repair);
  if (unhealthy !== undefined) return { result, text: `${unhealthy}. ${ran}` };
  const every =
    installed.intervalSeconds === null ? '' : ` (every ${String(installed.intervalSeconds)}s)`;
  // Its definition runs `isolation cleanup --merged`, which records nothing.
  const unrecorded =
    job !== undefined && job.key === undefined
      ? ` An earlier release installed it, so it cannot record how its runs end. ${repair}.`
      : '';
  return {
    result,
    text: `The merged cleanup timer is installed${every}: ${installed.path}. ${ran}${unrecorded} Output: ${installed.log}`,
  };
}

const OPERATIONS = { install, remove, status } satisfies Record<
  ScheduleOperation,
  (config: NativeScheduleConfig) => Promise<ScheduleOutcome>
>;

export async function isolationCleanupScheduleCommand(
  args: string[],
  values: Values
): Promise<PlainExit> {
  return runScheduleCommand(
    'isolation cleanup schedule',
    args[0],
    values.json === true,
    async () => {
      const operation = parseScheduleOperation(args);
      const interval = parseIntervalSeconds(values, ISOLATION_CLEANUP_INTERVAL_SECONDS);
      return OPERATIONS[operation](isolationCleanupScheduleConfig(interval));
    }
  );
}
