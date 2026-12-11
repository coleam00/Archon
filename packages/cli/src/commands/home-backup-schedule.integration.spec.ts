// @archon-test-isolated
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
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
import {
  homeBackupScheduleRecordPath,
  readHomeBackupScheduleRecord,
} from '@archon/core/operations/home-backup-schedule-record';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  inspectInstalledSchedule,
  SCHEDULE_KEY_ENV,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { homeBackupScheduleCommand, homeBackupScheduleTarget } from './home-backup-schedule';

const trackTempRoot = trackTempRoots();
const CLI_ENTRY = resolve(import.meta.dir, '..', 'cli.ts');
const SECRET = 'scheduled-backup-secret-5521';
const saved = { home: process.env.ARCHON_HOME, argv: process.argv[1] };

afterEach(() => {
  if (saved.home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = saved.home;
  process.argv[1] = saved.argv;
});

/**
 * A scratch install, and a scratch user home whose scheduler directories (launchd's
 * `~/Library/LaunchAgents`, systemd's user units) receive the definition. Every scheduler
 * command succeeds without reaching a scheduler.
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
  const scheduler: NativeScheduleOptions = {
    launchAgentsDirectory: join(user, 'Library', 'LaunchAgents'),
    systemdUserDirectory: join(user, '.config', 'systemd', 'user'),
    runCommand: async () => undefined,
  };
  // The environment of a CLI an operator runs in that user home.
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    HOME: user,
    XDG_CONFIG_HOME: join(user, '.config'),
    DATABASE_URL: '',
    ARCHON_TELEMETRY_DISABLED: '1',
  };
  process.env.ARCHON_HOME = home;
  return { root, home, env, scheduler };
}

/** The public command, in process at the scratch scheduler, with what it printed. */
async function command(
  scheduler: NativeScheduleOptions,
  args: string[],
  values: Record<string, unknown>
): Promise<{ code: number; output: string }> {
  const chunks: string[] = [];
  const capture = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  const spies = [
    spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      capture(chunk);
      const done = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
      done?.();
      return true;
    }) as typeof process.stdout.write),
    spyOn(process.stderr, 'write').mockImplementation(capture as typeof process.stderr.write),
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => capture(args.join(' '))),
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => capture(args.join(' '))),
  ];
  try {
    // The job's argv names the CLI this process runs, as an installed `archon` would.
    process.argv[1] = CLI_ENTRY;
    const code = await homeBackupScheduleCommand(args, values, scheduler);
    return { code, output: chunks.join('') };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/**
 * Run the job as the scheduler would: the executable, arguments, `ARCHON_HOME`, `PATH` and
 * launch key the installed definition holds, from the home, under a user home other than the
 * one it was installed from.
 */
async function runJob(home: string, scheduler: NativeScheduleOptions) {
  const job = (await inspectInstalledSchedule(homeBackupScheduleTarget(), scheduler))?.job;
  if (!job?.path || !job.key) throw new Error('no keyed definition is installed');
  const result = Bun.spawnSync(job.programArguments, {
    cwd: home,
    env: {
      ARCHON_HOME: job.archonHome,
      PATH: job.path,
      [SCHEDULE_KEY_ENV]: job.key,
      HOME: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-backup-schedule-job-home-'))),
      ARCHON_TELEMETRY_DISABLED: '1',
    },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

function cli(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const result = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], { cwd, env });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

/** The backups in `to` that the schedule took, oldest first. */
function ownBackups(to: string, env: NodeJS.ProcessEnv, home: string) {
  const listed = cli(['home', 'backups', '--from', to, '--json'], env, home);
  const { backups } = JSON.parse(listed.output) as {
    backups: { path: string; schedule?: string; database: { quickCheck: string } }[];
  };
  return {
    all: backups,
    own: backups.filter(backup => backup.schedule === homeBackupScheduleTarget(env).id),
  };
}

describe.skipIf(process.platform === 'win32')('home backup-schedule', () => {
  test('the installed job keeps its newest backups, never another, and a failed run removes nothing', async () => {
    const { root, home, env, scheduler } = createFixture();
    const to = join(root, 'backups');
    const byHand = cli(['home', 'backup', '--to', to, '--json'], env, home);
    if (byHand.exitCode !== 0) throw new Error(byHand.output);
    const foreign = (JSON.parse(byHand.output) as { path: string }).path;

    const installed = await command(scheduler, ['install'], {
      to,
      keep: '3',
      interval: '3600',
      json: true,
    });
    expect(installed.code).toBe(0);
    const before = await command(scheduler, ['status'], { json: true });
    expect(JSON.parse(before.output)).toMatchObject({
      ok: true,
      installed: true,
      intervalSeconds: 3600,
      settings: { to, keep: 3, insideHome: false },
    });

    const outputs = [before.output];
    for (let pass = 0; pass < 4; pass++) {
      const ran = await runJob(home, scheduler);
      outputs.push(ran.output);
      if (ran.exitCode !== 0) throw new Error(ran.output);
    }
    const kept = ownBackups(to, env, home);
    expect(kept.own.length).toBe(3);
    expect(kept.own.every(backup => backup.database.quickCheck === 'ok')).toBe(true);
    expect(kept.all.map(backup => backup.path)).toContain(foreign);
    const ok = await command(scheduler, ['status'], {});
    outputs.push(ok.output);
    expect(ok.output).toContain(`backed up to ${kept.own[2]?.path ?? ''} and removed`);

    // One more backup of this schedule than it keeps, so a run that pruned would remove one.
    const extra = join(to, 'archon-backup-2000-01-01T00-00-00-000Z');
    cpSync(kept.own[0]?.path ?? '', extra, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(extra, 'manifest.json'), 'utf8'));
    writeFileSync(
      join(extra, 'manifest.json'),
      JSON.stringify({ ...manifest, takenAt: '2000-01-01T00:00:00.000Z' })
    );
    expect(ownBackups(to, env, home).own.length).toBe(4);

    // A database that is not one: the backup is refused, and retention never runs.
    rmSync(join(home, 'archon.db'));
    writeFileSync(join(home, 'archon.db'), 'not a database');
    const entries = readdirSync(to).sort();
    const failed = await runJob(home, scheduler);
    outputs.push(failed.output);
    expect(failed.exitCode).toBe(1);
    expect(readdirSync(to).sort()).toEqual(entries);
    const status = await command(scheduler, ['status'], {});
    const statusJson = await command(scheduler, ['status'], { json: true });
    outputs.push(status.output, statusJson.output);
    expect(status.code).toBe(0);
    expect(status.output).toContain('failed: copy_failed');
    expect(JSON.parse(statusJson.output)).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'copy_failed' } },
    });

    const record = await readHomeBackupScheduleRecord(
      homeBackupScheduleRecordPath(homeBackupScheduleTarget())
    );
    for (const seen of [JSON.stringify(record), ...outputs]) expect(seen).not.toContain(SECRET);

    const removed = await command(scheduler, ['remove'], { json: true });
    expect(JSON.parse(removed.output)).toMatchObject({ ok: true, removed: true });
    expect(existsSync(homeBackupScheduleRecordPath(homeBackupScheduleTarget()))).toBe(false);
    // Through the CLI's own route; with no definition left it asks no scheduler.
    const absent = cli(['home', 'backup-schedule', 'status', '--json'], env, home);
    expect(JSON.parse(absent.output)).toMatchObject({ ok: true, installed: false });
  }, 60_000);

  test('a destination that comes to resolve inside the home is refused at run time', async () => {
    const { root, home, scheduler } = createFixture();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const link = join(root, 'backups');
    symlinkSync(outside, link);
    expect((await command(scheduler, ['install'], { to: link, keep: '2' })).code).toBe(0);

    rmSync(link);
    mkdirSync(join(home, 'backups'));
    symlinkSync(join(home, 'backups'), link);
    const ran = await runJob(home, scheduler);
    expect(ran.exitCode).toBe(1);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
    const status = await command(scheduler, ['status'], { json: true });
    expect(JSON.parse(status.output)).toMatchObject({
      lastResult: { ok: false, refusal: { code: 'destination_inside_home' } },
    });
  }, 30_000);
});
