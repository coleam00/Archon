// @archon-test-isolated
/**
 * Compact rewrites a scratch home's SQLite store so the space deleted rows left is given back,
 * and refuses, with nothing in the home changed, while anything may use the store. It opens and
 * closes the process's one database connection, so it runs isolated.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths';
import { writeServerRecord } from '@archon/paths/server-discovery';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createCodebase } from '../db/codebases';
import { closeDatabase, getDatabase, getSqliteDbPath, resetDatabase } from '../db/connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { recordWakePass } from '../workflows/wake-last-pass';
import type { HomeBackupDeps } from './home-backup-install';
import type { CompactHomeResult } from './home-compact';
import { invokeOperation, type PermissionDeps } from './operation';
import { operatorOperations } from './operator-operations';

const { backupCompact: compact } = operatorOperations;
const track = trackTempRoots();

const saved = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };
let home: string;
let codebaseId: string;
let tick = 0;

// The operator, who every call here acts as, is let through with no role read.
function deps(
  over: { storeKind?: 'sqlite' | 'postgresql' | 'files'; freeBytes?: number } = {}
): HomeBackupDeps & PermissionDeps {
  return {
    userOf: async () => null,
    install: {
      engineVersion: '9.9.9',
      storeKind: async () => over.storeKind ?? 'sqlite',
      now: () => new Date(Date.UTC(2026, 11, 11) + 1000 * tick++),
      freeBytes: async () => over.freeBytes ?? Number.MAX_SAFE_INTEGER,
    },
  };
}

const runCompact = (with_: HomeBackupDeps & PermissionDeps = deps()) =>
  invokeOperation(compact, with_, {}, { kind: 'operator' }, 'test');

/** A run in the store, ended unless `live`, on item `item` of project `compact` when given. */
async function addRun(live = false, item?: string): Promise<string> {
  const store = createWorkflowStore();
  const run = await store.createWorkflowRun({
    workflow_name: 'compact-test',
    user_message: '',
    ...(item === undefined ? {} : { codebase_id: codebaseId, item_key: item }),
  });
  if (!live) {
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
  }
  await closeDatabase();
  return run.id;
}

/** Every entry under the home, with its size, mtime and mode, but the `-shm` index's mtime. */
async function snapshot(): Promise<string[]> {
  const entries: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const entry = await lstat(path);
      const mtime = name === 'archon.db-shm' ? '' : String(entry.mtimeMs);
      entries.push(`${relative(home, path)} ${String(entry.size)} ${mtime} ${String(entry.mode)}`);
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(home);
  return entries;
}

beforeEach(async () => {
  tick = 0;
  home = join(await realpath(track(await mkdtemp(join(tmpdir(), 'archon-home-compact-')))), 'h');
  await mkdir(home);
  process.env.ARCHON_HOME = home;
  delete process.env.DATABASE_URL;
  resetDatabase();
  codebaseId = (await createCodebase({ name: 'compact', default_cwd: home })).id;
  await closeDatabase();
});

