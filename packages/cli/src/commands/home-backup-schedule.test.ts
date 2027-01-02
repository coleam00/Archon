import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  scheduleResultPath,
  writeScheduleResult,
  type HomeBackupResult,
} from '@archon/core/operations/schedule-result-record';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  inspectInstalledSchedule,
  scheduledJob,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import type { CommandRefused } from '../utils/print-refusal';
import {
  homeBackupScheduleCommand,
  homeBackupScheduleConfig,
  homeBackupScheduleStatus,
  homeBackupScheduleTarget,
  installHomeBackupSchedule,
  removeHomeBackupSchedule,
} from './home-backup-schedule';
import { runHomeBackupSchedule } from './home-backup-job';

const track = trackTempRoots();
const SAVED = [
  'ARCHON_HOME',
  'DATABASE_URL',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
  'ARCHON_WEBHOOK_SOURCES',
] as const;
const saved = Object.fromEntries(SAVED.map(key => [key, process.env[key]]));

let home: string;
let to: string;
let scheduler: NativeScheduleOptions;

beforeEach(async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-backup-schedule-')));
  home = join(root, 'home');
  to = join(root, 'backups');
  await mkdir(home);
  for (const key of SAVED) delete process.env[key];
  process.env.ARCHON_HOME = home;
  // Every scheduler command succeeds, so an installed job reads as loaded. The backend is the
  // host's: a job's paths are checked by its platform's rules, and the test's paths are the host's.
  const runCommand = async (): Promise<string> => '';
  scheduler =
    process.platform === 'win32'
      ? {
          platform: 'win32',
          windowsUserId: 'me',
          // Task Scheduler says the task has never run, so the job's own record decides.
          runCommand: async executable =>
            executable === 'powershell.exe' ? '1999-11-30T00:00:00Z 3 267011' : '',
        }
      : {
          platform: 'darwin',
          uid: 501,
          launchAgentsDirectory: join(root, 'LaunchAgents'),
          runCommand,
        };
});

