// @archon-test-isolated
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { homeBackupScheduleRecordPath } from '@archon/core/operations/home-backup-schedule-record';
import { trackTempRoots } from '@archon/paths/test-utils';
import { inspectInstalledSchedule, type NativeScheduleOptions } from '../triggers/native-schedule';
import { homeBackupScheduleTarget } from './home-backup-schedule';

const trackTempRoot = trackTempRoots();
const CLI_ENTRY = resolve(import.meta.dir, '..', 'cli.ts');
const FAKE_SCHEDULER = resolve(import.meta.dir, '..', 'test-support', 'fake-scheduler.preload.ts');
const SECRET = 'scheduled-backup-secret-5521';
const savedHome = process.env.ARCHON_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
});

/**
 * A scratch install, and a scratch user home in which the public CLI writes the schedule's
 * definition (launchd's `~/Library/LaunchAgents`, systemd's user units). The CLI runs with the
 * scheduler commands faked (`fake-scheduler.preload.ts`), so nothing reaches this machine's
 * scheduler, and with a credential in its environment and in the home's `.env`.
 */
function createFixture() {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-'))));
  const home = join(root, 'home');
  const user = join(root, 'user');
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
    GITHUB_TOKEN: SECRET,
  };
  process.env.ARCHON_HOME = home;
  // Where the installing CLI's scheduler keeps the definition; never the real `~`.
  const scheduler: NativeScheduleOptions = {
    launchAgentsDirectory: join(user, 'Library', 'LaunchAgents'),
    systemdUserDirectory: join(user, '.config', 'systemd', 'user'),
    runCommand: async () => undefined,
  };
  /** The public CLI, as an operator runs it in that user home. */
  const cli = (...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, '--preload', FAKE_SCHEDULER, CLI_ENTRY, ...args],
      { cwd: home, env }
    );
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  /** Every status call, text then JSON, with its streams kept for the secret check. */
  const streams: string[] = [];
  const status = () => {
    const text = cli('home', 'backup-schedule', 'status');
    const json = cli('home', 'backup-schedule', 'status', '--json');
    streams.push(text.stdout, text.stderr, json.stdout, json.stderr);
    return { text: text.stdout, json: JSON.parse(json.stdout) as Record<string, unknown> };
  };
  return { root, home, cli, scheduler, status, streams };
}

type Fixture = ReturnType<typeof createFixture>;

/** Install through the public CLI; the definition file it wrote. */
function install(cli: Fixture['cli'], ...flags: string[]): string {
  const installed = cli('home', 'backup-schedule', 'install', ...flags, '--json');
  if (installed.exitCode !== 0) throw new Error(installed.stdout + installed.stderr);
  return (JSON.parse(installed.stdout) as { path: string }).path;
}

/**
 * Run the job as the scheduler would: the executable, arguments, `ARCHON_HOME` and `PATH` of the
 * installed timer, read as `status` reads it, from the home, under a user home other than the
 * one it was installed from. `edit` changes the argv, as a hand run would.
 */
