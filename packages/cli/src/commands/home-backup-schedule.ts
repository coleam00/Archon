/**
 * `archon home backup-schedule`: the OS timer that backs up the install on an interval and keeps
 * only the newest backups it took. Each run is the backup operation, so a scheduled backup is
 * checked and refused exactly as `archon home backup` is; retention (`pruneScheduledBackups`)
 * runs only after that backup checked. The job's output goes to a log nobody reads, so each run
 * records its result beside the job's other files, and `status` reports it.
 *
 * Not `home backup schedule`: `home backup` is an operator operation, which would take the
 * words after it as its own positionals.
 */
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { getArchonHome } from '@archon/paths';
import { envPath } from '@archon/paths/env-path';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { ensureStoreId } from '@archon/paths/server-discovery';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import {
  backupHomeInputSchema,
  backupTargetRefusal,
  pruneScheduledBackups,
} from '@archon/core/operations/home-backup';
import { invokeOperation } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import {
  homeBackupScheduleRecordPath,
  readHomeBackupScheduleRecord,
  writeHomeBackupScheduleRecord,
  type HomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import {
  inspectNativeSchedule,
  installedScheduleKey,
  installNativeSchedule,
  removeNativeSchedule,
  scheduleLaunchKey,
  shellQuote,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { parseIntervalSeconds } from '../utils/command-flags';
import { writeJsonLine } from '../utils/stdout';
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
  '       archon home backup-schedule <remove|status> [--json]';

const REMOVE_COMMAND = 'archon home backup-schedule remove';

/** What the job is told on every run: where it backs up to, and how many backups it keeps. */
export interface HomeBackupSettings {
  to: string;
  keep: number;
  insideHome: boolean;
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
 * Keyed, so `run` can tell the installed definition started it: the destination and count it
 * prunes by come from that definition's argv, never from a hand-typed copy of it.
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

/** `--to`, `--keep` and `--inside-home`, which install and the job both read. */
export function parseHomeBackupSettings(values: Values): HomeBackupSettings {
  if (typeof values.to !== 'string' || values.keep === undefined) throw new Error(USAGE);
  const to = backupHomeInputSchema.shape.to.safeParse(values.to);
  if (!to.success) throw new Error('--to must be an absolute path');
  const keep = Number(values.keep);
  if (!Number.isSafeInteger(keep) || keep < 1)
    throw new Error('--keep must be a whole number of backups, at least 1');
  return { to: to.data, keep, insideHome: values['inside-home'] === true };
}

/** One scheduled run: back up, then, only when that checked, prune; the record says which. */
async function backUpAndPrune(
  target: NativeScheduleTarget,
  settings: HomeBackupSettings
): Promise<HomeBackupScheduleRecord> {
  const { to, keep, insideHome } = settings;
  const base = { at: new Date().toISOString(), to, keep };
  try {
    // Every scheduled backup names the home's store, which retention matches; a CLI-only
    // install gets its id here, as it would on its first server start.
    const storeId = ensureStoreId();
    const outcome = await invokeOperation(
      operatorOperations.backup,
      await cliInstallDeps(),
      { to, ...(insideHome ? { 'inside-home': true } : {}), schedule: target.id },
      { kind: 'operator' },
      'cli'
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
 * The job's entry. Only a process the installed definition started runs: its launch key is
 * that definition's. A hand-run copy of the command would prune by settings nobody installed.
 */
export async function runHomeBackupSchedule(
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<number> {
  const launched = scheduleLaunchKey();
  const target = homeBackupScheduleTarget();
  const installed = await installedScheduleKey(target, scheduler);
  if (launched === undefined || launched !== installed) {
    console.error(
      'home backup-schedule run is run by the installed schedule; take a backup by hand with archon home backup.'
    );
    return 1;
  }
  const record = await backUpAndPrune(target, parseHomeBackupSettings(values));
  await writeHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target), record);
  await writeJsonLine(record);
  return record.ok ? 0 : 1;
}

const NOT_INSTALLED = 'No home backup schedule is installed.';

export async function installHomeBackupSchedule(
  values: Values,
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const settings = parseHomeBackupSettings(values);
  const intervalSeconds = parseIntervalSeconds(values, HOME_BACKUP_INTERVAL_SECONDS);
  // The refusals the backup operation decides before writing, decided once here too, so a
  // schedule whose every run would be refused is never installed. A store not created yet is
  // left to the job, which reports it.
  const refused = backupTargetRefusal(await loadOpenedStoreKind(), {
    to: settings.to,
    ...(settings.insideHome ? { 'inside-home': true as const } : {}),
  });
  if (refused) return refused;
  const { path, log } = await installNativeSchedule(
    homeBackupScheduleConfig(settings, intervalSeconds),
    scheduler
  );
  return {
    ok: true,
    result: { path, log },
    text: `Installed the home backup schedule (every ${String(intervalSeconds)}s, keeping ${String(settings.keep)} backups in ${settings.to}): ${path}`,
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

export async function homeBackupScheduleStatus(
  scheduler: NativeScheduleOptions = {}
): Promise<ScheduleOutcome> {
  const target = homeBackupScheduleTarget();
  const installed = await inspectNativeSchedule(target, scheduler);
  if (!installed) return { ok: true, result: { installed: false }, text: NOT_INSTALLED };
  const read = await readHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target));
  const result = {
    installed: true,
    ...installed,
    ...(read.kind === 'read' ? { lastResult: read.record } : {}),
    ...(read.kind === 'unreadable' ? { lastResultUnreadable: read.reason } : {}),
  };
  const last =
    read.kind === 'read'
      ? lastResultText(read.record)
      : read.kind === 'unreadable'
        ? `Its last-result record does not read: ${read.reason}`
        : 'It has not run yet.';
  const repair = `Remove it, then install it again: ${REMOVE_COMMAND}, then archon home backup-schedule install with the same --to and --keep.`;
  const unhealthy = describeScheduleHealth('home backup schedule', installed, repair);
  if (unhealthy !== undefined) return { ok: true, result, text: `${unhealthy} ${last}` };
  const every =
    installed.intervalSeconds === null ? '' : ` (every ${String(installed.intervalSeconds)}s)`;
  return {
    ok: true,
    result,
    text: `The home backup schedule is installed${every}: ${installed.path}. ${last} Output: ${installed.log}`,
  };
}

export async function homeBackupScheduleCommand(args: string[], values: Values): Promise<number> {
  if (args[0] === 'run' && args.length === 1) return runHomeBackupSchedule(values);
  return runScheduleCommand(
    `home backup-schedule ${args[0] ?? ''}`.trim(),
    values.json === true,
    async () => {
      const operation = parseScheduleOperation(args, USAGE);
      if (operation === 'install') return installHomeBackupSchedule(values);
      if (operation === 'remove') return removeHomeBackupSchedule();
      return homeBackupScheduleStatus();
    }
  );
}
