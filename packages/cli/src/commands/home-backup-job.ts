/**
 * The home backup schedule's job: what the OS timer runs, the engine on a schedule the operator
 * set up once. Nobody acts at backup time, so it is not an operator operation, as a wake pass is
 * not. Each run takes its backup with `takeBackup`, the code the `backupCreate` entry runs, with
 * the schedule's id, so its checks, refusals and result shape are the table's. Retention
 * (`pruneScheduledBackups`) runs only after that backup checked, and only on backups whose
 * manifest names the schedule and this home's store id.
 *
 * This is the one CLI module that reaches the backup operation's internals; installing, removing
 * and reporting the schedule (`home-backup-schedule.ts`) are install configuration and come here
 * for the settings and the install-time refusal.
 */
import { getArchonHome } from '@archon/paths';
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
  writeHomeBackupScheduleRecord,
  type HomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import {
  SCHEDULE_KEY_ENV,
  scheduleLabel,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { writeStdout } from '../utils/stdout';
import { cliInstallDeps } from './operator-operations';
import type { PlainExit } from '../utils/exit-codes';

export const USAGE =
  'Usage: archon home backup-schedule install --to <absolute dir> --keep <n> [--interval <seconds>] [--inside-home] [--json]\n' +
  '       archon home backup-schedule <remove|status> [--json]\n' +
  '       archon home backup-schedule run --to <absolute dir> --keep <n> --schedule-id <id> [--inside-home] [--json]   (the command the schedule runs)';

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

export type Values = Record<string, unknown>;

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

/**
 * What every run of the job would refuse before writing: the backup operation's own target
 * refusals, decided at install so a schedule whose every run would be refused is never
 * installed. A store not created yet is left to the job, which reports it.
 */
export async function scheduledBackupRefusal(
  settings: HomeBackupSettings
): Promise<ReturnType<typeof backupTargetRefusal>> {
  return backupTargetRefusal(await loadOpenedStoreKind(), {
    to: settings.to,
    ...(settings.insideHome ? { insideHome: true as const } : {}),
  });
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
      { to, ...(insideHome ? { insideHome: true as const } : {}) },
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
export async function runHomeBackupSchedule(values: Values): Promise<PlainExit> {
  const settings = parseHomeBackupSettings(values);
  const target = { id: settings.scheduleId, archonHome: getArchonHome() };
  const key = process.env[SCHEDULE_KEY_ENV] || undefined;
  const result = await backUpAndPrune(target, settings);
  if (key !== undefined)
    await writeHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target), { key, ...result });
  await writeStdout(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}
