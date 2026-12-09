import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  backupSqlite,
  updateInstall,
  type CommandResult,
  type InstallHold,
  type UpdateDeps,
  type UpdateOptions,
} from './update-install';

const track = trackTempRoots();
const tempDir = (): string => track(mkdtempSync(join(tmpdir(), 'archon-update-install-')));

const FROM = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

interface Install {
  dirty: string;
  fastForward: boolean;
  hold: InstallHold | null;
  /** Live runs per read of `workflow status`; the last value repeats. */
  running: number[];
  heldHandStarts: number;
  pending: number;
  failing: Set<string>;
  wake: { installed: boolean; registered: boolean; pid: number };
}

/**
 * A fake install answering the commands the update runs, as the CLI and git answer them.
 * It records every command, so a test can say what was and was not run.
 */
function fakeInstall(overrides: Partial<Install> = {}) {
  const install: Install = {
    dirty: '',
    fastForward: true,
    hold: null,
    running: [0],
    heldHandStarts: 0,
    pending: 0,
    failing: new Set(),
    wake: { installed: true, registered: true, pid: 100 },
    ...overrides,
  };
  const ran: string[] = [];
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  let statusReads = 0;
  let head = FROM;
  const ok = (stdout: unknown = ''): CommandResult => ({
    code: 0,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
  });
  const answerGit = (command: string): CommandResult => {
    if (command === 'git rev-parse HEAD') return ok(head);
    if (command === 'git status --porcelain') return ok(install.dirty);
    if (command.startsWith('git rev-parse --verify')) return ok(TARGET);
    if (command.startsWith('git merge-base'))
      return { code: install.fastForward ? 0 : 1, stdout: '', stderr: '' };
    if (command.startsWith('git merge --ff-only')) head = TARGET;
    return ok();
  };
  const workflowStatus = (): CommandResult => {
    const running = install.running[Math.min(statusReads++, install.running.length - 1)] ?? 0;
    return ok({
      hold: install.hold,
      runs: Array.from({ length: running }, (_, index) => ({ id: `r${index}`, status: 'running' })),
      heldStarts: Array.from({ length: install.heldHandStarts }, (_, index) => ({
        kind: 'run',
        runId: `h${index}`,
      })),
    });
  };
  const archonAnswers: Record<string, () => CommandResult> = {
    'workflow status --all --json': workflowStatus,
    'workflow runs --all --json --limit 1': () => ok({ counts: { pending: install.pending } }),
    'workflow wake schedule status --json': () =>
      ok({
        installed: install.wake.installed,
        registered: install.wake.registered,
        lastPass: { pid: install.wake.pid, at: new Date(clock).toISOString() },
      }),
    'hold set --json': () => {
      const alreadySet = install.hold !== null;
      install.hold ??= { setBy: 'updater', setAt: new Date(clock).toISOString() };
      return ok({ hold: install.hold, alreadySet });
    },
    'hold lift --json': () => {
      install.hold = null;
      return ok({ lifted: true, failures: [] });
    },
  };
  const answer = (command: string): CommandResult => {
    if (command.startsWith('git ')) return answerGit(command);
    const args = command.replace(/^archon /, '');
    const name = args.split(' --')[0] ?? args;
    if (install.failing.has(name)) return { code: 1, stdout: '', stderr: `${name} failed` };
    return archonAnswers[args]?.() ?? ok();
  };
  const deps: UpdateDeps = {
    exec: async argv => {
      const command = argv.join(' ').replace(/^bun cli /, 'archon ');
      ran.push(command);
      return answer(command);
    },
    archon: (...args) => ['bun', 'cli', ...args],
    store: { kind: 'sqlite', path: '/home/archon.db' },
    discoverSources: async () => [{ source: '/packs/factory', cwd: '/repo' }],
    backupSqlite: async () => 'ok',
    archonOnPath: () => null,
    sleep: async ms => {
      clock += ms;
      // The wake job's scheduler starts a new watch once the old one saw the new commit.
      if (head === TARGET) install.wake.pid = 200;
    },
    now: () => new Date(clock),
  };
  return { install, ran, deps };
}

function options(overrides: Partial<UpdateOptions> = {}): UpdateOptions {
  return {
    checkout: '/repo',
    dryRun: false,
    remote: 'origin',
    backupDir: tempDir(),
    waitMinutes: 5,
    pollSeconds: 30,
    restartSeconds: 60,
    databaseBackedUp: false,
    workflowSources: [],
    ...overrides,
  };
}

const writes = (ran: string[]) =>
  ran.filter(command =>
    /^(git (fetch|merge )|archon hold|archon doctor|archon validate|bun install)/.test(command)
  );

