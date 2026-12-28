// @archon-test-isolated
/**
 * Restore puts a backup's database and operator files back into a scratch home, keeps what it
 * replaces, and refuses, with nothing in the home changed, while anything may use the store.
 * It opens and closes the process's one database connection, so it runs isolated.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import {
  chmod,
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
import { getLogLevel, projectKeyForCodebase, setLogLevel, setLogSink } from '@archon/paths';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { writeServerRecord } from '@archon/paths/server-discovery';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createCodebase } from '../db/codebases';
import { closeDatabase, getSqliteDbPath, resetDatabase } from '../db/connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import {
  CO_WRITER_GRACE_MS,
  recordWakePass,
  wakerPassPath,
  writeWakeLastPass,
} from '../workflows/wake-last-pass';
import type { BackupHomeResult } from './home-backup';
import type { HomeBackupDeps } from './home-backup-install';
import type { RestoreHomeResult } from './home-restore';
import { invokeOperation, type PermissionDeps } from './operation';
import { operatorOperations } from './operator-operations';

const { backupCreate: backup, backupRestore: restore } = operatorOperations;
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
let root: string;
let home: string;
let backups: string;
let codebaseId: string;
let tick = 0;

// The operator, who every call here acts as, is let through with no role read.
function deps(storeKind: 'sqlite' | 'postgresql' = 'sqlite'): HomeBackupDeps & PermissionDeps {
  return {
    userOf: async () => null,
    install: {
      engineVersion: '9.9.9',
      storeKind: async () => storeKind,
      now: () => new Date(Date.UTC(2026, 11, 11) + 1000 * tick++),
      freeBytes: async () => Number.MAX_SAFE_INTEGER,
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

/** The key of the test's one project, folder project `restore` at the home. */
const projectKey = () =>
  projectKeyForCodebase({ name: 'restore', default_cwd: home, storage_key: null }, home);

