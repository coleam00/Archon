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
import { unlink } from 'node:fs/promises';
import {
  readWakeLastPass,
  wakeJobId,
  wakeJobState,
  wakeLastPassPath,
  type WakeLastPass,
} from '@archon/core/workflows/wake-last-pass';
import { sourcesArgument } from '@archon/core/workflows/old-event-sources';
import { getArchonHome } from '@archon/paths';
import { archonCliInvocation } from '@archon/paths/cli-command';
import {
  archonCommand,
  WAKE_SCHEDULE_INSTALL_COMMAND,
  WAKE_SCHEDULE_REMOVE_ARGS,
  WAKE_WATCH_ARGS,
  wakeScheduleInstallArgs,
} from '@archon/workflows/wake-schedule-commands';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { installationOf, scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { engineFingerprint } from '@archon/paths/engine-fingerprint';
import { parseIntervalSeconds } from '../utils/command-flags';
import { writeStdout } from '../utils/stdout';
import {
  describeLastRun,
  describeScheduleHealth,
  errorMessage,
  type JobResult,
  type LastRun,
  parseScheduleOperation,
  type ScheduleOperation,
  type ScheduleOutcome,
  scheduleRefusal,
  schedulerVerdict,
} from './schedule-command';
import {
  inspectInstalledSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  replaceNativeSchedule,
  type InstalledJob,
  type LoadedJob,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleStatus,
  type NativeScheduleTarget,
  NativeScheduleUnsupportedError,
  type ScheduledExecutable,
} from '../triggers/native-schedule';
import { COMMAND_EXITS, type PlainExit } from '../utils/exit-codes';

// Owned by the engine (`wake-schedule-commands`), whose `no_waker` attention item names it too.
export { WAKE_SCHEDULE_INSTALL_COMMAND };

/** Task Scheduler repeats a task in whole minutes only, from one minute. */
export function defaultWakeIntervalSeconds(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 60 : 5;
}

/**
 * One job per install: the id is keyed on the home's identity, so any spelling of
 * `ARCHON_HOME` names the same job. The job records the resolved home, as every other
 * process on the install reads it.
 */
export function workflowWakeScheduleTarget(): NativeScheduleTarget {
  return { id: wakeJobId(archonHomeIdentity()), archonHome: getArchonHome() };
}

export function workflowWakeScheduleConfig(
  intervalSeconds = defaultWakeIntervalSeconds()
): NativeScheduleConfig {
  const { id, archonHome } = workflowWakeScheduleTarget();
  const [executable, ...prefix] = scheduledCliProgramArguments();
  return {
    id,
    programArguments: [executable, ...prefix, ...WAKE_WATCH_ARGS, '--json'],
    // The scheduler enters the directory as a path, so `x/../home` must already be resolved.
    workingDirectory: archonHomeIdentity(archonHome),
    archonHome,
    path: process.env.PATH ?? '',
    schedule: { intervalSeconds, runAtLoad: true },
    // A watcher writes a line every pass, forever; a log of it would only grow.
    output: 'discard',
    // Its watch writes the job's record only when started by this definition (`wake-job.ts`).
    keyed: true,
    // The `archon update` of a release up to 0.21 reads the definition that the new version's
    // install wrote, and would take the launcher for the installation. The job needs none: after
    // a refused start the scheduler starts it again within one interval.
    withoutLauncher: true,
    removeCommand: archonCommand(WAKE_SCHEDULE_REMOVE_ARGS),
    installCommand: archonCommand(wakeScheduleInstallArgs(intervalSeconds)),
  };
}

/** Why a pass failed, from the errors it recorded. */
export const wakeFailureText = (errors: readonly string[]): string =>
  errors.join('; ') || 'run archon workflow wake --json to see why';

/**
 * For an operator: when the last pass ran and whether it succeeded, then what earlier went wrong
 * (`describeWakeHistory`).
 */
export function describeWakeLastPass(pass: WakeLastPass): string {
  const last = pass.ok ? 'succeeded' : `failed: ${failedParts(pass)}`;
  return `Its last pass, at ${pass.at}, ${last}.${describeWakeHistory(pass)}`;
}

/**
 * What went wrong before the last pass, each sentence after a space: when and why this watcher
 * last failed one, when it could not record its passes, and the latest watcher that exited with
 * a failure, which the job then started again.
 */
function describeWakeHistory(pass: WakeLastPass): string {
  const failed =
    pass.ok && pass.lastFailure
      ? ` It failed a pass at ${pass.lastFailure.at}: ${wakeFailureText(pass.lastFailure.errors)}. A start that pass could not record may not be tried again until the watcher restarts.`
      : '';
  const gap = pass.lastRecordFailure;
  const unrecorded = gap
    ? ` It could not record its passes from ${gap.since} to ${gap.at} in ${gap.path}, so failures in that time went unreported: ${gap.error}.`
    : '';
  const exit = pass.lastExit;
  const exited = exit
    ? ` A watcher (pid ${String(exit.pid)}) exited with code ${String(exit.code)} at ${exit.at}: ${exit.reason}.`
    : '';
  return `${failed}${unrecorded}${exited}`;
}

const failedParts = (pass: WakeLastPass): string =>
  wakeFailureText(
    Object.values(pass.parts).flatMap(part => (part === undefined || part.ok ? [] : part.errors))
  );

type Values = Record<string, unknown>;

const NOT_INSTALLED = 'No wake watcher job is installed.';

/** A job's command line without the `--sources <file>` an earlier version recorded in it. */
export function withoutSources(programArguments: readonly string[]): string[] {
  const at = programArguments.indexOf('--sources');
  return programArguments.filter((_, index) => at === -1 || (index !== at && index !== at + 1));
}

/**
 * Installs the job, or upgrades a definition an earlier version installed for this same
 * installation: one with no launch key, whose watch can never write the job's record, or one
 * that passes the old sources file, which nothing reads. The upgrade keeps that definition's
 * command, PATH and interval otherwise, through the replace that puts the old files back when
 * it fails. Any other definition that differs
 * is refused, as install refuses it.
 */
export async function installWakeJob(
  config: NativeScheduleConfig,
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const installed = await inspectInstalledSchedule(config, scheduler);
  const legacy = installed?.job;
  if (
    legacy &&
    (legacy.key === undefined || sourcesArgument(legacy.programArguments) !== undefined) &&
    installationOf(legacy.programArguments) === installationOf(archonCliInvocation())
  ) {
    const intervalSeconds = await rewriteWakeJob(config, legacy, installed.status, scheduler);
    return {
      result: { path: installed.status.path, upgraded: true },
      text: `Upgraded the wake watcher job an earlier version installed: its own watch records its passes, and it names no sources file (restarted within ${String(intervalSeconds)}s when it exits): ${installed.status.path}`,
    };
  }
  const { path } = await installNativeSchedule(config, scheduler);
  const every = String(config.schedule.intervalSeconds);
  return {
    result: { path },
    text: `Installed the wake watcher job (restarted within ${every}s when it exits): ${path}`,
  };
}

/** Writes the installed job again as this version defines it, with its own command, PATH and interval. */
async function rewriteWakeJob(
  config: NativeScheduleConfig,
  job: InstalledJob,
  status: Pick<NativeScheduleStatus, 'intervalSeconds'>,
  scheduler: NativeScheduleOptions
): Promise<number> {
  const intervalSeconds = status.intervalSeconds ?? config.schedule.intervalSeconds;
  const [executable = config.programArguments[0], ...rest] = withoutSources(job.programArguments);
  await replaceNativeSchedule(
    config,
    {
      ...config,
      programArguments: [executable, ...rest],
      path: job.path ?? config.path,
      schedule: { ...config.schedule, intervalSeconds },
    },
    scheduler
  );
  return intervalSeconds;
}

/**
 * Rewrites the installed job without its `--sources`, when that names a file `moved` admits.
 * Whether it did, or with `dryRun` would.
 */
export async function dropWakeJobSources(
  moved: (path: string) => boolean,
  { dryRun, schedules }: { dryRun: boolean; schedules: NativeScheduleOptions }
): Promise<boolean> {
  const config = workflowWakeScheduleConfig();
  let installed: Awaited<ReturnType<typeof inspectInstalledSchedule>>;
  try {
    installed = await inspectInstalledSchedule(config, schedules);
  } catch (error) {
    if (error instanceof NativeScheduleUnsupportedError) return false;
    throw error;
  }
  const named = installed?.job && sourcesArgument(installed.job.programArguments);
  if (!installed?.job || named === undefined || !moved(named)) return false;
  if (!dryRun) await rewriteWakeJob(config, installed.job, installed.status, schedules);
  return true;
}

async function remove(config: NativeScheduleConfig): Promise<ScheduleOutcome> {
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
  | (ScheduledExecutable &
      LoadedJob & {
        installed: true;
        path: string;
        registered: boolean;
        /** The interval the definition holds; `null` when it is not a file Archon wrote. */
        intervalSeconds: number | null;
        /** The definition's launch key; absent from one an earlier version installed. */
        key?: string;
        /** The installation the definition runs (`installationOf` its command). */
        installation?: string;
        lastPass?: WakeLastPass;
        lastWakePass?: { pid: number; at: string; ok: boolean };
        lastPassUnreadable?: string;
      });

/** Read the wake job of this install (`WakeJob`). */
export async function readWakeJob(
  config: NativeScheduleConfig = workflowWakeScheduleConfig(),
  scheduler: NativeScheduleOptions = {}
): Promise<WakeJob> {
  const installed = await inspectInstalledSchedule(config, scheduler);
  if (!installed) return { installed: false };
  const { path, registered, intervalSeconds, lastStart, executable, executableMissing } =
    installed.status;
  const key = installed.job?.key;
  const installation = installed.job && installationOf(installed.job.programArguments);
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
    ...(lastStart === undefined ? {} : { lastStart }),
    ...scheduled,
    ...(key === undefined ? {} : { key }),
    ...(installation === undefined ? {} : { installation }),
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

/**
 * The latest wake pass of the installed job's own watch on `installation` at `revision`, or
 * `undefined`: the one proof `archon update` and `wake schedule status` accept that the job
 * runs that code. The job is installed and loaded, its definition carries a launch key and
 * runs `installation`, and the record was written by a watch that definition started (the
 * same key), on that installation and revision, after a completed wake pass. It proves the
 * definition's own launch against accidents (a watch started by hand, a copied command line,
 * another checkout, a definition since replaced), not against someone who sets the launch
 * key on purpose.
 */
export function wakeJobPassesOn(
  job: WakeJob,
  installation: string | undefined,
  revision: string | undefined
): { pid: number; at: string; ok: boolean } | undefined {
  if (!job.installed || !job.registered || job.key === undefined) return undefined;
  if (installation === undefined || revision === undefined) return undefined;
  const pass = job.lastPass;
  if (
    pass?.key !== job.key ||
    job.installation !== installation ||
    pass.installation !== installation ||
    pass.revision !== revision
  )
    return undefined;
  return job.lastWakePass;
}

/**
 * The CLI arguments that repair or move the installed `job`: remove, then install with the
 * job's own interval, or no flag when that is unreadable. Install refuses a definition that
 * differs from the installed one, which an older job's executable can, so the repair is always
 * remove, then install.
 */
export function wakeJobRepair(job: { intervalSeconds: number | null }): string[][] {
  return [[...WAKE_SCHEDULE_REMOVE_ARGS], wakeScheduleInstallArgs(job.intervalSeconds)];
}

/** `steps` shown inline, as `archon <args>, then archon <args>`. */
export function showArchonCommands(steps: string[][]): string {
  return steps.map(archonCommand).join(', then ');
}

/**
 * Why the scheduler cannot run the installed wake job (its recorded executable is gone, or the
 * scheduler has not loaded it), with its repair rendered by `show`, which also renders the
 * space or break that follows the colon; undefined when it can.
 * `wake schedule status`, `trigger check` and `archon update` show the same repair, each as its
 * own commands.
 */
export function describeWakeJobHealth(
  job: ScheduledExecutable & Pick<NativeScheduleStatus, 'path' | 'registered' | 'intervalSeconds'>,
  show: (steps: string[][]) => string
): string | undefined {
  return describeScheduleHealth(
    'wake watcher job',
    job,
    `Remove it, then install it again:${show(wakeJobRepair(job))}`
  );
}

/** What the watchers of the installed definition recorded of their passes and failed exits. */
function watcherResult(job: Extract<WakeJob, { installed: true }>): JobResult {
  const pass = job.lastPass;
  if (job.lastPassUnreadable !== undefined)
    return {
      recorded: false,
      reason: `its last-pass record ${wakeLastPassPath()} does not read: ${job.lastPassUnreadable}`,
    };
  if (pass === undefined || job.key === undefined || pass.key !== job.key)
    return { recorded: false, reason: 'no watcher it started has recorded a pass yet' };
  const now = wakeJobState(pass);
  return now.state === 'failed'
    ? { recorded: true, ok: false, at: now.at, text: now.exit?.reason ?? failedParts(pass) }
    : { recorded: true, ok: true, at: now.at, text: 'its watcher passed' };
}

/**
 * How the wake job's last run stands. Its watcher passes for as long as it lives, so a pass that
 * succeeded is its success, and the exit that lets the scheduler start it on new code is none
 * of its failures.
 */
export function wakeLastRun(job: Extract<WakeJob, { installed: true }>): {
  lastRun: LastRun;
  result: JobResult;
} {
  const result = watcherResult(job);
  const verdict = schedulerVerdict(job, result, [
    0,
    COMMAND_EXITS['workflow wake'].engineChanged.code,
  ]);
  if (verdict !== undefined) return { lastRun: verdict, result };
  if (!result.recorded) return { lastRun: { outcome: 'unknown', reason: result.reason }, result };
  const { ok, at, text } = result;
  if (!ok) return { lastRun: { outcome: 'failed', reason: text, at }, result };
  // A clean exit ends a watcher whose last pass succeeded well.
  if (
    job.lastPass !== undefined &&
    wakeJobState(job.lastPass).state === 'stopped' &&
    job.lastStart?.state !== 'exited'
  )
    return {
      lastRun:
        job.lastStart?.state === 'running'
          ? { outcome: 'running' }
          : {
              outcome: 'unknown',
              reason: 'its watcher is gone, and how it ended was not recorded',
            },
      result,
    };
  return { lastRun: { outcome: 'succeeded', at }, result };
}

async function status(config: NativeScheduleConfig): Promise<ScheduleOutcome> {
  const read = await readWakeJob(config);
  const installation = installationOf(archonCliInvocation());
  const passesHere = wakeJobPassesOn(read, installation, engineFingerprint()) ?? null;
  if (!read.installed) return { result: { installed: false }, text: NOT_INSTALLED };
  const { lastRun, result } = wakeLastRun(read);
  const job = { ...read, passesHere, lastRun };
  const ran = describeLastRun(
    lastRun,
    result,
    read,
    `Remove it, then install it again: ${showArchonCommands(wakeJobRepair(read))}`
  );
  const unhealthy = describeWakeJobHealth(job, steps => ` ${showArchonCommands(steps)}`);
  if (unhealthy !== undefined) return { result: job, text: `${unhealthy}. ${ran}` };
  const { path, intervalSeconds } = job;
  // A pass that `ran` rests on is not told twice.
  const last =
    job.lastPass === undefined
      ? ''
      : result.recorded
        ? describeWakeHistory(job.lastPass)
        : ` ${describeWakeLastPass(job.lastPass)}`;
  const every =
    intervalSeconds === null ? '' : ` (restarted within ${String(intervalSeconds)}s when it exits)`;
  const here = passesHere?.ok
    ? ` Its own watch passed a wake on this archon (${installation}) at ${passesHere.at}.`
    : ` Its own watch has not yet passed a wake on this archon (${installation ?? 'unknown'} at this revision).`;
  return {
    result: job,
    text: `The wake watcher job is installed${every}: ${path}. ${ran}${last}${here}`,
  };
}

const install = (config: NativeScheduleConfig): Promise<ScheduleOutcome> => installWakeJob(config);

const OPERATIONS = { install, remove, status } satisfies Record<
  ScheduleOperation,
  (config: NativeScheduleConfig) => Promise<ScheduleOutcome>
>;

/** `args` starts at `schedule`. */
export async function workflowWakeScheduleCommand(
  args: string[],
  values: Values
): Promise<PlainExit> {
  const json = values.json === true;
  try {
    const operation = parseScheduleOperation(args.slice(1));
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
    const refusal = scheduleRefusal('workflow wake', 'wake', error);
    if (refusal !== undefined) throw refusal;
    if (json)
      await writeStdout(
        `${JSON.stringify({ ok: false, action: 'wake', signaled: false, error: errorMessage(error) })}\n`
      );
    else console.error(errorMessage(error));
    return 1;
  }
}
