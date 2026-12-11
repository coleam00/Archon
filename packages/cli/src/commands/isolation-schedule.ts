/**
 * `archon isolation cleanup schedule`: the OS timer that runs the merged cleanup on an
 * install with no server. A server already sweeps on its own cleanup schedule.
 */
import { createHash } from 'node:crypto';
import { getArchonHome } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { envPath } from '@archon/paths/env-path';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds, validateFlags } from '../utils/command-flags';
import { writeStdout } from '../utils/stdout';
import {
  inspectNativeSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  type NativeScheduleConfig,
} from '../triggers/native-schedule';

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
    programArguments: [...scheduledCliProgramArguments(), 'isolation', 'cleanup', '--merged'],
    // The scheduler enters the directory as a path, so `x/../home` must already be resolved.
    workingDirectory: identity,
    archonHome,
    path: envPath(env) ?? '',
    schedule: { intervalSeconds, runAtLoad: true },
    output: 'log',
    keyed: false,
    removeCommand: 'archon isolation cleanup schedule remove',
    installCommand: `archon isolation cleanup schedule install --interval ${String(intervalSeconds)}`,
  };
}

type Values = Record<string, unknown>;
type Operation = 'install' | 'remove' | 'status';

const USAGE =
  'Usage: archon isolation cleanup schedule <install|remove|status> [--interval <seconds>] [--json]';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseOperation(args: string[]): Operation {
  const [operation] = args;
  if (
    args.length !== 1 ||
    (operation !== 'install' && operation !== 'remove' && operation !== 'status')
  ) {
    throw new Error(USAGE);
  }
  return operation;
}

interface Outcome {
  result: Record<string, unknown>;
  text: string;
}

const NOT_INSTALLED = 'No merged cleanup timer is installed.';

async function install(config: NativeScheduleConfig): Promise<Outcome> {
  const { path, log } = await installNativeSchedule(config);
  const every = String(config.schedule.intervalSeconds);
  return {
    result: { path, log },
    text: `Installed the merged cleanup timer (every ${every}s): ${path}`,
  };
}

async function remove(config: NativeScheduleConfig): Promise<Outcome> {
  const removed = await removeNativeSchedule(config);
  return {
    result: { removed },
    text: removed ? 'Removed the merged cleanup timer.' : NOT_INSTALLED,
  };
}

async function status(config: NativeScheduleConfig): Promise<Outcome> {
  const installed = await inspectNativeSchedule(config);
  if (!installed) return { result: { installed: false }, text: NOT_INSTALLED };
  const result = { installed: true, ...installed };
  const reinstall =
    installed.intervalSeconds === null
      ? 'archon isolation cleanup schedule install'
      : `archon isolation cleanup schedule install --interval ${String(installed.intervalSeconds)}`;
  // Install refuses a definition that differs from the installed one, which an older
  // job's executable can, so the repair is always remove, then install.
  const repair = `Remove it, then install it again: ${config.removeCommand}, then ${reinstall}`;
  if (installed.executableMissing)
    return {
      result,
      text: `The merged cleanup timer runs ${installed.executable}, which no longer exists, so the scheduler cannot start it: ${installed.path}. ${repair}`,
    };
  if (!installed.registered)
    return {
      result,
      text: `The merged cleanup timer is installed, but the scheduler has not loaded it: ${installed.path}. ${repair}`,
    };
  const every =
    installed.intervalSeconds === null ? '' : ` (every ${String(installed.intervalSeconds)}s)`;
  const ran = installed.lastRunAt ? `Last ran ${installed.lastRunAt}` : 'It has not run yet';
  return {
    result,
    text: `The merged cleanup timer is installed${every}: ${installed.path}. ${ran} (output: ${installed.log}).`,
  };
}

const OPERATIONS = { install, remove, status } satisfies Record<
  Operation,
  (config: NativeScheduleConfig) => Promise<Outcome>
>;

async function runOperation(operation: Operation, values: Values): Promise<string> {
  validateFlags(values, operation === 'install' ? ['interval'] : []);
  const interval = parseIntervalSeconds(values, ISOLATION_CLEANUP_INTERVAL_SECONDS);
  const { result, text } = await OPERATIONS[operation](isolationCleanupScheduleConfig(interval));
  if (values.json !== true) return text;
  return JSON.stringify({ ok: true, action: `isolation cleanup schedule ${operation}`, ...result });
}

export async function isolationCleanupScheduleCommand(
  args: string[],
  values: Values
): Promise<number> {
  const json = values.json === true;
  const operation = args[0] ?? '';
  try {
    await writeStdout(`${await runOperation(parseOperation(args), values)}\n`);
    return 0;
  } catch (error) {
    if (json)
      await writeStdout(
        `${JSON.stringify({ ok: false, action: `isolation cleanup schedule ${operation}`.trim(), error: errorMessage(error) })}\n`
      );
    else console.error(errorMessage(error));
    return 1;
  }
}
