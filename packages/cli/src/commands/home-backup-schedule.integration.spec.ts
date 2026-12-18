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
import {
  inspectInstalledSchedule,
  SCHEDULE_KEY_ENV,
  scheduleLabel,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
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
 * definition (launchd's `~/Library/LaunchAgents`, systemd's user units). The CLI runs against a
 * fake scheduler (`fake-scheduler.preload.ts`) whose loaded jobs are files in `state`, so nothing
 * reaches this machine's scheduler, and with a credential in its environment and in the home's
 * `.env`. The database holds a NULL in a column `failQuickCheck` can declare NOT NULL.
 */
function createFixture() {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-'))));
  const home = join(root, 'home');
  const user = join(root, 'user');
  mkdirSync(home);
  mkdirSync(user);
  const db = new Database(join(home, 'archon.db'));
  db.run('CREATE TABLE runs (id TEXT /*nullable*/)');
  db.run("INSERT INTO runs VALUES ('committed')");
  db.run('INSERT INTO runs VALUES (NULL)');
  db.close();
  const state = join(root, 'scheduler');
  mkdirSync(state);
  writeFileSync(join(home, '.env'), `ANTHROPIC_API_KEY=${SECRET}\n`);
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    HOME: user,
    XDG_CONFIG_HOME: join(user, '.config'),
    DATABASE_URL: '',
    ARCHON_TELEMETRY_DISABLED: '1',
    GITHUB_TOKEN: SECRET,
    // The shell's own App key and sources file settings, which install compares with the job's.
    GITHUB_APP_PRIVATE_KEY: '',
    GITHUB_APP_PRIVATE_KEY_PATH: '',
    ARCHON_WEBHOOK_SOURCES: '',
    ARCHON_FAKE_SCHEDULER_DIR: state,
  };
  process.env.ARCHON_HOME = home;
  // Where the installing CLI's scheduler keeps the definition; never the real `~`.
  const scheduler: NativeScheduleOptions = {
    launchAgentsDirectory: join(user, 'Library', 'LaunchAgents'),
    systemdUserDirectory: join(user, '.config', 'systemd', 'user'),
    runCommand: async () => undefined,
  };
  /** The public CLI, as an operator runs it in that user home. */
  const cli = (...args: string[]) => cliWith({}, ...args);
  /** The same, with `extra` added to the shell's environment. */
  const cliWith = (extra: Record<string, string>, ...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, '--preload', FAKE_SCHEDULER, CLI_ENTRY, ...args],
      { cwd: home, env: { ...env, ...extra } }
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
  return { root, home, cli, cliWith, scheduler, state, status, streams };
}

type Fixture = ReturnType<typeof createFixture>;

/** Install through the public CLI; the definition file it wrote. */
function install(cli: Fixture['cli'], ...flags: string[]): string {
  const installed = cli('home', 'backup-schedule', 'install', ...flags, '--json');
  if (installed.exitCode !== 0) throw new Error(installed.stdout + installed.stderr);
  return (JSON.parse(installed.stdout) as { path: string }).path;
}

/** Whether the fake scheduler has the installed job loaded. */
const loaded = (fixture: Fixture) =>
  existsSync(join(fixture.state, scheduleLabel(homeBackupScheduleTarget().id)));

/**
 * Run the installed timer's job: its executable, arguments, `ARCHON_HOME`, `PATH` and launch key,
 * read as `status` reads them, from the home, as the scheduler does, which it does only for a
 * loaded job. `hand` runs the job's command by hand instead, with no launch key and `hand`
 * applied to its argv.
 */
