/**
 * `archon home backup-schedule`: the OS timer that backs up the install on an interval and keeps
 * only the newest backups it took. Each run takes its backup through the code the backup
 * operation runs (`takeBackup`), so a scheduled backup is checked and refused exactly as
 * `archon home backup` is; retention (`pruneScheduledBackups`)
 * runs only after that backup checked. The job's output goes to a log nobody reads, so each run
 * records its result beside the job's other files, and `status` reports it.
 *
 * Not `home backup schedule`: `home backup` is an operator operation, which would take the
 * words after it as its own positionals.
 */
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { getArchonEnvPath, getArchonHome } from '@archon/paths';
import { loadArchonEnv } from '@archon/paths/env-loader';
import { envPath } from '@archon/paths/env-path';
import { envFileBackupSources, type HomeBackupSource } from '@archon/paths/home-backup';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { ensureStoreId } from '@archon/paths/server-discovery';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import {
  backupHomeInputSchema,
  backupTargetRefusal,
  pruneScheduledBackups,
  takeBackup,
} from '@archon/core/operations/home-backup';
import {
  homeBackupScheduleRecordPath,
  readHomeBackupScheduleRecord,
  writeHomeBackupScheduleRecord,
  type HomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import {
  inspectInstalledSchedule,
  installNativeSchedule,
  removeNativeSchedule,
  SCHEDULE_KEY_ENV,
  scheduleLabel,
  shellQuote,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { cliArgOptions } from '../args';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds } from '../utils/command-flags';
import { writeStdout } from '../utils/stdout';
import { cliInstallDeps } from './operator-operations';
import {
  describeScheduleHealth,
  parseScheduleOperation,
  runScheduleCommand,
  type ScheduleOutcome,
} from './schedule-command';

/** One day. */
export const HOME_BACKUP_INTERVAL_SECONDS = 86400;

const USAGE =
  'Usage: archon home backup-schedule install --to <absolute dir> --keep <n> [--interval <seconds>] [--inside-home] [--json]\n' +
  '       archon home backup-schedule <remove|status> [--json]\n' +
  '       archon home backup-schedule run --to <absolute dir> --keep <n> --schedule-id <id> [--inside-home]   (the command the schedule runs)';

const REMOVE_COMMAND = 'archon home backup-schedule remove';

/**
 * What the job is told on every run: where it backs up to, how many backups it keeps, and the
 * schedule whose backups it marks and prunes.
 */
export interface HomeBackupSettings {
  to: string;
  keep: number;
  insideHome: boolean;
  scheduleId: string;
}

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
    installCommand: `archon home backup-schedule install --to ${shellQuote(settings.to)} --keep ${String(settings.keep)}${settings.insideHome ? ' --inside-home' : ''} --interval ${String(intervalSeconds)}`,
  };
}

type Values = Record<string, unknown>;

/**
 * The one parser of the settings: `--to`, `--keep`, `--inside-home` and `--schedule-id`, from
 * the job's argv, from the installed timer's argv for `status`, and for install, whose
 * `--schedule-id` is this install's (`homeBackupScheduleTarget`).
 */
export function parseHomeBackupSettings(values: Values): HomeBackupSettings {
  const scheduleId = values['schedule-id'];
  if (typeof values.to !== 'string' || values.keep === undefined || typeof scheduleId !== 'string')
    throw new Error(USAGE);
  // The id names the result record's file, so it must be one the native schedule primitive
  // accepts as a job id: no separator can reach a path outside `schedules/`.
  try {
    scheduleLabel(scheduleId);
  } catch {
    throw new Error(`--schedule-id must be a native schedule id\n${USAGE}`);
  }
  const to = backupHomeInputSchema.shape.to.safeParse(values.to);
  if (!to.success) throw new Error('--to must be an absolute path');
  const keep = Number(values.keep);
  if (!Number.isSafeInteger(keep) || keep < 1)
    throw new Error('--keep must be a whole number of backups, at least 1');
  return { to: to.data, keep, insideHome: values['inside-home'] === true, scheduleId };
}

/** One scheduled run: back up, then, only when that checked, prune; the record says which. */
async function backUpAndPrune(
  target: NativeScheduleTarget,
  settings: HomeBackupSettings
): Promise<Omit<HomeBackupScheduleRecord, 'key'>> {
  const { to, keep, insideHome } = settings;
  const base = { at: new Date().toISOString(), to, keep };
  try {
    // Every scheduled backup names the home's store, which retention matches; a CLI-only
    // install gets its id here, as it would on its first server start.
    const storeId = ensureStoreId();
    // As the operator, whom the CLI acts as: the operation would permit it.
    const outcome = await takeBackup(
      await cliInstallDeps(),
      { to, ...(insideHome ? { 'inside-home': true as const } : {}) },
      target.id
    );
    if (!outcome.ok) {
      const { code, message } = outcome.refusal;
      return { ...base, ok: false, refusal: { code, message } };
    }
    const { path, takenAt } = outcome.result;
    const retention = await pruneScheduledBackups({
      from: to,
      schedule: target.id,
      storeId,
      keep,
      written: path,
    });
    return { ...base, ok: retention.failed.length === 0, backup: { path, takenAt }, retention };
  } catch (error) {
    return { ...base, ok: false, error: (error as Error).message };
  }
}