describe('updateInstall', () => {
  it('holds, drains, backs up, updates, checks and lifts the hold it set', async () => {
    const { install, ran, deps } = fakeInstall({ running: [2, 0] });
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(true);
    expect(report.steps.map(step => [step.name, step.status])).toEqual([
      ['preflight', 'done'],
      ['hold', 'done'],
      ['drain', 'done'],
      ['backup', 'done'],
      ['fast-forward', 'done'],
      ['install', 'done'],
      ['doctor', 'done'],
      ['trigger-check', 'done'],
      ['validate', 'done'],
      ['validate', 'done'],
      ['wake-restart', 'done'],
      ['lift', 'done'],
    ]);
    expect(ran).toContain('archon validate workflows --workflow-source /packs/factory --json');
    expect(install.hold).toBeNull();
  });

  it('never lifts a hold it did not set, and says so', async () => {
    const owner = { setBy: 'owner', setAt: '2026-12-08T19:13:51.000Z' };
    const { install, ran, deps } = fakeInstall({ hold: owner });
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(true);
    expect(report.hold).toEqual({
      before: owner,
      setByThisUpdate: false,
      liftedByThisUpdate: false,
    });
    expect(ran).not.toContain('archon hold lift --json');
    expect(install.hold).toEqual(owner);
  });

  it('does not wait on a hand start that waits for the hold', async () => {
    const { deps } = fakeInstall({ pending: 1, heldHandStarts: 1 });
    const report = await updateInstall(options(), deps);
    expect(report.steps.find(step => step.name === 'drain')?.status).toBe('done');
  });

  it('ends a drain that times out with the hold still set and nothing cancelled', async () => {
    const { install, ran, deps } = fakeInstall({ running: [1] });
    const report = await updateInstall(options({ waitMinutes: 2 }), deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'drain', status: 'failed' });
    expect(report.message).toContain('still set');
    expect(install.hold?.setBy).toBe('updater');
    expect(ran.some(command => /cancel|abandon|merge --ff-only/.test(command))).toBe(false);
  });

  it('keeps its hold when a check fails, after running every check', async () => {
    const { install, ran, deps } = fakeInstall({ failing: new Set(['doctor']) });
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(false);
    expect(ran).toContain('archon trigger check --json');
    expect(ran).not.toContain('archon hold lift --json');
    expect(install.hold?.setBy).toBe('updater');
    expect(report.message).toContain('doctor');
  });

  it('reports an unreadable CLI answer and keeps its hold', async () => {
    const { install, deps } = fakeInstall();
    const exec = deps.exec;
    let reads = 0;
    deps.exec = async (argv, cwd) =>
      argv.join(' ').includes('workflow runs') && ++reads > 1
        ? { code: 0, stdout: '{"runs":[]}', stderr: '' }
        : exec(argv, cwd);
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'unexpected', status: 'failed' });
    expect(report.message).toContain('still set');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('refuses a dirty checkout before holding anything', async () => {
    const { ran, deps } = fakeInstall({ dirty: ' M package.json' });
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(false);
    expect(report.steps).toEqual([
      expect.objectContaining({ name: 'preflight', status: 'failed' }),
    ]);
    expect(writes(ran)).toEqual([]);
  });

  it('refuses a target that is not a fast-forward', async () => {
    const { ran, deps } = fakeInstall({ fastForward: false });
    const report = await updateInstall(options({ ref: 'origin/main' }), deps);
    expect(report.ok).toBe(false);
    expect(report.steps[0]?.summary).toContain('origin/main is not a fast-forward');
    expect(ran.some(command => command.startsWith('archon hold'))).toBe(false);
  });

  it('does not back up PostgreSQL and needs the operator to say a backup exists', async () => {
    const { ran, deps } = fakeInstall();
    deps.store = { kind: 'postgresql' };
    const refused = await updateInstall(options(), deps);
    expect(refused.steps[0]?.summary).toContain('pg_dump');
    expect(writes(ran)).toEqual(['git fetch --quiet origin']);
    const updated = await updateInstall(options({ databaseBackedUp: true }), fakeInstall().deps);
    expect(updated.ok).toBe(true);
  });

  it('fails the update when the wake job does not come back on the new code', async () => {
    const { install, deps } = fakeInstall();
    const sleep = deps.sleep;
    deps.sleep = async ms => {
      await sleep(ms);
      install.wake.pid = 100;
    };
    const report = await updateInstall(options(), deps);
    expect(report.ok).toBe(false);
    expect(report.steps.find(step => step.name === 'wake-restart')?.status).toBe('failed');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('plans every step in a dry run and writes nothing', async () => {
    const { ran, deps } = fakeInstall();
    const report = await updateInstall(options({ dryRun: true }), deps);
    expect(report.ok).toBe(true);
    expect(report.steps.slice(1).every(step => step.status === 'planned')).toBe(true);
    expect(writes(ran)).toEqual([]);
  });
});

describe('the SQLite backup', () => {
  it('copies a live WAL database and the copy passes quick_check', async () => {
    const dir = tempDir();
    const path = join(dir, 'archon.db');
    const live = new Database(path);
    live.run('PRAGMA journal_mode = WAL');
    live.run('CREATE TABLE runs (id TEXT)');
    live.run("INSERT INTO runs VALUES ('r1')");
    const dest = join(dir, 'backup.db');
    expect(await backupSqlite(path, dest)).toBe('ok');
    live.close();
    const copy = new Database(dest, { readonly: true });
    expect(copy.query('SELECT id FROM runs').values()).toEqual([['r1']]);
    copy.close();
  });
});
