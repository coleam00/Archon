// @archon-test-isolated
/**
 * Restore puts a backup's database and operator files back into a scratch home, keeps what it
 * replaces, and refuses, with nothing in the home changed, while anything may use the store.
 * It opens and closes the process's one database connection, so it runs isolated.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { writeServerRecord } from '@archon/paths/server-discovery';
import { trackTempRoots } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { recordWakePass } from '../workflows/wake-last-pass';
import type { BackupHomeResult, HomeBackupDeps } from './home-backup';
import type { RestoreHomeResult } from './home-restore';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';

const { backup, restore } = operatorOperations;
const track = trackTempRoots();
const posix = process.platform !== 'win32';
const ENV_SECRET = 'env-secret-value-5531';
const KEY_SECRET = 'credential-secret-value-7702';

const SAVED_ENV = [
  'ARCHON_HOME',
  'DATABASE_URL',
  'ARCHON_WEBHOOK_SOURCES',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
] as const;
const saved = Object.fromEntries(SAVED_ENV.map(key => [key, process.env[key]]));
let home: string;
let backups: string;
let tick = 0;

function deps(storeKind: 'sqlite' | 'postgresql' = 'sqlite'): HomeBackupDeps {
  return {
    install: {
      engineVersion: '9.9.9',
      storeKind: async () => storeKind,
      getUserRole: async () => undefined,
      now: () => new Date(Date.UTC(2026, 11, 11) + 1000 * tick++),
    },
  };
}

const runRestore = (path: string, storeKind?: 'postgresql') =>
  invokeOperation(restore, deps(storeKind), { backup: path }, { kind: 'operator' }, 'test');

async function restored(path: string): Promise<RestoreHomeResult> {
  const outcome = await runRestore(path);
  if (!outcome.ok) throw new Error(`restore refused: ${outcome.refusal.message}`);
  return outcome.result;
}

/** A run in the store, ended unless `live`; the connection is closed again. */
async function addRun(live = false): Promise<string> {
  const store = createWorkflowStore();
  const run = await store.createWorkflowRun({ workflow_name: 'restore-test', user_message: '' });
  if (!live) {
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
  }
  await closeDatabase();
  return run.id;
}

async function runIds(): Promise<string[]> {
  const { runs } = await createWorkflowStore().listWorkflowRuns({ limit: 100 });
  return runs.map(run => run.id).sort();
}

/** Back up the home now; the connection is closed again. */
async function backedUp(): Promise<BackupHomeResult> {
  const outcome = await invokeOperation(
    backup,
    deps(),
    { to: backups },
    { kind: 'operator' },
    'test'
  );
  if (!outcome.ok) throw new Error(`backup refused: ${outcome.refusal.message}`);
  await closeDatabase();
  return outcome.result;
}

/**
 * Every entry under `root`, with its size, mtime and mode: what a refusal must not change. The
 * mtime of `archon.db-shm` is left out: it is SQLite's shared-memory index, which every reader
 * of a WAL store touches, a read-only one too.
 */
async function snapshot(root: string): Promise<string[]> {
  const entries: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const entry = await lstat(path);
      const mtime = name === 'archon.db-shm' ? '' : String(entry.mtimeMs);
      entries.push(`${relative(root, path)} ${String(entry.size)} ${mtime} ${String(entry.mode)}`);
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return entries;
}

