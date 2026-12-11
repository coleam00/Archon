import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  homeBackupScheduleRecordPath,
  writeHomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  installedScheduleKey,
  SCHEDULE_KEY_ENV,
  scheduledJob,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import {
  homeBackupScheduleConfig,
  homeBackupScheduleStatus,
  homeBackupScheduleTarget,
  installHomeBackupSchedule,
  removeHomeBackupSchedule,
  runHomeBackupSchedule,
} from './home-backup-schedule';

const track = trackTempRoots();
const SAVED = ['ARCHON_HOME', 'DATABASE_URL', SCHEDULE_KEY_ENV] as const;
const saved = Object.fromEntries(SAVED.map(key => [key, process.env[key]]));

let home: string;
let to: string;
let scheduler: NativeScheduleOptions;

beforeEach(async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-backup-schedule-')));
  home = join(root, 'home');
  to = join(root, 'backups');
  await mkdir(home);
  process.env.ARCHON_HOME = home;
  delete process.env.DATABASE_URL;
  // Every scheduler command succeeds, so an installed job reads as loaded.
  scheduler = {
    platform: 'darwin',
    uid: 501,
    launchAgentsDirectory: join(root, 'LaunchAgents'),
    runCommand: async () => undefined,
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
    const outcome = await installHomeBackupSchedule(settings(), scheduler);
    expect(outcome).toMatchObject({ ok: false, refusal: { code: 'store_not_copyable' } });
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('pg_dump');
    expect(existsSync(scheduler.launchAgentsDirectory ?? '')).toBe(false);
  });

  test('refuses a destination inside the home unless it is meant', async () => {
    const inside = { to: join(home, 'backups'), keep: '1' };
    expect(await installHomeBackupSchedule(inside, scheduler)).toMatchObject({
      ok: false,
      refusal: { code: 'destination_inside_home' },
    });
    expect(
      await installHomeBackupSchedule({ ...inside, 'inside-home': true }, scheduler)
    ).toMatchObject({ ok: true });
  });

  test('refuses a count that is not a whole number of at least one', async () => {
    for (const keep of ['0', '1.5', 'two'])
      await expect(installHomeBackupSchedule({ to, keep }, scheduler)).rejects.toThrow('--keep');
    await expect(
      installHomeBackupSchedule({ to: 'backups', keep: '1' }, scheduler)
    ).rejects.toThrow('absolute path');
  });

  test('installs a keyed job that runs the schedule with its destination and count', async () => {
    const outcome = await installHomeBackupSchedule({ ...settings(), interval: '3600' }, scheduler);
    expect(outcome).toMatchObject({ ok: true });
    const config = homeBackupScheduleConfig(
      { to, keep: 3, insideHome: false },
      3600,
      process.env,
      scheduler
    );
    expect(config.programArguments.slice(scheduledCliProgramArguments().length)).toEqual([
      'home',
      'backup-schedule',
      'run',
      '--to',
      to,
      '--keep',
      '3',
      '--definition',
      outcome.ok ? String(outcome.result.path) : '',
    ]);
    const key = scheduledJob(config, 'darwin').key;
    expect(key).toBeDefined();
    expect(await installedScheduleKey(homeBackupScheduleTarget(), scheduler)).toBe(key);
  });
});

describe('run', () => {
  test('a process the installed definition did not start backs up nothing and records nothing', async () => {
    const installed = await installHomeBackupSchedule(settings(), scheduler);
    const definition = installed.ok ? String(installed.result.path) : '';
    const label = `com.archon.trigger.${homeBackupScheduleTarget().id}`;
    // No key, another job's key, this job's label with a key no definition carries, and the
    // right key with no definition named.
    for (const [launched, named] of [
      ['', definition],
      ['com.archon.trigger.other:0', definition],
      [`${label}:invalid`, definition],
      [(await installedScheduleKey(homeBackupScheduleTarget(), scheduler)) ?? '', undefined],
    ] as const) {
      process.env[SCHEDULE_KEY_ENV] = launched;
      const values = { to, keep: '1', ...(named ? { definition: named } : {}) };
      expect(await runHomeBackupSchedule(values, scheduler)).toBe(1);
    }
    expect(existsSync(to)).toBe(false);
    expect(existsSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()))).toBe(false);
  });
});

describe('status', () => {
  const at = '2026-12-11T03:00:00.000Z';
  const record = homeBackupScheduleRecordPath;

  test('says when the job has not run, and what its last run did or why it failed', async () => {
    await installHomeBackupSchedule(settings(), scheduler);
    const target = homeBackupScheduleTarget();
    const text = async () => {
      const outcome = await homeBackupScheduleStatus(scheduler);
      return outcome.ok ? outcome.text : outcome.refusal.message;
    };
    expect(await text()).toContain(`backing up every 86400s to ${to} and keeping its newest 3`);
    expect(await text()).toContain('It has not run yet.');
    expect(await homeBackupScheduleStatus(scheduler)).toMatchObject({
      result: { settings: { to, keep: 3, insideHome: false } },
    });

    await writeHomeBackupScheduleRecord(record(target), {
      at,
      ok: true,
      to,
      keep: 3,
      backup: { path: join(to, 'archon-backup-new'), takenAt: at },
      retention: { removed: ['archon-backup-old'], failed: [] },
    });
    expect(await text()).toContain(
      `Its last run, at ${at}, backed up to ${join(to, 'archon-backup-new')} and removed archon-backup-old.`
    );

    await writeHomeBackupScheduleRecord(record(target), {
      at,
      ok: false,
      to,
      keep: 3,
      refusal: { code: 'copy_failed', message: 'quick_check on the database copy reported: bad' },
    });
    expect(await text()).toContain(`Its last run, at ${at}, failed: copy_failed: quick_check`);
    const json = await homeBackupScheduleStatus(scheduler);
    expect(json).toMatchObject({
      ok: true,
      result: { installed: true, registered: true, lastResult: { ok: false } },
    });

    await writeFile(record(target), '{"at": 1}');
    expect(await text()).toContain('Its last-result record does not read');
  });

  test('remove deletes the definition and the record', async () => {
    await installHomeBackupSchedule(settings(), scheduler);
    const target = homeBackupScheduleTarget();
    await writeHomeBackupScheduleRecord(record(target), { at, ok: true, to, keep: 3 });
    expect(await removeHomeBackupSchedule(scheduler)).toMatchObject({
      ok: true,
      result: { removed: true },
    });
    expect(await readdir(scheduler.launchAgentsDirectory ?? '')).toEqual([]);
    expect(existsSync(record(target))).toBe(false);
    expect(await homeBackupScheduleStatus(scheduler)).toMatchObject({
      result: { installed: false },
    });
  });
});