async function runJob(fixture: Fixture, hand?: (argv: string[]) => string[]) {
  const job = (await inspectInstalledSchedule(homeBackupScheduleTarget(), fixture.scheduler))?.job;
  if (!job?.path) throw new Error('no backup schedule is installed');
  if (!hand && !loaded(fixture)) throw new Error('the scheduler has not loaded the job');
  const result = Bun.spawnSync(hand ? hand(job.programArguments) : job.programArguments, {
    cwd: realpathSync(job.archonHome),
    env: {
      ARCHON_HOME: job.archonHome,
      PATH: job.path,
      HOME: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-job-home-'))),
      ARCHON_TELEMETRY_DISABLED: '1',
      ...(hand ? {} : { [SCHEDULE_KEY_ENV]: job.key ?? '' }),
    },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

/** Make the database one SQLite copies but whose copy fails quick_check: a NULL in a NOT NULL. */
function failQuickCheck(home: string): void {
  const path = join(home, 'archon.db');
  const bytes = readFileSync(path);
  bytes.write('NOT NULL    ', bytes.indexOf('/*nullable*/'));
  writeFileSync(path, bytes);
}

/** `argv` with each flag in `flags` (such as `--to`) given that value instead. */
const withFlags = (flags: Record<string, string>) => (argv: string[]) =>
  argv.map((arg, index) => flags[argv[index - 1] ?? ''] ?? arg);

/** The backups in `to`, and those schedule `id` (the installed one by default) took, oldest first. */
function listed(cli: Fixture['cli'], to: string, id = homeBackupScheduleTarget().id) {
  const { backups } = JSON.parse(cli('home', 'backups', '--from', to, '--json').stdout) as {
    backups: { path: string; schedule?: string; database: { quickCheck: string } }[];
  };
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
    const fixture = createFixture();
    const { root, home, cli, status, streams } = fixture;
    const to = join(root, 'backups');
    const other = join(root, 'other-backups');
    const byHand = cli('home', 'backup', '--to', to, '--json');
    if (byHand.exitCode !== 0) throw new Error(byHand.stdout + byHand.stderr);
    const foreign = (JSON.parse(byHand.stdout) as { path: string }).path;

    // An earlier definition, saved aside before it was replaced: nothing reads it.
    const stale = install(cli, '--to', to, '--keep', '1');
    expect(loaded(fixture)).toBe(true);
    const saved = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-stale-'))), 'stale');
    cpSync(stale, saved);
    expect(JSON.parse(cli('home', 'backup-schedule', 'remove', '--json').stdout)).toMatchObject({
      removed: true,
    });
    expect(loaded(fixture)).toBe(false);
    install(cli, '--to', to, '--keep', '3', '--interval', '3600');
    expect(loaded(fixture)).toBe(true);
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

    // Hand runs of the job's command do what their flags say, and record nothing for status.
    const outputs: string[] = [];
    const handRun = async (flags: Record<string, string>) => {
      const ran = await runJob(fixture, withFlags(flags));
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    };
    for (let pass = 0; pass < 2; pass++) await handRun({ '--to': other });
    // Another schedule id marks its own backups and prunes only those.
    for (let pass = 0; pass < 2; pass++)
      await handRun({ '--to': other, '--schedule-id': 'home-backup-by-hand', '--keep': '1' });
    expect(listed(cli, other).own.length).toBe(2);
    expect(listed(cli, other, 'home-backup-by-hand').own.length).toBe(1);
    expect(status().text).toContain('It has not run yet.');
    const otherBefore = snapshot(other);

    for (let pass = 0; pass < 4; pass++) {
      const ran = await runJob(fixture);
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

    // A database whose copy does not check: the backup is refused, and retention never runs.
    const database = readFileSync(join(home, 'archon.db'));
    failQuickCheck(home);
    const before = snapshot(to);
    const failed = await runJob(fixture);
    outputs.push(failed.output);
    expect(failed.exitCode).toBe(1);
    expect(snapshot(to)).toEqual(before);
    expect(status().json).toMatchObject({
      lastResult: {
        ok: false,
        refusal: { code: 'copy_failed', message: expect.stringContaining('NULL') },
      },
    });

    // A hand run that succeeds while investigating leaves the timer's failure in status.
    writeFileSync(join(home, 'archon.db'), database);
    await handRun({ '--to': other });
    const refused = status();
    expect(refused.text).toContain('failed: copy_failed');
    expect(refused.json).toMatchObject({ lastResult: { ok: false, to } });
    const record = readFileSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()), 'utf8');

    // Installed at the other destination, it prunes only there.
    expect(cli('home', 'backup-schedule', 'remove').exitCode).toBe(0);
    expect(loaded(fixture)).toBe(false);
    const afterRemove = cli('home', 'backup-schedule', 'status', '--json');
    streams.push(afterRemove.stdout, afterRemove.stderr);
    expect(JSON.parse(afterRemove.stdout)).toMatchObject({ ok: true, installed: false });
    expect(existsSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()))).toBe(false);
    install(cli, '--to', other, '--keep', '1');
    const atOther = await runJob(fixture);
    outputs.push(atOther.output);
    expect(atOther.exitCode).toBe(0);
    expect(listed(cli, other).own.length).toBe(1);
    expect(listed(cli, other, 'home-backup-by-hand').own.length).toBe(1);
    expect(snapshot(to)).toEqual(before);

    for (const seen of [record, ...outputs, ...streams]) expect(seen).not.toContain(SECRET);
  }, 120_000);

  test('a destination that comes to resolve inside the home is refused at run time', async () => {
    const fixture = createFixture();
    const { root, home, cli, status } = fixture;
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const link = join(root, 'backups');
    symlinkSync(outside, link);
    install(cli, '--to', link, '--keep', '2');

    rmSync(link);
    mkdirSync(join(home, 'backups'));
    symlinkSync(join(home, 'backups'), link);
    const ran = await runJob(fixture);
    expect(ran.exitCode).toBe(1);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
    expect(status().json).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'destination_inside_home' } },
    });
  }, 60_000);

  test('a key file named only in the shell is refused at install, and held once the home names it', async () => {
    const fixture = createFixture();
    const { root, home, cli, cliWith } = fixture;
    const key = join(root, 'app.pem');
    writeFileSync(key, 'fake key');
    const to = join(root, 'backups');
    const shell = { GITHUB_APP_PRIVATE_KEY_PATH: key };

    // `home backup` from this shell holds the key; a job started with only the home's `.env`
    // would not, so install refuses and installs nothing.
    const refused = cliWith(
      shell,
      'home',
      'backup-schedule',
      'install',
      '--to',
      to,
      '--keep',
      '1',
      '--json'
    );
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'setting_outside_home_env' },
    });
    expect(refused.stdout).toContain('GITHUB_APP_PRIVATE_KEY_PATH');
    expect(existsSync(fixture.scheduler.launchAgentsDirectory ?? '')).toBe(false);

    // Named in the home's `.env`, the job's environment holds it too, and its backup holds the key.
    writeFileSync(
      join(home, '.env'),
      `ANTHROPIC_API_KEY=${SECRET}\nGITHUB_APP_PRIVATE_KEY_PATH=${key}\n`
    );
    install(cli, '--to', to, '--keep', '1');
    expect((await runJob(fixture)).exitCode).toBe(0);
    const [backup] = readdirSync(to);
    expect(
      readFileSync(
        join(to, backup ?? '', 'files', 'external', 'GITHUB_APP_PRIVATE_KEY_PATH', 'app.pem'),
        'utf8'
      )
    ).toBe('fake key');
  }, 60_000);
});
