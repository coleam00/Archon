import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { InstallKind } from '@archon/paths/install-kind';
import type { Hold } from '@archon/workflows/schemas/hold';
import type { HeldStart } from '@archon/workflows/resource-start-store';
import {
  updateInstall,
  type CommandResult,
  type InstallHold,
  type UpdateDeps,
  type UpdateOptions,
  type UpdateReport,
  type UpdateResult,
} from './update';
import { backupSqlite } from './update-deps';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { listLiveRuns } from './workflow-held-starts';

const track = trackTempRoots();
const tempDir = (): string => track(mkdtempSync(join(tmpdir(), 'archon-update-')));

const FROM = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

interface Install {
  dirty: string;
  upstream: string | null;
  fastForward: boolean;
  hold: InstallHold | null;
  /** Live runs per read; the last value repeats. */
  live: number[];
  failing: Set<string>;
  wake: { installed: boolean; registered: boolean; pid: number };
}

/**
 * A fake source install: git answers as git does, the engine deps answer from `install`, and
 * every command and dep call is recorded, so a test can say what was and was not done.
 */
function fakeInstall(overrides: Partial<Install> = {}) {
  const install: Install = {
    dirty: '',
    upstream: 'origin/dev',
    fastForward: true,
    hold: null,
    live: [0],
    failing: new Set(),
    wake: { installed: true, registered: true, pid: 100 },
    ...overrides,
  };
  const ran: string[] = [];
  const calls: string[] = [];
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  let runReads = 0;
  let head = FROM;
  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
  const answerGit = (command: string): CommandResult => {
    if (command === 'git rev-parse HEAD') return ok(head);
    if (command === 'git status --porcelain') return ok(install.dirty);
    if (command.includes('@{upstream}'))
      return install.upstream === null
        ? { code: 128, stdout: '', stderr: 'fatal: no upstream configured' }
        : ok(install.upstream);
    if (command.startsWith('git rev-parse --verify')) return ok(TARGET);
    if (command.startsWith('git merge-base'))
      return { code: install.fastForward ? 0 : 1, stdout: '', stderr: '' };
    if (command.startsWith('git merge --ff-only')) head = TARGET;
    return ok();
  };
  const deps: UpdateDeps = {
    exec: async argv => {
      const command = argv.join(' ').replace(/^bun cli /, 'archon ');
      ran.push(command);
      if (command.startsWith('git ')) return answerGit(command);
      const name = command.replace(/^archon /, '').split(' --')[0] ?? '';
      if (install.failing.has(name)) return { code: 1, stdout: '', stderr: `${name} failed` };
      return ok();
    },
    archon: (...args) => ['bun', 'cli', ...args],
    store: { kind: 'sqlite', path: '/home/archon.db' },
    holds: {
      current: async () => {
        calls.push('holds.current');
        return install.hold;
      },
      set: async () => {
        calls.push('holds.set');
        const alreadySet = install.hold !== null;
        install.hold ??= { setBy: 'updater', setAt: new Date(clock).toISOString() };
        return { hold: install.hold, alreadySet };
      },
      liftIfSetAt: async setAt => {
        calls.push('holds.liftIfSetAt');
        if (install.hold?.setAt !== setAt) return { lifted: false, drainFailures: [] };
        install.hold = null;
        return { lifted: true, drainFailures: [] };
      },
    },
    runs: async () => {
      calls.push('runs');
      const live = install.live[Math.min(runReads++, install.live.length - 1)] ?? 0;
      return { live: Array.from({ length: live }, (_, index) => `r${index}`), paused: 0 };
    },
    wakeJob: async () => {
      calls.push('wakeJob');
      return install.wake.installed
        ? {
            installed: true,
            path: '/home/job.plist',
            registered: install.wake.registered,
            lastPass: {
              at: new Date(clock).toISOString(),
              pid: install.wake.pid,
              ok: true,
              parts: {},
            },
          }
        : { installed: false };
    },
    services: async () => {
      calls.push('services');
      return [{ kind: 'serve', pid: 42, port: 3090 }];
    },
    discoverSources: async () => [{ source: '/packs/factory', cwd: '/repo' }],
    backupSqlite: async () => {
      calls.push('backupSqlite');
      return 'ok';
    },
    archonOnPath: () => null,
    sleep: async ms => {
      clock += ms;
      // The wake job's scheduler starts a new watch once the old one saw the new commit.
      if (head === TARGET) install.wake.pid = 200;
    },
    now: () => new Date(clock),
  };
  return { install, ran, calls, deps };
}