async function runJob(
  scheduler: NativeScheduleOptions,
  edit: (argv: string[]) => string[] = argv => argv
) {
  const job = (await inspectInstalledSchedule(homeBackupScheduleTarget(), scheduler))?.job;
  if (!job?.path) throw new Error('no backup schedule is installed');
  const result = Bun.spawnSync(edit(job.programArguments), {
    cwd: realpathSync(job.archonHome),
    env: {
      ARCHON_HOME: job.archonHome,
      PATH: job.path,
      HOME: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-job-home-'))),
      ARCHON_TELEMETRY_DISABLED: '1',
    },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

/** `argv` with `--to` naming `to` instead. */
const toward = (to: string) => (argv: string[]) =>
  argv.map((arg, index) => (argv[index - 1] === '--to' ? to : arg));

/** The backups in `to`, and those the schedule took, oldest first. */
function listed(cli: Fixture['cli'], to: string) {
  const { backups } = JSON.parse(cli('home', 'backups', '--from', to, '--json').stdout) as {
    backups: { path: string; schedule?: string; database: { quickCheck: string } }[];
  };
  const id = homeBackupScheduleTarget().id;
  return { all: backups, own: backups.filter(backup => backup.schedule === id) };
}

/** Every entry under `dir` with its manifest, to compare a destination byte for byte. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map(name => [name, readFileSync(join(dir, name, 'manifest.json'), 'utf8')])
  );
}

describe.skipIf(process.platform === 'win32')('home backup-schedule', () => {
  test('the installed job keeps its newest backups, never another, and a failed run removes nothing', async () => {
    const { root, home, cli, scheduler, status, streams } = createFixture();
    const to = join(root, 'backups');
    const other = join(root, 'other-backups');
    const byHand = cli('home', 'backup', '--to', to, '--json');
    if (byHand.exitCode !== 0) throw new Error(byHand.stdout + byHand.stderr);
    const foreign = (JSON.parse(byHand.stdout) as { path: string }).path;

    // An earlier definition, saved aside before it was replaced: nothing reads it.
    const stale = install(cli, '--to', to, '--keep', '1');
    const saved = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-stale-'))), 'stale');
    cpSync(stale, saved);
    expect(JSON.parse(cli('home', 'backup-schedule', 'remove', '--json').stdout)).toMatchObject({
      removed: true,
    });
    install(cli, '--to', to, '--keep', '3', '--interval', '3600');
    const fresh = status();
    expect(fresh.json).toMatchObject({
      ok: true,
      installed: true,
      registered: true,
      intervalSeconds: 3600,
      settings: { to, keep: 3, insideHome: false, scheduleId: homeBackupScheduleTarget().id },
    });
    expect(fresh.text).toContain(`backing up every 3600s to ${to} and keeping its newest 3`);
    expect(fresh.text).toContain('It has not run yet.');

    // A hand run of the job's command at another destination does what its flags say.
    const outputs: string[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const ran = await runJob(scheduler, toward(other));
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    }
    const otherBefore = snapshot(other);
    expect(Object.keys(otherBefore).length).toBe(2);

    for (let pass = 0; pass < 4; pass++) {
      const ran = await runJob(scheduler);
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    }
    const kept = listed(cli, to);
    expect(kept.own.length).toBe(3);
    expect(kept.own.every(backup => backup.database.quickCheck === 'ok')).toBe(true);
    expect(kept.all.map(backup => backup.path)).toContain(foreign);
    expect(snapshot(other)).toEqual(otherBefore);
    expect(existsSync(saved)).toBe(true);
    const ran = status();
    expect(ran.json).toMatchObject({ settings: { keep: 3 }, lastResult: { ok: true } });

    // One more backup of this schedule than it keeps, so a run that pruned would remove one.
    const extra = join(to, 'archon-backup-2000-01-01T00-00-00-000Z');
    cpSync(listed(cli, to).own[0]?.path ?? '', extra, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(extra, 'manifest.json'), 'utf8'));
    writeFileSync(
      join(extra, 'manifest.json'),
      JSON.stringify({ ...manifest, takenAt: '2000-01-01T00:00:00.000Z' })
    );
    expect(listed(cli, to).own.length).toBe(4);

    // A database that is not one: the backup is refused, and retention never runs.
    const database = readFileSync(join(home, 'archon.db'));
    rmSync(join(home, 'archon.db'));
    writeFileSync(join(home, 'archon.db'), 'not a database');
    const before = snapshot(to);
    const failed = await runJob(scheduler);
    outputs.push(failed.output);
    expect(failed.exitCode).toBe(1);
    expect(snapshot(to)).toEqual(before);
    const refused = status();
    expect(refused.text).toContain('failed: copy_failed');
    expect(refused.json).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'copy_failed' } },
    });
    const record = readFileSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()), 'utf8');

    // Installed at the other destination, it prunes only there.
    writeFileSync(join(home, 'archon.db'), database);
    expect(cli('home', 'backup-schedule', 'remove').exitCode).toBe(0);
    const afterRemove = cli('home', 'backup-schedule', 'status', '--json');
    streams.push(afterRemove.stdout, afterRemove.stderr);
    expect(JSON.parse(afterRemove.stdout)).toMatchObject({ ok: true, installed: false });
    expect(existsSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()))).toBe(false);
    install(cli, '--to', other, '--keep', '1');
    const atOther = await runJob(scheduler);
    outputs.push(atOther.output);
    expect(atOther.exitCode).toBe(0);
    expect(listed(cli, other).own.length).toBe(1);
    expect(snapshot(to)).toEqual(before);

    for (const seen of [record, ...outputs, ...streams]) expect(seen).not.toContain(SECRET);
  }, 120_000);

  test('a destination that comes to resolve inside the home is refused at run time', async () => {
    const { root, home, cli, scheduler, status } = createFixture();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const link = join(root, 'backups');
    symlinkSync(outside, link);
    install(cli, '--to', link, '--keep', '2');

    rmSync(link);
    mkdirSync(join(home, 'backups'));
    symlinkSync(join(home, 'backups'), link);
    const ran = await runJob(scheduler);
    expect(ran.exitCode).toBe(1);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
    expect(status().json).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'destination_inside_home' } },
    });
  }, 60_000);
});