/** A run in the store, ended unless `live`, on item `item` of project `restore` when given. */
async function addRun(live = false, item?: string): Promise<string> {
  const store = createWorkflowStore();
  const run = await store.createWorkflowRun({
    workflow_name: 'restore-test',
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
 * Run `act` and return it with every line it logged, at every level, and everything it wrote to
 * stdout, stderr or the console: what must never carry a secret.
 */
async function capturingOutput<T>(act: () => Promise<T>): Promise<{ value: T; output: string[] }> {
  const output: string[] = [];
  const level = getLogLevel();
  setLogLevel('trace');
  setLogSink(line => output.push(line));
  const keep = (chunk: unknown) => {
    output.push(String(chunk));
    return true;
  };
  const spies = [
    spyOn(process.stdout, 'write').mockImplementation(keep),
    spyOn(process.stderr, 'write').mockImplementation(keep),
    ...(['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(' '));
      })
    ),
  ];
  try {
    return { value: await act(), output };
  } finally {
    for (const spy of spies) spy.mockRestore();
    setLogSink(undefined);
    setLogLevel(level);
  }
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
  root = await realpath(track(await mkdtemp(join(tmpdir(), 'archon-home-restore-'))));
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
  await mkdir(join(home, 'events', 'sources'), { recursive: true });
  await writeFile(join(home, 'events', 'sources', 'github.json'), '{"version":1}\n');
  // The home's store, created and migrated as any command creates it, with one project.
  codebaseId = (await createCodebase({ name: 'restore', default_cwd: home })).id;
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
    const ended = await addRun(false, 'widgets');
    const { path } = await backedUp();
    await rm(home, { recursive: true });

    const { value: result, output } = await capturingOutput(() => restored(path));
    expect(await readFile(join(home, 'config.yaml'), 'utf8')).toBe('defaultAssistant: claude\n');
    expect(await readFile(join(home, 'bindings', 'acme', 'widgets.json'), 'utf8')).toBe('{}\n');
    expect(await readFile(join(home, 'events', 'sources', 'github.json'), 'utf8')).toBe(
      '{"version":1}\n'
    );
    expect(await readFile(join(home, 'credential-key'), 'utf8')).toBe(KEY_SECRET);
    expect(await readFile(join(home, '.env'), 'utf8')).toBe(`ANTHROPIC_API_KEY=${ENV_SECRET}\n`);
    if (posix)
      for (const secret of ['.env', 'credential-key', 'archon.db'])
        expect((await lstat(join(home, secret))).mode & 0o777).toBe(0o600);
    expect(await runIds()).toEqual([ended]);
    const item = await createWorkflowStore().getItemRuns(projectKey(), 'widgets');
    expect(item?.runs.map(run => ('id' in run ? run.id : undefined))).toEqual([ended]);
    // Nothing was there to replace, so nothing is kept.
    expect(result.replaced).toBeNull();
    expect(existsSync(join(home, 'restores'))).toBe(false);
    expect(result.restoredStore).toEqual({ hold: null, runs: { live: [], paused: 0 } });
    expect(output.length).toBeGreaterThan(0);
    for (const reported of [JSON.stringify(result), ...output]) {
      expect(reported).not.toContain(ENV_SECRET);
      expect(reported).not.toContain(KEY_SECRET);
    }
  });

  test.skipIf(!posix)(
    'gives each file and directory back the mode it had in the home',
    async () => {
      await chmod(join(home, 'bindings'), 0o700);
      await chmod(join(home, 'bindings', 'acme', 'widgets.json'), 0o640);
      await chmod(join(home, 'config.yaml'), 0o604);
      const { path } = await backedUp();
      await rm(home, { recursive: true });

      await restored(path);
      const mode = async (relativePath: string) =>
        (await lstat(join(home, relativePath))).mode & 0o777;
      expect(await mode('bindings')).toBe(0o700);
      expect(await mode(join('bindings', 'acme', 'widgets.json'))).toBe(0o640);
      expect(await mode('config.yaml')).toBe(0o604);
    }
  );

  test.skipIf(!posix)(
    'puts an App key file from outside the home back owner-only, whatever mode the backup holds it at',
    async () => {
      const keyPath = join(root, 'keys', 'app.pem');
      await mkdir(join(root, 'keys'));
      await writeFile(keyPath, KEY_SECRET, { mode: 0o600 });
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = keyPath;
      const { path } = await backedUp();
      const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
      const held = manifest.files.find(
        (file: { name: string }) => file.name === 'GITHUB_APP_PRIVATE_KEY_PATH'
      );
      await chmod(join(path, 'files', held.stored), 0o644);
      await rm(keyPath);

      const { value: result, output } = await capturingOutput(() => restored(path));
      expect(result.external).toEqual([
        { name: 'GITHUB_APP_PRIVATE_KEY_PATH', path: keyPath, restored: true },
      ]);
      expect(await readFile(keyPath, 'utf8')).toBe(KEY_SECRET);
      expect((await lstat(keyPath)).mode & 0o777).toBe(0o600);
      for (const reported of [JSON.stringify(result), ...output])
        expect(reported).not.toContain(KEY_SECRET);
    }
  );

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

  test('while a run is live and its process has the store open, naming the run, not the connection', async () => {
    const { path } = await backedUp();
    const live = await addRun(true);
    const runner = new Database(getSqliteDbPath());
    try {
      runner.query('SELECT 1').get();
      expect(await refusedUnchanged(path)).toMatchObject({
        code: 'runs_live',
        runs: [{ runId: live, state: 'live' }],
      });
    } finally {
      runner.close();
    }
  });

  test('while a writer that died left the run it started live in the WAL, leaving the database file as it was', async () => {
    const { path } = await backedUp();
    const run = await addRun();
    // A writer commits the run as running into the WAL and dies before any checkpoint: its
    // files are kept as they were then, since closing it would checkpoint them.
    const store = getSqliteDbPath();
    const writer = new Database(store);
    writer.run('PRAGMA wal_autocheckpoint = 0');
    writer.run("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = ?", [run]);
    const files = ['', '-wal', '-shm'].map(suffix => `${store}${suffix}`);
    const died = await Promise.all(files.map(file => readFile(file)));
    writer.close();
    await Promise.all(files.map((file, index) => writeFile(file, died[index] as Buffer)));

    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'runs_live',
      runs: [{ runId: run, state: 'live' }],
    });
  });

  test('while a hand start waits on a project hold in its own process, naming it', async () => {
    const { path } = await backedUp();
    const waiting = await addRun(true, 'widgets');
    await createWorkflowStore().setHold({
      target: { scope: 'project', projectKey: projectKey() },
      setBy: 'someone',
      reason: null,
    });
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'runs_live',
      runs: [{ runId: waiting, state: 'waiting' }],
    });
  });

  test('while a connection no record names has the store open', async () => {
    const { path } = await backedUp();
    const other = new Database(getSqliteDbPath());
    try {
      other.query('SELECT 1').get();
      expect(await refusedUnchanged(path)).toMatchObject({ code: 'store_in_use' });
    } finally {
      other.close();
    }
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
    const refusal = await refusedUnchanged(path);
    expect(refusal).toMatchObject({ code: 'server_running', pid: process.pid, port: 3090 });
    // Stopping serve leaves its waker record, so the message says to wait out its grace.
    expect(refusal.message).toContain(`wait ${String(CO_WRITER_GRACE_MS / 1000)} seconds`);
  });

  test('while a waker may run', async () => {
    const { path } = await backedUp();
    await recordWakePass('once', true, []);
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'waker_may_run', record: 'once' });
    await rm(wakerPassPath('once'));
    // A watch or server waker on this host names when restore can run again once it is
    // stopped. Its pass is after the test clock, so it is within the grace.
    const watchPath = wakerPassPath('watch');
    const at = '2026-12-11T00:01:00.000Z';
    const pass = { at, pid: process.pid, ok: true, parts: {} };
    await writeWakeLastPass(watchPath, { ...pass, host: currentProcessOwner.host });
    const watch = await refusedUnchanged(path);
    expect(watch).toMatchObject({ code: 'waker_may_run', record: 'watch', path: watchPath });
    expect(watch.message).toContain(
      `run restore again from ${new Date(Date.parse(at) + CO_WRITER_GRACE_MS).toISOString()} on.`
    );
  });

  test('while a watch record from another host or an older Archon may run, saying it will not expire', async () => {
    const { path } = await backedUp();
    const watchPath = wakerPassPath('watch');
    const pass = { at: '2026-12-01T00:00:00.000Z', pid: process.pid, ok: true, parts: {} };
    for (const record of [{ ...pass, host: 'another-host' }, pass]) {
      await writeWakeLastPass(watchPath, record);
      const refusal = await refusedUnchanged(path);
      expect(refusal).toMatchObject({ code: 'waker_may_run', record: 'watch', path: watchPath });
      expect(refusal.message).toContain('the record will not expire');
      expect(refusal.message).toContain(`delete ${watchPath} and run restore again`);
      expect(refusal.message).not.toContain('run restore again from');
      // Restore deletes no waker record.
      expect(existsSync(watchPath)).toBe(true);
    }
  });

  test('when there is no backup at the path, naming where to find one', async () => {
    const refusal = await refusedUnchanged(join(backups, 'archon-backup-missing'));
    expect(refusal).toMatchObject({ code: 'backup_missing' });
    expect(refusal.message).toContain('archon home backups');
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

  test('while someone else sets the install hold during staging, and leaves their hold set', async () => {
    const { path } = await backedUp();
    // Restore opens the store for writes only once the backup is staged: the hold is set then,
    // by another connection, after the first checks read none.
    const level = getLogLevel();
    setLogLevel('info');
    let set = false;
    setLogSink(() => {
      if (set || !existsSync(join(home, 'restores'))) return;
      set = true;
      const other = new Database(getSqliteDbPath());
      other.run(
        "INSERT INTO remote_agent_install_hold (id, set_by, reason, set_id) VALUES ('install', 'someone', NULL, 'theirs') ON CONFLICT (id) DO NOTHING"
      );
      other.close();
    });
    let outcome: Awaited<ReturnType<typeof runRestore>>;
    try {
      outcome = await runRestore(path);
    } finally {
      setLogSink(undefined);
      setLogLevel(level);
    }
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: 'install_held', setBy: 'someone' },
    });
    expect(existsSync(join(home, 'restores'))).toBe(false);
    const { holds } = await createWorkflowStore().listHolds();
    expect(holds.map(hold => hold.setBy)).toEqual(['someone']);
  });

  test('when the current store does not open', async () => {
    const { path } = await backedUp();
    await writeFile(join(home, 'archon.db'), 'not a database');
    expect(await refusedUnchanged(path)).toMatchObject({ code: 'store_unreadable' });
  });

  test("when the backup's database copies but does not check", async () => {
    const { path } = await backedUp();
    // A STRICT INT column holding text: the file opens and copies, and quick_check names it.
    const damaged = join(path, 'archon.db');
    await rm(damaged);
    const db = new Database(damaged);
    db.run('CREATE TABLE t (x TEXT) STRICT');
    db.run("INSERT INTO t VALUES ('abc')");
    db.close();
    const bytes = await readFile(damaged);
    Buffer.from('(x INT) ').copy(bytes, bytes.indexOf('(x TEXT)'));
    await writeFile(damaged, bytes);
    // The manifest records this file, so only the check can refuse it.
    const manifestPath = join(path, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.database.bytes = bytes.length;
    await writeFile(manifestPath, JSON.stringify(manifest));
    const refusal = await refusedUnchanged(path);
    expect(refusal).toMatchObject({
      code: 'copy_failed',
      verdict: expect.stringContaining('non-INT value in t.x'),
    });
    expect(refusal.message).toContain(`The backup's database at ${damaged}`);
    expect(refusal.message).toContain('Nothing in the home changed');
    expect(refusal.message).toContain('archon home backups');
  });

  test('when the backup is incomplete or its manifest does not read', async () => {
    const { path } = await backedUp();
    await rm(join(path, 'files', 'credential-key'));
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'backup_incomplete',
      missing: ['credential-key'],
    });
    // A file cut short is not what the manifest records either.
    await writeFile(join(path, 'files', 'config.yaml'), '');
    expect(await refusedUnchanged(path)).toMatchObject({
      code: 'backup_incomplete',
      missing: ['config.yaml', 'credential-key'],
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

test('refuses a run that went live once the install hold was set, checked again under the hold', async () => {
  const run = await addRun();
  const { path } = await backedUp();
  // The run goes live, from another connection, the first time restore reads the clock while
  // its install hold is in the store: only a check made after the hold can see it.
  let wentLive = false;
  const { install, userOf } = deps();
  const liveUnderTheHold: HomeBackupDeps & PermissionDeps = {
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
  };
  const outcome = await invokeOperation(
    restore,
    liveUnderTheHold,
    { backup: path },
    { kind: 'operator' },
    'test'
  );
  expect(wentLive).toBe(true);
  expect(outcome).toMatchObject({
    ok: false,
    refusal: { code: 'runs_live', runs: [{ runId: run, state: 'live' }] },
  });
  expect(existsSync(join(home, 'restores'))).toBe(false);
  // The hold restore set to claim the install is withdrawn again.
  expect((await createWorkflowStore().listHolds()).holds).toEqual([]);
});