function options(overrides: Partial<UpdateOptions> = {}): UpdateOptions {
  return {
    checkout: '/repo',
    dryRun: false,
    backupDir: tempDir(),
    waitMinutes: 5,
    pollSeconds: 30,
    restartSeconds: 60,
    databaseBackedUp: false,
    workflowSources: [],
    ...overrides,
  };
}

/** Update a source install through `deps`. */
async function update(deps: UpdateDeps, overrides: Partial<UpdateOptions> = {}) {
  const result = await updateInstall(options(overrides), {
    installKind: 'source',
    connect: async () => deps,
  });
  if (result.installKind !== 'source') throw new Error('a source install was refused');
  return result;
}

const writes = (ran: string[]) =>
  ran.filter(command =>
    /^(git (fetch|merge )|archon doctor|archon validate|archon trigger|bun install)/.test(command)
  );
const holdWrites = (calls: string[]) =>
  calls.filter(call => call === 'holds.set' || call === 'holds.liftIfSetAt');
const stepOf = (report: UpdateReport, name: string) =>
  report.steps.find(step => step.name === name);

describe('archon update on a source install', () => {
  it('holds, drains, backs up, updates, checks and lifts the hold it set', async () => {
    const { install, ran, deps } = fakeInstall({ live: [0, 2, 0] });
    const report = await update(deps);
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
    expect(report.targetRef).toBe('origin/dev');
    expect(report.restart).toEqual([{ kind: 'serve', pid: 42, port: 3090 }]);
    expect(ran).toContain('archon validate workflows --workflow-source /packs/factory --json');
    expect(report.hold.liftedByThisUpdate).toBe(true);
    expect(install.hold).toBeNull();
  });

  it('keeps a hold someone else set and never tries to lift it', async () => {
    const owner = { setBy: 'owner', setAt: '2026-12-08T19:13:51.000Z' };
    const { install, calls, deps } = fakeInstall({ hold: owner });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(report.hold).toEqual({
      before: owner,
      setByThisUpdate: null,
      liftedByThisUpdate: false,
    });
    expect(calls).not.toContain('holds.liftIfSetAt');
    expect(stepOf(report, 'lift')?.status).toBe('skipped');
    expect(install.hold).toEqual(owner);
  });

  it('keeps the hold when it is no longer the one this update set', async () => {
    const { install, deps } = fakeInstall();
    const replaced = { setBy: 'owner', setAt: '2026-12-09T11:00:00.000Z' };
    // Someone lifts this update's hold and sets their own while it installs.
    const exec = deps.exec;
    deps.exec = async (argv, cwd) => {
      if (argv[1] === 'install') install.hold = replaced;
      return exec(argv, cwd);
    };
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(stepOf(report, 'lift')).toMatchObject({
      status: 'skipped',
      summary: expect.stringContaining('no longer the one this update set'),
    });
    expect(report.hold.liftedByThisUpdate).toBe(false);
    expect(install.hold).toEqual(replaced);
  });

  it('waits for a live run to end on its own', async () => {
    const { ran, calls, deps } = fakeInstall({ live: [1, 1, 1, 0] });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(calls.filter(call => call === 'runs').length).toBeGreaterThanOrEqual(4);
    expect(ran.some(command => /cancel|abandon|delete/.test(command))).toBe(false);
  });

  it('ends a drain that times out with its hold still set and nothing cancelled', async () => {
    const { install, ran, deps } = fakeInstall({ live: [1] });
    const report = await update(deps, { waitMinutes: 2 });
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'drain', status: 'failed' });
    expect(report.message).toContain('still set');
    expect(install.hold?.setBy).toBe('updater');
    expect(ran.some(command => /cancel|abandon|merge --ff-only/.test(command))).toBe(false);
  });

  it('keeps its hold when a check fails, after running every check', async () => {
    const { install, ran, calls, deps } = fakeInstall({ failing: new Set(['doctor']) });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(ran).toContain('archon trigger check --json');
    expect(calls).not.toContain('holds.liftIfSetAt');
    expect(install.hold?.setBy).toBe('updater');
    expect(report.message).toContain('doctor');
    expect(report.message).toContain('still set');
  });

  it('keeps its hold when an engine read throws mid-update', async () => {
    const { install, deps } = fakeInstall();
    const runs = deps.runs;
    let reads = 0;
    deps.runs = async () => {
      if (++reads > 2) throw new Error('database is locked');
      return runs();
    };
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'unexpected', status: 'failed' });
    expect(report.message).toContain('still set');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('refuses a dirty checkout before holding anything', async () => {
    const { ran, calls, deps } = fakeInstall({ dirty: ' M package.json' });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps).toEqual([
      expect.objectContaining({ name: 'preflight', status: 'failed' }),
    ]);
    expect(writes(ran)).toEqual([]);
    expect(holdWrites(calls)).toEqual([]);
  });

  it('refuses a target that is not a fast-forward', async () => {
    const { calls, deps } = fakeInstall({ fastForward: false });
    const report = await update(deps, { ref: 'origin/main' });
    expect(report.ok).toBe(false);
    expect(report.steps[0]?.summary).toContain('origin/main is not a fast-forward');
    expect(holdWrites(calls)).toEqual([]);
  });

  it('refuses a branch with no upstream unless --ref names the target', async () => {
    const refused = fakeInstall({ upstream: null });
    const report = await update(refused.deps);
    expect(report.steps[0]?.summary).toContain('--ref');
    expect(writes(refused.ran)).toEqual([]);
    const named = await update(fakeInstall({ upstream: null }).deps, { ref: 'origin/main' });
    expect(named.ok).toBe(true);
  });

  it('does not back up PostgreSQL and needs the operator to say a backup exists', async () => {
    const { ran, calls, deps } = fakeInstall();
    deps.store = { kind: 'postgresql' };
    const refused = await update(deps);
    expect(refused.steps[0]?.summary).toContain('pg_dump');
    expect(writes(ran)).toEqual(['git fetch --quiet']);
    expect(holdWrites(calls)).toEqual([]);
    const confirmed = fakeInstall();
    confirmed.deps.store = { kind: 'postgresql' };
    const updated = await update(confirmed.deps, { databaseBackedUp: true });
    expect(updated.ok).toBe(true);
    expect(stepOf(updated, 'backup')?.status).toBe('skipped');
  });

  it('fails the update when the wake job does not come back on the new code', async () => {
    const { install, deps } = fakeInstall();
    const sleep = deps.sleep;
    deps.sleep = async ms => {
      await sleep(ms);
      install.wake.pid = 100;
    };
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(stepOf(report, 'wake-restart')?.status).toBe('failed');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('plans every step in a dry run and writes nothing, not even a fetch', async () => {
    const { ran, calls, deps } = fakeInstall();
    const report = await update(deps, { dryRun: true });
    expect(report.ok).toBe(true);
    expect(report.steps.slice(1).every(step => step.status === 'planned')).toBe(true);
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('holds.set');
    expect(calls).not.toContain('holds.liftIfSetAt');
    expect(calls).not.toContain('backupSqlite');
  });
});