beforeEach(async () => {
  tick = 0;
  const root = await realpath(track(await mkdtemp(join(tmpdir(), 'archon-home-restore-'))));
  home = join(root, 'home');
  backups = join(root, 'backups');
  await mkdir(home);
  process.env.ARCHON_HOME = home;
  delete process.env.DATABASE_URL;
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  resetDatabase();
  await writeFile(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  await writeFile(join(home, '.env'), `ANTHROPIC_API_KEY=${ENV_SECRET}\n`, { mode: 0o644 });
  await writeFile(join(home, 'credential-key'), KEY_SECRET, { mode: 0o644 });
  await mkdir(join(home, 'bindings', 'acme'), { recursive: true });
  await writeFile(join(home, 'bindings', 'acme', 'widgets.json'), '{}\n');
  // The home's store, created and migrated as any command creates it.
  await getDatabase().query('SELECT 1');
  await closeDatabase();
});

afterEach(async () => {
  await closeDatabase();
  for (const key of SAVED_ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('restore', () => {
  test('puts the database and the operator files back into an emptied home, secrets owner-only', async () => {
    const ended = await addRun();
    const { path } = await backedUp();
    await rm(home, { recursive: true });

    const result = await restored(path);
    expect(await readFile(join(home, 'config.yaml'), 'utf8')).toBe('defaultAssistant: claude\n');
    expect(await readFile(join(home, 'bindings', 'acme', 'widgets.json'), 'utf8')).toBe('{}\n');
    expect(await readFile(join(home, 'credential-key'), 'utf8')).toBe(KEY_SECRET);
    if (posix)
      for (const secret of ['.env', 'credential-key', 'archon.db'])
        expect((await lstat(join(home, secret))).mode & 0o777).toBe(0o600);
    expect(await runIds()).toEqual([ended]);
    // Nothing was there to replace, so nothing is kept.
    expect(result.replaced).toBeNull();
    expect(existsSync(join(home, 'restores'))).toBe(false);
    expect(result.restoredStore).toEqual({ hold: null, runs: { live: [], paused: 0 } });
    const reported = JSON.stringify(result);
    expect(reported).not.toContain(ENV_SECRET);
    expect(reported).not.toContain(KEY_SECRET);
  });

  test('keeps what it replaces in restores/<stamp>/replaced, and leaves no entry the backup lacks', async () => {
    const ended = await addRun();
    const { path } = await backedUp();
    const later = await addRun();
    await writeFile(join(home, 'config.yaml'), 'defaultAssistant: codex\n');
    await mkdir(join(home, 'workflows'));
    await writeFile(join(home, 'workflows', 'added-later.yaml'), 'name: later\n');

    const result = await restored(path);
    expect(await readFile(join(home, 'config.yaml'), 'utf8')).toBe('defaultAssistant: claude\n');
    expect(existsSync(join(home, 'workflows'))).toBe(false);
    expect(await runIds()).toEqual([ended]);
    const replaced = result.replaced ?? '';
    expect(replaced.startsWith(join(home, 'restores'))).toBe(true);
    expect(await readFile(join(replaced, 'config.yaml'), 'utf8')).toBe('defaultAssistant: codex\n');
    expect(await readFile(join(replaced, 'workflows', 'added-later.yaml'), 'utf8')).toBe(
      'name: later\n'
    );
    // The replaced store holds every run it had, and the hold restore set before the swap.
    const old = new Database(join(replaced, 'archon.db'), { readonly: true });
    try {
      const ids = old.query('SELECT id FROM remote_agent_workflow_runs').values().flat();
      expect(ids.sort()).toEqual([ended, later].sort());
    } finally {
      old.close();
    }
  });

  test('reports runs the restored store records as live, and never marks them', async () => {
    const live = await addRun(true);
    const { path } = await backedUp();
    // Settled here, so the current store has nothing live and restore proceeds.
    const store = createWorkflowStore();
    await store.claimPendingWorkflowRun(live);
    await store.completeWorkflowRun(live, { duration_ms: 1 });
    await closeDatabase();

    const result = await restored(path);
    expect(result.restoredStore.runs.live).toEqual([live]);
    expect((await createWorkflowStore().getWorkflowRun(live))?.status).toBe('pending');
  });
});

describe('restore refuses, with nothing in the home changed', () => {
  async function refusedUnchanged(path: string, storeKind?: 'postgresql') {
    await closeDatabase();
    const before = await snapshot(home);
    const outcome = await runRestore(path, storeKind);
    expect(await snapshot(home)).toEqual(before);
    expect(existsSync(join(home, 'restores'))).toBe(false);
    if (outcome.ok) throw new Error('restore was not refused');
    return outcome.refusal;
  }

  test('while a run is live, naming it', async () => {
    await addRun();
    const { path } = await backedUp();
    const live = await addRun(true);
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'runs_live',
      runs: [{ runId: live, state: 'live' }],
    });
  });

  test('while a server runs for the home', async () => {
    const { path } = await backedUp();
    writeServerRecord({
      pid: process.pid,
      port: 3090,
      host: '127.0.0.1',
      version: 'test',
      startedAt: new Date().toISOString(),
      storeId: 'test',
    });
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'server_running',
      pid: process.pid,
      port: 3090,
    });
  });

  test('while a waker may run', async () => {
    const { path } = await backedUp();
    await recordWakePass('once', true, []);
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'waker_may_run', record: 'once' });
  });

  test('while the install hold is set', async () => {
    const { path } = await backedUp();
    await createWorkflowStore().setHold({
      target: { scope: 'install' },
      setBy: 'someone',
      reason: null,
    });
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'install_held', setBy: 'someone' });
  });

  test('when the current store does not open', async () => {
    const { path } = await backedUp();
    await writeFile(join(home, 'archon.db'), 'not a database');
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'store_unreadable' });
  });

  test("when the backup's database copy does not check", async () => {
    const { path } = await backedUp();
    await writeFile(join(path, 'archon.db'), 'not a database');
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'copy_failed' });
  });

  test('when the backup is incomplete or its manifest does not read', async () => {
    const { path } = await backedUp();
    await rm(join(path, 'files', 'credential-key'));
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'backup_incomplete',
      missing: ['credential-key'],
    });
    await writeFile(join(path, 'manifest.json'), '{}');
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'backup_unreadable' });
  });

  test('on PostgreSQL, with the reason', async () => {
    const { path } = await backedUp();
    const refusal = await refusedUnchanged(path, 'postgresql');
    expect(refusal).toMatchObject({ code: 'store_not_copyable', store: 'postgresql' });
    expect(refusal.message).toContain('pg_restore');
  });
});
