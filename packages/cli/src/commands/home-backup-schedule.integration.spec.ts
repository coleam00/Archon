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
import { installedJobAt, SCHEDULE_KEY_ENV } from '../triggers/native-schedule';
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
  return { root, home, cli };
}

/** Install through the public CLI; the definition file it wrote. */
function install(cli: ReturnType<typeof createFixture>['cli'], ...flags: string[]): string {
  const installed = cli('home', 'backup-schedule', 'install', ...flags, '--json');
  if (installed.exitCode !== 0) throw new Error(installed.stdout + installed.stderr);
  return (JSON.parse(installed.stdout) as { path: string }).path;
}

/**
 * Run the job as the scheduler would: the executable, arguments, `ARCHON_HOME`, `PATH` and
 * launch key its installed definition holds, from the home, under a user home other than the
 * one it was installed from. `edit` changes what it is started with, as a hand-run copy would.
 */
async function runJob(
  definition: string,
  edit: (job: { argv: string[]; key: string }) => { argv: string[]; key: string } = job => job
) {
  const job = await installedJobAt(homeBackupScheduleTarget(), definition);
  if (!job?.path || !job.key) throw new Error('no keyed definition is installed');
  const { argv, key } = edit({ argv: job.programArguments, key: job.key });
  const result = Bun.spawnSync(argv, {
    cwd: realpathSync(job.archonHome),
    env: {
      ARCHON_HOME: job.archonHome,
      PATH: job.path,
      [SCHEDULE_KEY_ENV]: key,
      HOME: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-job-home-'))),
      ARCHON_TELEMETRY_DISABLED: '1',
    },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

/** The backups in `to`, and those the schedule took, oldest first. */
function listed(cli: ReturnType<typeof createFixture>['cli'], to: string) {
  const { backups } = JSON.parse(cli('home', 'backups', '--from', to, '--json').stdout) as {
    backups: { path: string; schedule?: string; database: { quickCheck: string } }[];
  };
  const id = homeBackupScheduleTarget().id;
  return { all: backups, own: backups.filter(backup => backup.schedule === id) };
}

describe.skipIf(process.platform === 'win32')('home backup-schedule', () => {
  test('the installed job keeps its newest backups, never another, and a failed run removes nothing', async () => {
    const { root, home, cli } = createFixture();
    const to = join(root, 'backups');
    const byHand = cli('home', 'backup', '--to', to, '--json');
    if (byHand.exitCode !== 0) throw new Error(byHand.stdout + byHand.stderr);
    const foreign = (JSON.parse(byHand.stdout) as { path: string }).path;

    const definition = install(cli, '--to', to, '--keep', '3', '--interval', '3600');
    const fresh = cli('home', 'backup-schedule', 'status', '--json');
    expect(JSON.parse(fresh.stdout)).toMatchObject({
      ok: true,
      installed: true,
      registered: true,
      intervalSeconds: 3600,
      settings: { to, keep: 3, insideHome: false },
    });
    expect(cli('home', 'backup-schedule', 'status').stdout).toContain(
      `backing up every 3600s to ${to} and keeping its newest 3`
    );

    const outputs: string[] = [];
    for (let pass = 0; pass < 4; pass++) {
      const ran = await runJob(definition);
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    }
    const kept = listed(cli, to);
    expect(kept.own.length).toBe(3);
    expect(kept.own.every(backup => backup.database.quickCheck === 'ok')).toBe(true);
    expect(kept.all.map(backup => backup.path)).toContain(foreign);

    // A copy of the job's command with a key of its own and another count: refused, and it
    // writes, removes and records nothing.
    const record = homeBackupScheduleRecordPath(homeBackupScheduleTarget());
    const recorded = readFileSync(record, 'utf8');
    const entries = readdirSync(to).sort();
    const keepOne = (argv: string[]) =>
      argv.map((arg, index) => (argv[index - 1] === '--keep' ? '1' : arg));
    const forged = await runJob(definition, ({ argv, key }) => ({
      argv: keepOne(argv),
      key: `${key.split(':')[0]}:invalid`,
    }));
    expect(forged.exitCode).toBe(1);
    expect(readdirSync(to).sort()).toEqual(entries);
    expect(readFileSync(record, 'utf8')).toBe(recorded);
    // Started by its definition but given another count, the job keeps the installed one.
    const edited = await runJob(definition, ({ argv, key }) => ({ argv: keepOne(argv), key }));
    expect(edited.exitCode).toBe(0);
    expect(listed(cli, to).own.length).toBe(3);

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
    rmSync(join(home, 'archon.db'));
    writeFileSync(join(home, 'archon.db'), 'not a database');
    const before = readdirSync(to).sort();
    const failed = await runJob(definition);
    outputs.push(failed.output);
    expect(failed.exitCode).toBe(1);
    expect(readdirSync(to).sort()).toEqual(before);

    const text = cli('home', 'backup-schedule', 'status');
    const json = cli('home', 'backup-schedule', 'status', '--json');
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain('failed: copy_failed');
    expect(JSON.parse(json.stdout)).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'copy_failed' } },
    });
    for (const stream of [text.stdout, text.stderr, json.stdout, json.stderr, fresh.stderr])
      expect(stream).not.toContain(SECRET);
    for (const seen of [readFileSync(record, 'utf8'), ...outputs])
      expect(seen).not.toContain(SECRET);

    const removed = cli('home', 'backup-schedule', 'remove', '--json');
    expect(JSON.parse(removed.stdout)).toMatchObject({ ok: true, removed: true });
    expect(existsSync(definition)).toBe(false);
    expect(existsSync(record)).toBe(false);
    expect(JSON.parse(cli('home', 'backup-schedule', 'status', '--json').stdout)).toMatchObject({
      ok: true,
      installed: false,
    });
  }, 90_000);

  test('a destination that comes to resolve inside the home is refused at run time', async () => {
    const { root, home, cli } = createFixture();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const link = join(root, 'backups');
    symlinkSync(outside, link);
    const definition = install(cli, '--to', link, '--keep', '2');

    rmSync(link);
    mkdirSync(join(home, 'backups'));
    symlinkSync(join(home, 'backups'), link);
    const ran = await runJob(definition);
    expect(ran.exitCode).toBe(1);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
    expect(JSON.parse(cli('home', 'backup-schedule', 'status', '--json').stdout)).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'destination_inside_home' } },
    });
  }, 60_000);
});