describe('archon update on another install kind', () => {
  it.each([
    ['docker', 'docker compose pull'],
    ['homebrew', 'brew upgrade archon'],
    ['quick-installer', 'https://archon.diy/install'],
  ] as const)('refuses %s before opening anything and names what to run', async (kind, command) => {
    let connected = false;
    const result: UpdateResult = await updateInstall(options(), {
      installKind: kind satisfies InstallKind,
      connect: async () => {
        connected = true;
        return fakeInstall().deps;
      },
    });
    expect(result.ok).toBe(false);
    expect(connected).toBe(false);
    if (result.installKind === 'source') throw new Error('not refused');
    expect(result.instead.join('\n')).toContain(command);
  });
});

describe('live runs', () => {
  const hold: Hold = {
    id: 'install',
    target: { scope: 'install' },
    setBy: 'owner',
    setAt: '2026-12-09T10:00:00.000Z',
    reason: null,
  };
  const queued: HeldStart = {
    kind: 'queued',
    requestId: 'queued-run',
    hostId: 'host',
    resource: 'pool',
    workflow: 'stage',
    queuedAt: '2026-12-09T10:00:00.000Z',
    holds: [hold],
  };

  it('does not count a start a hold keeps as live', async () => {
    const runs = {
      running: [{ id: 'running-run' }],
      pending: [{ id: 'queued-run' }, { id: 'starting-run' }],
      paused: [{ id: 'paused-run' }],
    };
    const host = {
      deps: {
        store: {
          listHolds: async () => ({ holds: [hold], allows: [] }),
          listWorkflowRuns: async ({ status }: { status?: string[] } = {}) => ({
            runs: (status ?? []).flatMap(name => runs[name as keyof typeof runs] ?? []),
          }),
          // The queued start has its request; the pending run without one is not held.
          getResourceStartRequest: async (id: string) => (id === 'queued-run' ? {} : null),
          holdsKeeping: async () => [],
          listHeldStarts: async () => [queued],
        },
      },
      // Only the store reads `listLiveRuns` makes.
    } as unknown as WorkflowHost;
    expect(await listLiveRuns(host)).toEqual({
      live: ['running-run', 'starting-run'],
      paused: 1,
    });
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