afterEach(() => {
  for (const key of SAVED) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const settings = () => ({ to, keep: '3' });

describe('install', () => {
  test('refuses a PostgreSQL install with the backup operation reason and installs nothing', async () => {
    process.env.DATABASE_URL = 'postgresql://scratch.invalid/archon';
    await expect(installHomeBackupSchedule(settings(), scheduler)).rejects.toMatchObject({
      refusal: { code: 'store_not_copyable', message: expect.stringContaining('pg_dump') },
      print: { beside: { action: 'home backup-schedule install' } },
    });
    expect(existsSync(scheduler.launchAgentsDirectory ?? '')).toBe(false);
  });

  test('refuses a destination inside the home unless it is meant', async () => {
    const inside = { to: join(home, 'backups'), keep: '1' };
    await expect(installHomeBackupSchedule(inside, scheduler)).rejects.toMatchObject({
      refusal: { code: 'destination_inside_home' },
    });
    expect(
      await installHomeBackupSchedule({ ...inside, 'inside-home': true }, scheduler)
    ).toMatchObject({ text: expect.stringContaining('Installed') });
  });

  test("refuses a key the job's environment would not hold, naming it but not its value", async () => {
    const value = 'inline-app-key-7566';
    process.env.GITHUB_APP_PRIVATE_KEY = value;
    const { refusal } = (await installHomeBackupSchedule(settings(), scheduler).catch(
      (error: unknown) => error
    )) as CommandRefused;
    expect(refusal.code).toBe('setting_outside_home_env');
    const { message } = refusal;
    expect(message).toContain('GITHUB_APP_PRIVATE_KEY');
    expect(message).toContain(join(home, '.env'));
    expect(message).not.toContain(value);
    expect(existsSync(scheduler.launchAgentsDirectory ?? '')).toBe(false);

    // The same key in the home's `.env` is what the job sees too.
    await writeFile(join(home, '.env'), `GITHUB_APP_PRIVATE_KEY=${value}\n`);
    expect((await installHomeBackupSchedule(settings(), scheduler)).text).toContain('Installed');
  });

  test('refuses to replace a job that differs, naming the action beside the refusal', async () => {
    await installHomeBackupSchedule(settings(), scheduler);
    const install = homeBackupScheduleCommand(['install'], { ...settings(), keep: '4' }, scheduler);
    await expect(install).rejects.toMatchObject({
      refusal: {
        code: 'schedule_differs',
        message: expect.stringContaining('archon home backup-schedule remove'),
      },
      print: { beside: { action: 'home backup-schedule install' } },
    });
  });

  test('refuses a count that is not a whole number of at least one', async () => {
    for (const keep of ['0', '1.5', 'two'])
      await expect(installHomeBackupSchedule({ to, keep }, scheduler)).rejects.toThrow('--keep');
    await expect(
      installHomeBackupSchedule({ to: 'backups', keep: '1' }, scheduler)
    ).rejects.toThrow('absolute path');
  });

  test("installs a keyed job whose argv holds every setting, this install's schedule id among them", async () => {
    const outcome = await installHomeBackupSchedule({ ...settings(), interval: '3600' }, scheduler);
    expect(outcome.text).toContain('Installed');
    const scheduleId = homeBackupScheduleTarget().id;
    const config = homeBackupScheduleConfig({ to, keep: 3, insideHome: false, scheduleId }, 3600);
    expect(config.programArguments.slice(scheduledCliProgramArguments().length)).toEqual([
      'home',
      'backup-schedule',
      'run',
      '--to',
      to,
      '--keep',
      '3',
      '--schedule-id',
      scheduleId,
    ]);
    const installed = await inspectInstalledSchedule(homeBackupScheduleTarget(), scheduler);
    expect(installed?.job?.programArguments).toEqual([...config.programArguments]);
    expect(installed?.job?.key).toBe(
      scheduledJob(config, scheduler.platform ?? process.platform).key
    );
    expect(installed?.job?.key).toBeDefined();
  });
});

describe('run', () => {
  test('without a schedule id it refuses with the usage and records nothing', async () => {
    await expect(runHomeBackupSchedule({ to, keep: '1' })).rejects.toThrow('--schedule-id');
    expect(existsSync(to)).toBe(false);
    expect(existsSync(scheduleResultPath(homeBackupScheduleTarget()))).toBe(false);
  });

  test('a schedule id that is not a native schedule id is refused before anything is written', async () => {
    const outside = join(home, '..', 'owned.last-result.json');
    await writeFile(outside, 'kept');
    for (const id of ['../../owned', '../owned', 'a/b', '.hidden', ''])
      await expect(runHomeBackupSchedule({ to, keep: '1', 'schedule-id': id })).rejects.toThrow(
        '--schedule-id'
      );
    expect(await Bun.file(outside).text()).toBe('kept');
    expect(existsSync(to)).toBe(false);
  });

  test("a refused backup prunes none of the schedule's earlier backups", async () => {
    const db = new Database(join(home, 'archon.db'));
    db.run('CREATE TABLE runs (id TEXT)');
    db.close();
    const run = { to, keep: '1', 'schedule-id': homeBackupScheduleTarget().id };
    expect(await runHomeBackupSchedule(run)).toBe(0);
    const kept = await readdir(to);
    expect(kept).toHaveLength(1);

    process.env.DATABASE_URL = 'postgresql://scratch.invalid/archon';
    expect(await runHomeBackupSchedule(run)).toBe(1);
    expect(await readdir(to)).toEqual(kept);
  });
});

describe('status', () => {
  const at = '2026-12-11T03:00:00.000Z';
  const record = scheduleResultPath;
  const write = (path: string, result: HomeBackupResult) => writeScheduleResult(path, result);

  test('says when the job has not run, and what its last run did or why it failed', async () => {
    await installHomeBackupSchedule(settings(), scheduler);
    const target = homeBackupScheduleTarget();
    const text = async () => (await homeBackupScheduleStatus(scheduler)).text;
    expect(await text()).toContain(`backing up every 86400s to ${to} and keeping its newest 3`);
    expect(await homeBackupScheduleStatus(scheduler)).toMatchObject({
      result: {
        lastRun: { outcome: 'unknown' },
        settings: { to, keep: 3, insideHome: false, scheduleId: homeBackupScheduleTarget().id },
      },
    });

    const key = (await inspectInstalledSchedule(target, scheduler))?.job?.key ?? '';
    await write(record(target), {
      key,
      at,
      ok: true,
      to,
      keep: 3,
      backup: { path: join(to, 'archon-backup-new'), takenAt: at },
      retention: { removed: ['archon-backup-old'], failed: [] },
    });
    expect(await text()).toContain(
      `Its last run, at ${at}, succeeded: backed up to ${join(to, 'archon-backup-new')} and removed archon-backup-old.`
    );

    await write(record(target), {
      key,
      at,
      ok: false,
      to,
      keep: 3,
      refusal: { code: 'copy_failed', message: 'quick_check on the database copy reported: bad' },
    });
    expect(await text()).toContain(`Its last run, at ${at}, failed: copy_failed: quick_check`);
    const json = await homeBackupScheduleStatus(scheduler);
    expect(json).toMatchObject({
      result: {
        installed: true,
        registered: true,
        lastResult: { ok: false },
        lastRun: { outcome: 'failed', at, reason: expect.stringContaining('copy_failed') },
      },
    });

    // A run another definition's key, or a hand-set one, recorded is not this timer's result.
    await write(record(target), {
      key: `${key}x`,
      at,
      ok: true,
      to,
      keep: 1,
    });
    const shown = await homeBackupScheduleStatus(scheduler);
    expect(shown.result).toMatchObject({ lastRun: { outcome: 'unknown' } });
    expect('lastResult' in shown.result).toBe(false);

    await writeFile(record(target), '{"at": 1}');
    expect((await homeBackupScheduleStatus(scheduler)).result).toMatchObject({
      lastRun: { outcome: 'unknown' },
      lastResultUnreadable: expect.any(String),
    });
  });

  test.skipIf(process.platform === 'win32')(
    'says the scheduler refused the last start, however good the last run was',
    async () => {
      await installHomeBackupSchedule(settings(), scheduler);
      const target = homeBackupScheduleTarget();
      const key = (await inspectInstalledSchedule(target, scheduler))?.job?.key ?? '';
      await write(record(target), { key, at, ok: true, to, keep: 3 });
      const healthy = await homeBackupScheduleStatus(scheduler);
      expect(healthy.result).toMatchObject({ lastRun: { outcome: 'succeeded', at } });

      const refused = await homeBackupScheduleStatus({
        ...scheduler,
        runCommand: async () =>
          '\tlast exit reason = OS_REASON_CODESIGNING\n\tjob state = spawn failed\n',
      });
      const startAgain = `/bin/launchctl kickstart gui/501/com.archon.trigger.${target.id}`;
      expect(refused.result).toEqual({
        ...healthy.result,
        lastStart: { state: 'refused', reason: 'OS_REASON_CODESIGNING', startAgain },
        lastRun: { outcome: 'failed', reason: expect.stringContaining('OS_REASON_CODESIGNING') },
      });
      expect(refused.text).toContain(`\`${startAgain}\``);
      expect(refused.text).toContain(`The last result it recorded, at ${at}: succeeded`);
    }
  );

  test('remove deletes the definition and the record', async () => {
    await installHomeBackupSchedule(settings(), scheduler);
    const target = homeBackupScheduleTarget();
    await write(record(target), { key: 'k', at, ok: true, to, keep: 3 });
    expect(await removeHomeBackupSchedule(scheduler)).toMatchObject({
      result: { removed: true },
    });
    expect(await inspectInstalledSchedule(target, scheduler)).toBeUndefined();
    expect(existsSync(record(target))).toBe(false);
    expect(await homeBackupScheduleStatus(scheduler)).toMatchObject({
      result: { installed: false },
    });
  });
});