/**
 * The job's entry: it does what its flags say. Retention still removes only backups whose
 * manifest names `--schedule-id` and this home's store id, and only after the new backup checked.
 * The result is recorded for `status` only when a timer started the run, with the launch key it
 * set; a run by hand prints its result and records nothing. The key is not checked here: that
 * would mean finding the installed definition, which the scheduler's environment may place
 * elsewhere. `status` compares it.
 */
export async function runHomeBackupSchedule(values: Values): Promise<number> {
  const settings = parseHomeBackupSettings(values);
  const target = { id: settings.scheduleId, archonHome: getArchonHome() };
  const key = process.env[SCHEDULE_KEY_ENV] || undefined;
  const result = await backUpAndPrune(target, settings);
  if (key !== undefined)
    await writeHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target), { key, ...result });
  await writeStdout(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}

const NOT_INSTALLED = 'No home backup schedule is installed.';

export async function installHomeBackupSchedule(
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const settings = parseHomeBackupSettings({
    ...values,
    'schedule-id': homeBackupScheduleTarget().id,
  });
  const intervalSeconds = parseIntervalSeconds(values, HOME_BACKUP_INTERVAL_SECONDS);
  // The refusals the backup operation decides before writing, decided once here too, so a
  // schedule whose every run would be refused is never installed. A store not created yet is
  // left to the job, which reports it.
  const refused = backupTargetRefusal(await loadOpenedStoreKind(), {
    to: settings.to,
    ...(settings.insideHome ? { 'inside-home': true as const } : {}),
  });
  if (refused) return refused;
  const config = homeBackupScheduleConfig(settings, intervalSeconds);
  const unheld = jobEnvironmentRefusal(config);
  if (unheld) return unheld;
  const { path, log } = await installNativeSchedule(config, scheduler);
  return {
    ok: true,
    result: { path, log },
    text: `Installed the home backup schedule (every ${String(intervalSeconds)}s, keeping ${String(settings.keep)} backups in ${settings.to}): ${path}`,
  };
}

/** What a backup holds for one environment-named file: where it reads it from, or its value. */
function heldAs(source: HomeBackupSource): string {
  return 'contents' in source ? `contents:${source.contents}` : `path:${source.path}`;
}

/**
 * The refusal of a schedule whose job would not hold what `archon home backup` holds here.
 * The timer starts the job with only ARCHON_HOME, PATH and its launch key, so the job's
 * environment is what the CLI loads on top of that from the home's `.env`. A GitHub App key
 * or event-sources file this command's environment names otherwise (the shell, or a
 * repository's `.archon/.env`) would be missing from every scheduled backup while each run
 * reported success, so it is refused, by env key only: an inline key's value is never printed.
 */
function jobEnvironmentRefusal(config: NativeScheduleConfig): ScheduleOutcome | undefined {
  const jobEnv: NodeJS.ProcessEnv = { ARCHON_HOME: config.archonHome, PATH: config.path };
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
  if (differ.length === 0) return undefined;
  const envFile = getArchonEnvPath(jobEnv);
  return {
    ok: false,
    refusal: {
      code: 'setting_outside_home_env',
      message:
        `${differ.join(' and ')} differ between this command's environment and ${envFile}. ` +
        `The scheduled job sees only ${envFile} (with ARCHON_HOME and PATH), so its backups would not hold what \`archon home backup\` holds here. ` +
        `Set ${differ.join(' and ')} in ${envFile}, then install again.`,
    },
  };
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
    ok: true,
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
  if (!inspected) return { ok: true, result: { installed: false }, text: NOT_INSTALLED };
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
  const unhealthy = describeScheduleHealth('home backup schedule', installed, repair);
  if (unhealthy !== undefined) return { ok: true, result, text: `${unhealthy} ${last.text}` };
  const every =
    installed.intervalSeconds === null ? '' : ` every ${String(installed.intervalSeconds)}s`;
  const what = settings
    ? `, backing up${every} to ${settings.to}${settings.insideHome ? ' (inside the home, on purpose)' : ''} and keeping its newest ${String(settings.keep)}`
    : every && `, running${every}`;
  return {
    ok: true,
    result,
    text: `The home backup schedule is installed${what}: ${installed.path}. ${last.text} Output: ${installed.log}`,
  };
}

export async function homeBackupScheduleCommand(
  args: string[],
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<number> {
  if (args[0] === 'run' && args.length === 1) return runHomeBackupSchedule(values);
  return runScheduleCommand(
    `home backup-schedule ${args[0] ?? ''}`.trim(),
    values.json === true,
    async () => {
      const operation = parseScheduleOperation(args, USAGE);
      if (operation === 'install') return installHomeBackupSchedule(values, scheduler);
      if (operation === 'remove') return removeHomeBackupSchedule(scheduler);
      return homeBackupScheduleStatus(scheduler);
    }
  );
}
