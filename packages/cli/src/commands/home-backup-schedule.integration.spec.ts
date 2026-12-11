// @archon-test-isolated
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  homeBackupScheduleRecordPath,
  readHomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  installNativeSchedule,
  SCHEDULE_KEY_ENV,
  scheduledJob,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import {
  homeBackupScheduleConfig,
  homeBackupScheduleStatus,
  homeBackupScheduleTarget,
} from './home-backup-schedule';

const trackTempRoot = trackTempRoots();
const CLI_ENTRY = resolve(import.meta.dir, '..', 'cli.ts');
const SECRET = 'scheduled-backup-secret-5521';
const savedHome = process.env.ARCHON_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
});

/**
 * A scratch install, and a scratch user home, so the scheduler's definition directory the job
 * reads its launch key from (launchd's `~/Library/LaunchAgents`, systemd's user units) is a
 * temp directory, never the real one.
 */
function createFixture() {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-'))));
  const home = join(root, 'home');
  const user = join(root, 'user');
  const to = join(root, 'backups');
  mkdirSync(home);
  mkdirSync(user);
  const db = new Database(join(home, 'archon.db'));
  db.run('CREATE TABLE runs (id TEXT)');
  db.run("INSERT INTO runs VALUES ('committed')");
  db.close();
  writeFileSync(join(home, '.env'), `ANTHROPIC_API_KEY=${SECRET}\n`);
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    HOME: user,
    XDG_CONFIG_HOME: join(user, '.config'),
    DATABASE_URL: '',
    ARCHON_TELEMETRY_DISABLED: '1',
  };
  // The directories the job's own backend resolves from HOME and XDG_CONFIG_HOME; every
  // scheduler command succeeds without reaching a scheduler.
  const scheduler: NativeScheduleOptions = {
    launchAgentsDirectory: join(user, 'Library', 'LaunchAgents'),
    systemdUserDirectory: join(user, '.config', 'systemd', 'user'),
    runCommand: async () => undefined,
  };
  return { home, to, env, scheduler };
}

function cli(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const result = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], { cwd, env });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

describe.skipIf(process.platform === 'win32')('home backup-schedule', () => {
  test('the installed job keeps its newest backups, never another, and a failed run removes nothing', async () => {
    const { home, to, env, scheduler } = createFixture();
    const byHand = cli(['home', 'backup', '--to', to, '--json'], env, home);
    if (byHand.exitCode !== 0) throw new Error(byHand.output);
    const foreign = (JSON.parse(byHand.output) as { path: string }).path;

    const config = homeBackupScheduleConfig({ to, keep: 2, insideHome: false }, 86400, env);
    await installNativeSchedule(config, scheduler);
    const key = scheduledJob(config).key ?? '';
    const job = config.programArguments.slice(scheduledCliProgramArguments().length);
    const scheduled = { ...env, [SCHEDULE_KEY_ENV]: key };
    const outputs: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const ran = cli(job, scheduled, config.workingDirectory);
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    }

    const listed = cli(['home', 'backups', '--from', to, '--json'], env, home);
    const { backups } = JSON.parse(listed.output) as {
      backups: { path: string; schedule?: string; database: { quickCheck: string } }[];
    };
    const target = homeBackupScheduleTarget(env);
    const own = backups.filter(backup => backup.schedule === target.id);
    expect(own.length).toBe(2);
    expect(own.every(backup => backup.database.quickCheck === 'ok')).toBe(true);
    expect(backups.map(backup => backup.path)).toContain(foreign);

    process.env.ARCHON_HOME = home;
    const ok = await homeBackupScheduleStatus(scheduler);
    expect(ok).toMatchObject({ ok: true, result: { lastResult: { ok: true } } });
    expect(ok.ok ? ok.text : '').toContain(`backed up to ${own[1]?.path ?? ''} and removed`);

    // A database that is not one: the backup operation refuses, and retention never runs.
    rmSync(join(home, 'archon.db'));
    writeFileSync(join(home, 'archon.db'), 'not a database');
    const before = readdirSync(to).sort();
    const failed = cli(job, scheduled, config.workingDirectory);
    outputs.push(failed.output);
    expect(failed.exitCode).toBe(1);
    expect(readdirSync(to).sort()).toEqual(before);
    const status = await homeBackupScheduleStatus(scheduler);
    expect(status).toMatchObject({
      result: { lastResult: { ok: false, refusal: { code: 'copy_failed' } } },
    });
    const text = status.ok ? status.text : '';
    expect(text).toContain('failed: copy_failed');

    const record = await readHomeBackupScheduleRecord(homeBackupScheduleRecordPath(target));
    for (const seen of [JSON.stringify(record), text, ...outputs])
      expect(seen).not.toContain(SECRET);
  }, 60_000);
});
