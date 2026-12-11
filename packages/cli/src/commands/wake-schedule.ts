/**
 * `archon workflow wake schedule`: the OS job that keeps `archon workflow wake --watch`
 * running on an install with no server, so its observing sources are read.
 *
 * The job is an ordinary native schedule, not a long-lived service. Every backend starts
 * the command on an interval and never starts a second copy while one runs: launchd by its
 * own rule, systemd because a timer cannot start a `oneshot` unit that is still activating,
 * and Task Scheduler by `IgnoreNew` (the schedule launcher waits for the wrapper, so the
 * task instance lasts as long as the watcher). So the interval is how soon a watcher that
 * exited, for any reason, is started again.
 */
import { readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  readWakeLastPass,
  wakeJobId,
  wakeLastPassPath,
  type WakeLastPass,
} from '@archon/core/workflows/wake-last-pass';
import { getArchonHome } from '@archon/paths';
import { WAKE_SCHEDULE_INSTALL_COMMAND } from '@archon/workflows/queue-items-without-run';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds, validateFlags } from '../utils/command-flags';
import { writeStdout } from '../utils/stdout';
import {
  inspectNativeSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
  type ScheduledExecutable,
} from '../triggers/native-schedule';

// Owned by the engine, whose `no_waker` attention item names it too.
export { WAKE_SCHEDULE_INSTALL_COMMAND };

/** Task Scheduler repeats a task in whole minutes only, from one minute. */
export function defaultWakeIntervalSeconds(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 60 : 5;
}

/**
 * One job per install: the id is keyed on the home's identity, so any spelling of
 * `ARCHON_HOME` names the same job. The job records the home as spelled, as every other
 * process on the install reads it.
 */
export function workflowWakeScheduleTarget(): NativeScheduleTarget {
  return { id: wakeJobId(archonHomeIdentity()), archonHome: getArchonHome() };
}

/**
 * Whether the install's own env file sets ARCHON_WEBHOOK_SOURCES. The watch the job starts
 * reads that file, so the job needs no `--sources` of its own, and a job installed that way
 * renders exactly as it did before `--sources` existed.
 */
function homeEnvNamesSources(archonHome: string): boolean {
  let contents: string;
  try {
    contents = readFileSync(join(archonHome, '.env'), 'utf8');
  } catch {
    return false;
  }
  return /^\s*(?:export\s+)?ARCHON_WEBHOOK_SOURCES\s*=\s*\S/m.test(contents);
}

export function workflowWakeScheduleConfig(
  intervalSeconds = defaultWakeIntervalSeconds()
): NativeScheduleConfig {
  const { id, archonHome } = workflowWakeScheduleTarget();
  const [executable, ...prefix] = scheduledCliProgramArguments();
  // The job sets only ARCHON_HOME and PATH, so a sources file only this shell names travels
  // as an argument. Otherwise the job could read it only from ARCHON_HOME/.env, which every
  // process on the install loads, a server included, and which wins over a process's own
  // environment, so a server sharing the home could not leave observing to the job.
  const sources = homeEnvNamesSources(archonHome)
    ? undefined
    : process.env.ARCHON_WEBHOOK_SOURCES?.trim();
  return {
    id,
    programArguments: [
      executable,
      ...prefix,
      'workflow',
      'wake',
      '--watch',
      // Marks the watch as the one this job started, the only one that writes its record.
      '--scheduled',
      '--json',
      ...(sources ? ['--sources', resolve(sources)] : []),
    ],
    // The scheduler enters the directory as a path, so `x/../home` must already be resolved.
    workingDirectory: archonHomeIdentity(archonHome),
    archonHome,
    path: process.env.PATH ?? '',
    schedule: { intervalSeconds, runAtLoad: true },
    // A watcher writes a line every pass, forever; a log of it would only grow.
    output: 'discard',
    removeCommand: 'archon workflow wake schedule remove',
    installCommand: `${WAKE_SCHEDULE_INSTALL_COMMAND} --interval ${String(intervalSeconds)}`,
  };
}

const failureText = (errors: readonly string[]): string =>
  errors.join('; ') || 'run archon workflow wake --json to see why';

/**
 * For an operator: when the last pass ran, when and why this watcher last failed one, when
 * it could not record its passes, and the latest watcher that exited with a failure, which
 * the job then started again.
 */
export function describeWakeLastPass(pass: WakeLastPass): string {
  const exit = pass.lastExit;
  const exited = exit
    ? ` A watcher (pid ${String(exit.pid)}) exited with code ${String(exit.code)} at ${exit.at}: ${exit.reason}.`
    : '';
  const gap = pass.lastRecordFailure;
  const unrecorded = gap
    ? ` It could not record its passes from ${gap.since} to ${gap.at} in ${gap.path}, so failures in that time went unreported: ${gap.error}.`
    : '';
  return `${describePasses(pass)}${unrecorded}${exited}`;
}

function describePasses(pass: WakeLastPass): string {
  const last = pass.ok
    ? `Its last pass, at ${pass.at}, succeeded.`
    : `Its last pass, at ${pass.at}, failed: ${failureText(
        Object.values(pass.parts).flatMap(part =>
          part === undefined || part.ok ? [] : part.errors
        )
      )}.`;
  if (pass.ok && pass.lastFailure)
    return `${last} It failed a pass at ${pass.lastFailure.at}: ${failureText(pass.lastFailure.errors)}. A start that pass could not record may not be tried again until the watcher restarts.`;
  return last;
}

type Values = Record<string, unknown>;
type Operation = 'install' | 'remove' | 'status';

const USAGE =
  'Usage: archon workflow wake schedule <install|remove|status> [--interval <seconds>] [--json]';