afterEach(async () => {
  await closeDatabase();
  if (saved.home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = saved.home;
  if (saved.url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved.url;
  resetDatabase();
});

test('gives back the space of deleted events, and leaves a store that opens and checks', async () => {
  const run = await addRun();
  // Retention deleting a run's streamed events: the rows go, the file keeps its pages.
  const writer = new Database(getSqliteDbPath());
  const payload = JSON.stringify({ text: 'x'.repeat(4000) });
  writer.transaction(() => {
    for (let i = 0; i < 2000; i++)
      writer.run(
        "INSERT INTO remote_agent_workflow_events (workflow_run_id, event_order, event_type, data) VALUES (?, ?, 'provider', ?)",
        [run, 10_000 + i, payload]
      );
  })();
  // As retention does: the delete trigger copies each event into the archive, so the copies go too.
  writer.run('DELETE FROM remote_agent_workflow_events');
  writer.run('DELETE FROM remote_agent_workflow_event_archive');
  writer.run('PRAGMA wal_checkpoint(TRUNCATE)');
  writer.close();
  const fileBefore = (await stat(getSqliteDbPath())).size;

  const outcome = await runCompact();
  if (!outcome.ok) throw new Error(`compact refused: ${outcome.refusal.message}`);
  const result: CompactHomeResult = outcome.result;
  expect(result.before.bytes).toBeGreaterThanOrEqual(fileBefore);
  expect(result.after.bytes).toBeLessThan(result.before.bytes / 4);
  expect((await stat(getSqliteDbPath())).size).toBeLessThan(fileBefore / 4);
  expect(result.quickCheck).toBe('ok');

  // The store passes a full integrity check, opens as a read-only command opens it (the
  // rewrite changed the schema cookie its fingerprint holds), keeps its rows, and holds no hold.
  const checked = new Database(getSqliteDbPath(), { readonly: true });
  expect(checked.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
  checked.close();
  await getDatabase({ readOnly: true }).query('SELECT 1');
  await closeDatabase();
  const store = createWorkflowStore();
  expect((await store.getWorkflowRun(run))?.status).toBe('completed');
  expect((await store.listHolds()).holds).toEqual([]);
});

describe('compact refuses, with nothing in the home changed', () => {
  async function refusedUnchanged(with_?: HomeBackupDeps & PermissionDeps) {
    await closeDatabase();
    const before = await snapshot();
    const outcome = await runCompact(with_);
    await closeDatabase();
    expect(await snapshot()).toEqual(before);
    if (outcome.ok) throw new Error('compact was not refused');
    return outcome.refusal;
  }

  test('while a run is live, naming it', async () => {
    const live = await addRun(true);
    const refusal = await refusedUnchanged();
    expect(refusal).toMatchObject({ code: 'runs_live', runs: [{ runId: live, state: 'live' }] });
    expect(refusal.message).toContain('compact never marks a run');
  });

  test('while a hand start waits on a project hold, naming it', async () => {
    const waiting = await addRun(true, 'widgets');
    await createWorkflowStore().setHold({
      target: {
        scope: 'project',
        projectKey: projectKeyForCodebase(
          { name: 'compact', default_cwd: home, storage_key: null },
          home
        ),
      },
      setBy: 'someone',
      reason: null,
    });
    expect(await refusedUnchanged()).toMatchObject({
      code: 'runs_live',
      runs: [{ runId: waiting, state: 'waiting' }],
    });
  });

  test('while a server runs for the home', async () => {
    writeServerRecord({
      pid: process.pid,
      port: 3090,
      host: '127.0.0.1',
      version: 'test',
      startedAt: new Date().toISOString(),
      storeId: 'test',
    });
    const refusal = await refusedUnchanged();
    expect(refusal).toMatchObject({ code: 'server_running', pid: process.pid, port: 3090 });
    expect(refusal.message).toContain('run compact again');
  });

  test('while a waker may run', async () => {
    await recordWakePass('once', true, []);
    const refusal = await refusedUnchanged();
    expect(refusal).toMatchObject({ code: 'waker_may_run', record: 'once' });
    expect(refusal.message).toContain('so compact cannot rewrite it');
  });

  test('while someone else holds the install, and leaves their hold set', async () => {
    await createWorkflowStore().setHold({
      target: { scope: 'install' },
      setBy: 'someone',
      reason: null,
    });
    expect(await refusedUnchanged()).toMatchObject({ code: 'install_held', setBy: 'someone' });
    const { holds } = await createWorkflowStore().listHolds();
    expect(holds.map(hold => hold.setBy)).toEqual(['someone']);
  });

  test('while a connection no record names has the store open', async () => {
    const other = new Database(getSqliteDbPath());
    try {
      other.query('SELECT 1').get();
      expect(await refusedUnchanged()).toMatchObject({ code: 'store_in_use' });
    } finally {
      other.close();
    }
  });

  test('when the store does not open', async () => {
    await rm(join(home, 'archon.db-wal'), { force: true });
    await rm(join(home, 'archon.db-shm'), { force: true });
    await writeFile(join(home, 'archon.db'), 'not a database');
    expect(await refusedUnchanged()).toMatchObject({ code: 'store_unreadable' });
  });

  test('when the volume has less free space than the store, naming both numbers', async () => {
    const refusal = await refusedUnchanged(deps({ freeBytes: 1024 }));
    expect(refusal).toMatchObject({ code: 'disk_insufficient', freeBytes: 1024 });
    if (refusal.code !== 'disk_insufficient') throw new Error('not disk_insufficient');
    expect(refusal.neededBytes).toBeGreaterThan(1024);
    expect(refusal.message).toContain(`${String(refusal.neededBytes)} bytes`);
    expect(refusal.message).toContain('1024 bytes');
  });

  test('on PostgreSQL, saying Archon does not compact it and who owns VACUUM', async () => {
    const refusal = await refusedUnchanged(deps({ storeKind: 'postgresql' }));
    expect(refusal).toMatchObject({ code: 'store_not_compactable', store: 'postgresql' });
    expect(refusal.message).toContain('Archon does not compact PostgreSQL');
    expect(refusal.message).toContain('provider own VACUUM');
  });

  test('on the file store', async () => {
    expect(await refusedUnchanged(deps({ storeKind: 'files' }))).toMatchObject({
      code: 'store_not_compactable',
      store: 'files',
    });
  });

  test('when the home has no store yet', async () => {
    for (const suffix of ['', '-wal', '-shm'])
      await rm(join(home, `archon.db${suffix}`), { force: true });
    expect(await refusedUnchanged()).toMatchObject({ code: 'store_absent' });
  });
});

test('refuses a run that went live once the install hold was set, and withdraws its hold', async () => {
  const run = await addRun();
  // The run goes live, from another connection, the first time compact reads the clock while
  // its install hold is in the store: only a check made after the hold can see it.
  let wentLive = false;
  const { install, userOf } = deps();
  const outcome = await runCompact({
    userOf,
    install: {
      ...install,
      now: () => {
        if (!wentLive) {
          const other = new Database(getSqliteDbPath());
          if (other.query('SELECT 1 FROM remote_agent_install_hold').get() !== null) {
            other.run("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = ?", [
              run,
            ]);
            wentLive = true;
          }
          other.close();
        }
        return install.now();
      },
    },
  });
  expect(wentLive).toBe(true);
  expect(outcome).toMatchObject({
    ok: false,
    refusal: { code: 'runs_live', runs: [{ runId: run, state: 'live' }] },
  });
  expect((await createWorkflowStore().listHolds()).holds).toEqual([]);
});
