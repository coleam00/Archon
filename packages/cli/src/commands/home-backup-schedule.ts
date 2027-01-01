/**
 * `archon home backup-schedule install|remove|status`: installing, removing and reporting the OS
 * timer that backs up the install on an interval and keeps only the newest backups it took. This
 * is install configuration. The job the timer runs (`run`) lives in `home-backup-job.ts`; its
 * output goes to a log nobody reads, so each run records its result beside the job's other
 * files, and `status` reports it.
 *
 * Not `home backup schedule`: `home backup` is an operator operation, which would take the
 * words after it as its own positionals.
 */
import { shellWord } from '@archon/paths/shell-word';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { getArchonEnvPath, getArchonHome } from '@archon/paths';
import { loadArchonEnv } from '@archon/paths/env-loader';
import { envPath } from '@archon/paths/env-path';
import { envFileBackupSources, type HomeBackupSource } from '@archon/paths/home-backup';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import {
  homeBackupScheduleRecordPath,
  readHomeBackupScheduleRecord,
  type HomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import {
  inspectInstalledSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  scheduledJobEnvironment,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { cliArgOptions } from '../args';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds } from '../utils/command-flags';
import {
  parseHomeBackupSettings,
  runHomeBackupSchedule,
  scheduledBackupRefusal,
  type HomeBackupSettings,
  type Values,
} from './home-backup-job';
import {
  describeFailedStart,
  describeScheduleHealth,
  parseScheduleOperation,
  runScheduleCommand,
  type ScheduleOutcome,
} from './schedule-command';
import type { CliExit } from '../utils/exit-codes';
import { refused } from '../utils/print-refusal';

/** One day. */
export const HOME_BACKUP_INTERVAL_SECONDS = 86400;

const REMOVE_COMMAND = 'archon home backup-schedule remove';

/**
 * One job per install, keyed on the home's identity as the isolation cleanup job is. The id is
 * also the `schedule` every backup it takes records, which is what its retention matches.
 */
export function homeBackupScheduleTarget(
  env: NodeJS.ProcessEnv = process.env
): NativeScheduleTarget {
  const archonHome = getArchonHome(env);
  const identity = archonHomeIdentity(archonHome);
  return {
    id: `home-backup-${createHash('sha256').update(identity).digest('hex')}`,
    archonHome,
  };
}

/**
 * The installed timer's argv is the one store of the schedule's settings: the job reads only
 * its own argv, and `status` reads the same argv back from the installed timer. Nothing at run
 * time reads a definition, and a hand-started `run` with the same flags does what they say.
 * The definition is keyed only so the job's result is the installed timer's: a run records its
 * result only with the launch key the timer gave it, and `status` shows only the record the
 * installed key wrote.
 */
export function homeBackupScheduleConfig(
  settings: HomeBackupSettings,
  intervalSeconds = HOME_BACKUP_INTERVAL_SECONDS,
  env: NodeJS.ProcessEnv = process.env
): NativeScheduleConfig {
  const target = homeBackupScheduleTarget(env);
  const flags = [
    '--to',
    settings.to,
    '--keep',
    String(settings.keep),
    ...(settings.insideHome ? ['--inside-home'] : []),
  ];
  return {
    ...target,
    programArguments: [
      ...scheduledCliProgramArguments(),
      'home',
      'backup-schedule',
      'run',
      ...flags,
      '--schedule-id',
      settings.scheduleId,
    ],
    // The scheduler enters the directory as a path, so `x/../home` must already be resolved.
    workingDirectory: archonHomeIdentity(target.archonHome),
    path: envPath(env) ?? '',
    // At load too: install takes a first backup at once, so `status` says straight away
    // whether the schedule works.
    schedule: { intervalSeconds, runAtLoad: true },
    output: 'log',
    keyed: true,
    removeCommand: REMOVE_COMMAND,
    installCommand: `archon home backup-schedule install --to ${shellWord(settings.to)} --keep ${String(settings.keep)}${settings.insideHome ? ' --inside-home' : ''} --interval ${String(intervalSeconds)}`,
  };
}

const NOT_INSTALLED = 'No home backup schedule is installed.';

/** What a refusal of the install prints beside it. */
const INSTALL = { beside: { action: 'home backup-schedule install' } };

export async function installHomeBackupSchedule(
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const settings = parseHomeBackupSettings({
    ...values,
    'schedule-id': homeBackupScheduleTarget().id,
  });
  const intervalSeconds = parseIntervalSeconds(values, HOME_BACKUP_INTERVAL_SECONDS);
  // What every run would refuse before writing, so such a schedule is never installed.
  const target = await scheduledBackupRefusal(settings);
  if (target) throw refused('home backup-schedule', target.refusal, INSTALL);
  const config = homeBackupScheduleConfig(settings, intervalSeconds);
  assertJobEnvironment(config);
  const { path, log } = await installNativeSchedule(config, scheduler);
  return {
    result: { path, log },
    text: `Installed the home backup schedule (every ${String(intervalSeconds)}s, keeping ${String(settings.keep)} backups in ${settings.to}): ${path}`,
  };
}

/** What a backup holds for one environment-named file: where it reads it from, or its value. */
function heldAs(source: HomeBackupSource): string {
  return 'contents' in source ? `contents:${source.contents}` : `path:${source.path}`;
}

/**
 * Refuses a schedule whose job would not hold what `archon home backup` holds here.
 * The timer starts the job with only ARCHON_HOME, PATH and its launch key, so the job's
 * environment is what the CLI loads on top of that from the home's `.env`. A GitHub App key
 * this command's environment names otherwise (the shell, or a
 * repository's `.archon/.env`) would be missing from every scheduled backup while each run
 * reported success, so it is refused, by env key only: an inline key's value is never printed.
 */
function assertJobEnvironment(config: NativeScheduleConfig): void {
  // The schedule primitive declares the job's environment; the config carries no launch key,
  // so the check loads `.env` over ARCHON_HOME and PATH only, as the job's key changes nothing.
  const jobEnv: NodeJS.ProcessEnv = scheduledJobEnvironment(config);
  loadArchonEnv(config.workingDirectory, { env: jobEnv });
  const held = (env: NodeJS.ProcessEnv) =>
    new Map(
      envFileBackupSources(config.archonHome, env).map(source => [source.name, heldAs(source)])
    );
  const job = held(jobEnv);
  const here = held(process.env);
  const differ = [...new Set([...job.keys(), ...here.keys()])].filter(
    name => job.get(name) !== here.get(name)
  );
  if (differ.length === 0) return;
  const envFile = getArchonEnvPath(jobEnv);
  throw refused(
    'home backup-schedule',
    {
      code: 'setting_outside_home_env',
      message:
        `${differ.join(' and ')} differ between this command's environment and ${envFile}. ` +
        `The scheduled job sees only ${envFile} (with ARCHON_HOME and PATH), so its backups would not hold what \`archon home backup\` holds here. ` +
        `Set ${differ.join(' and ')} in ${envFile}, then install again.`,
    },
    INSTALL
  );
}

export async function removeHomeBackupSchedule(
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const target = homeBackupScheduleTarget();
  const removed = await removeNativeSchedule(target, scheduler);
  await unlink(homeBackupScheduleRecordPath(target)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return {
    result: { removed },
    text: removed ? 'Removed the home backup schedule.' : NOT_INSTALLED,
  };
}

/** The last run, in a sentence. */
function lastResultText(record: HomeBackupScheduleRecord): string {
  if (record.refusal)
    return `Its last run, at ${record.at}, failed: ${record.refusal.code}: ${record.refusal.message}`;
  if (record.error !== undefined) return `Its last run, at ${record.at}, failed: ${record.error}`;
  const removed = record.retention?.removed ?? [];
  const pruned = removed.length === 0 ? 'removed none' : `removed ${removed.join(', ')}`;
  const failed = (record.retention?.failed ?? [])
    .map(({ name, reason }) => `${name} (${reason})`)
    .join(', ');
  return (
    `Its last run, at ${record.at}, backed up to ${record.backup?.path ?? record.to} and ${pruned}` +
    (failed ? `, but could not remove ${failed}.` : '.')
  );
}

/**
 * The settings the installed job runs with, read from its argv, which `homeBackupScheduleConfig`
 * rendered, by the CLI's own flag table and the one settings parser. Undefined for an argv it
 * did not render.
 */
function installedSettings(
  programArguments: readonly string[] | undefined
): HomeBackupSettings | undefined {
  const args = programArguments ?? [];
  const run = args.findIndex(
    (arg, index) => arg === 'backup-schedule' && args[index + 1] === 'run'
  );
  if (run === -1) return undefined;
  try {
    const { values } = parseArgs({
      args: args.slice(run + 2),
      options: cliArgOptions,
      strict: true,
      allowPositionals: true,
    });
    return parseHomeBackupSettings(values);
  } catch {
    return undefined;
  }
}

/**
 * The installed timer's last result, for `status`: only a record its launch key (`key`) wrote,
 * so a record an earlier definition wrote reads as not run yet.
 */
async function lastResult(
  target: NativeScheduleTarget,
  key: string | undefined
): Promise<{ result: Record<string, unknown>; text: string }> {
  const read = await readHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target));
  if (read.kind === 'unreadable')
    return {
      result: { lastResultUnreadable: read.reason },
      text: `Its last-result record does not read: ${read.reason}`,
    };
  if (read.kind === 'none' || read.record.key !== key)
    return { result: {}, text: 'It has not run yet.' };
  return { result: { lastResult: read.record }, text: lastResultText(read.record) };
}