const NOT_INSTALLED = 'No wake watcher job is installed.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Outcome {
  result: Record<string, unknown>;
  text: string;
}

async function install(config: NativeScheduleConfig): Promise<Outcome> {
  const { path } = await installNativeSchedule(config);
  const every = String(config.schedule.intervalSeconds);
  return {
    result: { path },
    text: `Installed the wake watcher job (restarted within ${every}s when it exits): ${path}`,
  };
}

async function remove(config: NativeScheduleConfig): Promise<Outcome> {
  const removed = await removeNativeSchedule(config);
  await unlink(wakeLastPassPath(config)).catch(() => undefined);
  return {
    result: { removed },
    text: removed ? 'Removed the wake watcher job.' : NOT_INSTALLED,
  };
}

/**
 * The wake job as the scheduler and its watcher record it: not installed, or installed (and
 * loaded by the scheduler or not) with the last record its watcher wrote, or why that record
 * did not read. `lastWakePass` is the watcher's latest completed wake pass: a record holds
 * each loop of the process that wrote it, and its retention loop can write one before the
 * first wake pass, so a record is not by itself proof that wakes run.
 */
export type WakeJob =
  | { installed: false }
  | (ScheduledExecutable & {
      installed: true;
      path: string;
      registered: boolean;
      /** The interval the definition holds; `null` when it is not a file Archon wrote. */
      intervalSeconds: number | null;
      lastPass?: WakeLastPass;
      lastWakePass?: { pid: number; at: string; ok: boolean };
      lastPassUnreadable?: string;
    });

/** Read the wake job of this install (`WakeJob`). */
export async function readWakeJob(
  config: NativeScheduleConfig = workflowWakeScheduleConfig(),
  scheduler: NativeScheduleOptions = {}
): Promise<WakeJob> {
  const installed = await inspectNativeSchedule(config, scheduler);
  if (!installed) return { installed: false };
  const { path, registered, intervalSeconds, executable, executableMissing } = installed;
  const recorded = await readWakeLastPass(wakeLastPassPath(config));
  const scheduled: ScheduledExecutable =
    executable === null
      ? { executable, executableMissing: false }
      : { executable, executableMissing };
  return {
    installed: true,
    path,
    registered,
    intervalSeconds,
    ...scheduled,
    ...(recorded.kind === 'read' ? { lastPass: recorded.pass } : {}),
    ...(recorded.kind === 'read' && recorded.pass.parts.wake
      ? {
          lastWakePass: {
            pid: recorded.pass.pid,
            at: recorded.pass.parts.wake.at,
            ok: recorded.pass.parts.wake.ok,
          },
        }
      : {}),
    ...(recorded.kind === 'unreadable' ? { lastPassUnreadable: recorded.reason } : {}),
  };
}

async function status(config: NativeScheduleConfig): Promise<Outcome> {
  const job = await readWakeJob(config);
  if (!job.installed) return { result: { installed: false }, text: NOT_INSTALLED };
  const { path, registered, intervalSeconds, executable, executableMissing } = job;
  const reinstall =
    intervalSeconds === null
      ? WAKE_SCHEDULE_INSTALL_COMMAND
      : `${WAKE_SCHEDULE_INSTALL_COMMAND} --interval ${String(intervalSeconds)}`;
  // Install refuses a definition that differs from the installed one, which an older
  // job's executable can, so the repair is always remove, then install.
  const repair = `Remove it, then install it again: ${config.removeCommand}, then ${reinstall}`;
  if (executableMissing)
    return {
      result: job,
      text: `The wake watcher job runs ${executable}, which no longer exists, so the scheduler cannot start it: ${path}. ${repair}`,
    };
  if (!registered)
    return {
      result: job,
      text: `The wake watcher job is installed, but the scheduler has not loaded it: ${path}. ${repair}`,
    };
  const last =
    job.lastPassUnreadable !== undefined
      ? ` Its last-pass record ${wakeLastPassPath(config)} could not be read: ${job.lastPassUnreadable}`
      : job.lastPass
        ? ` ${describeWakeLastPass(job.lastPass)}`
        : ' No watcher has recorded a pass yet.';
  const every =
    intervalSeconds === null ? '' : ` (restarted within ${String(intervalSeconds)}s when it exits)`;
  return { result: job, text: `The wake watcher job is installed${every}: ${path}.${last}` };
}

const OPERATIONS = { install, remove, status } satisfies Record<
  Operation,
  (config: NativeScheduleConfig) => Promise<Outcome>
>;

function parseOperation(args: string[]): Operation {
  const operation = args[1];
  if (
    args.length !== 2 ||
    (operation !== 'install' && operation !== 'remove' && operation !== 'status')
  )
    throw new Error(USAGE);
  return operation;
}

/** `args` starts at `schedule`. */
export async function workflowWakeScheduleCommand(args: string[], values: Values): Promise<number> {
  const json = values.json === true;
  try {
    const operation = parseOperation(args);
    validateFlags(values, operation === 'install' ? ['interval'] : []);
    const config = workflowWakeScheduleConfig(
      parseIntervalSeconds(values, defaultWakeIntervalSeconds())
    );
    const { result, text } = await OPERATIONS[operation](config);
    await writeStdout(
      json
        ? `${JSON.stringify({ ok: true, action: `wake schedule ${operation}`, ...result })}\n`
        : `${text}\n`
    );
    return 0;
  } catch (error) {
    if (json)
      await writeStdout(
        `${JSON.stringify({ ok: false, action: 'wake', signaled: false, error: errorMessage(error) })}\n`
      );
    else console.error(errorMessage(error));
    return 1;
  }
}