export async function homeBackupScheduleStatus(
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const target = homeBackupScheduleTarget();
  const inspected = await inspectInstalledSchedule(target, scheduler);
  if (!inspected) return { result: { installed: false }, text: NOT_INSTALLED };
  const { status: installed } = inspected;
  const settings = installedSettings(inspected.job?.programArguments);
  const last = await lastResult(target, inspected.job?.key);
  const result = {
    installed: true,
    ...installed,
    ...(settings ? { settings } : {}),
    ...last.result,
  };
  const reinstall =
    settings && installed.intervalSeconds !== null
      ? homeBackupScheduleConfig(settings, installed.intervalSeconds).installCommand
      : 'archon home backup-schedule install with the same --to and --keep';
  const repair = `Remove it, then install it again: ${REMOVE_COMMAND}, then ${reinstall}.`;
  const unhealthy =
    describeScheduleHealth('home backup schedule', installed, repair) ??
    describeFailedStart('home backup schedule', installed, repair);
  if (unhealthy !== undefined) return { result, text: `${unhealthy} ${last.text}` };
  const every =
    installed.intervalSeconds === null ? '' : ` every ${String(installed.intervalSeconds)}s`;
  const what = settings
    ? `, backing up${every} to ${settings.to}${settings.insideHome ? ' (inside the home, on purpose)' : ''} and keeping its newest ${String(settings.keep)}`
    : every && `, running${every}`;
  return {
    result,
    text: `The home backup schedule is installed${what}: ${installed.path}. ${last.text} Output: ${installed.log}`,
  };
}

export async function homeBackupScheduleCommand(
  args: string[],
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<CliExit> {
  if (args[0] === 'run' && args.length === 1) return runHomeBackupSchedule(values);
  return runScheduleCommand('home backup-schedule', args[0], values.json === true, async () => {
    const operation = parseScheduleOperation(args);
    if (operation === 'install') return installHomeBackupSchedule(values, scheduler);
    if (operation === 'remove') return removeHomeBackupSchedule(scheduler);
    return homeBackupScheduleStatus(scheduler);
  });
}
