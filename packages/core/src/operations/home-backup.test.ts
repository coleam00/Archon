import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { classifyHomeEntry } from '@archon/paths/home-backup';
import { captureLogLines, trackTempRoots } from '@archon/paths/test-utils';
import { getSqliteDbPath } from '../db/connection';
import { getTriggersPath } from '../workflows/trigger-files';
import { wakeLastPassPath, writeWakeLastPass } from '../workflows/wake-last-pass';
import {
  backupTargetRefusal,
  homeBackupManifestSchema,
  homeBackupOperationEntries,
  pruneScheduledBackups,
  takeBackup,
  type BackupHomeResult,
  type HomeBackupDeps,
  type ListBackupsResult,
} from './home-backup';
import { invokeOperation } from './operation';
import type { RunActor } from './run-authorization';

const { backup, listBackups } = homeBackupOperationEntries;
const track = trackTempRoots();
const scratch = async (prefix: string): Promise<string> =>
  track(await mkdtemp(join(tmpdir(), `archon-home-backup-${prefix}-`)));
const posix = process.platform !== 'win32';
const OPERATOR: RunActor = { kind: 'operator' };

const ENV_SECRET = 'env-secret-value-4417';
const KEY_SECRET = 'credential-secret-value-9021';

const SAVED_ENV = [
  'ARCHON_HOME',
  'ARCHON_WEBHOOK_SOURCES',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
] as const;
const saved = Object.fromEntries(SAVED_ENV.map(key => [key, process.env[key]]));
let home: string;
let tick = 0;

function deps(storeKind: 'sqlite' | 'postgresql' | 'files' = 'sqlite'): HomeBackupDeps {
  return {
    install: {
      engineVersion: '9.9.9',
      storeKind: async () => storeKind,
      getUserRole: async userId => (userId === 'admin' ? 'admin' : 'member'),
      // One second apart, so two backups into one directory never share a name.
      now: () => new Date(Date.UTC(2026, 11, 11) + 1000 * tick++),
    },
  };
}

const run = (
  input: Record<string, unknown>,
  actor: RunActor = OPERATOR,
  kind?: 'postgresql' | 'files'
) => invokeOperation(backup, deps(kind), input, actor, 'test');
const list = (from: string, actor: RunActor = OPERATOR) =>
  invokeOperation(listBackups, deps(), { from }, actor, 'test');

async function backedUp(to: string): Promise<BackupHomeResult> {
  const outcome = await run({ to });
  if (!outcome.ok) throw new Error(`backup refused: ${outcome.refusal.message}`);
  return outcome.result;
}

/**
 * Another connection, on its own thread, committing a row at a time until stopped: the install
 * going on writing while a backup runs.
 */
function startWriter(path: string): {
  started: Promise<void>;
  committed(): number;
  stop(): Promise<void>;
} {
  const source = `import { Database } from 'bun:sqlite';
self.onmessage = ({ data: { path, shared } }) => {
  const state = new Int32Array(shared);
  const db = new Database(path);
  db.run('PRAGMA busy_timeout = 5000');
  while (Atomics.load(state, 1) === 0) {
    db.run("INSERT INTO runs VALUES ('during')");
    Atomics.add(state, 0, 1);
  }
  db.close();
  postMessage('stopped');
};`;
  const worker = new Worker(URL.createObjectURL(new Blob([source])));
  const state = new Int32Array(new SharedArrayBuffer(8));
  const stopped = new Promise<void>(resolve => worker.addEventListener('message', () => resolve()));
  worker.postMessage({ path, shared: state.buffer });
  const committed = (): number => Atomics.load(state, 0);
  return {
    committed,
    started: (async () => {
      while (committed() === 0) await Bun.sleep(1);
    })(),
    stop: async () => {
      Atomics.store(state, 1, 1);
      await stopped;
      worker.terminate();
    },
  };
}

/**
 * Everything the process emits while `run` runs: the bytes written to stdout and to stderr, each
 * stream's chunks joined, string or byte, and the logger's and the console's lines. Resolves to
 * the text a secret must not appear in.
 */
async function emittedDuring<T>(run: () => Promise<T>): Promise<{ value: T; emitted: string[] }> {
  const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const consoleArgs: unknown[] = [];
  const logs = captureLogLines();
  const spies = [
    ...(['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleArgs.push(args);
      })
    ),
    ...(['stdout', 'stderr'] as const).map(name =>
      spyOn(process[name], 'write').mockImplementation((chunk: unknown) => {
        streams[name].push(
          typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
        );
        return true;
      })
    ),
  ];
  try {
    const value = await run();
    return {
      value,
      emitted: [
        Buffer.concat(streams.stdout).toString('utf8'),
        Buffer.concat(streams.stderr).toString('utf8'),
        JSON.stringify(logs.lines),
        JSON.stringify(consoleArgs),
      ],
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
    logs.restore();
  }
}

/** Record that the installed wake watcher loaded `sources`, as its own pass does. */
async function recordWatcherSources(sources: string): Promise<void> {
  await writeWakeLastPass(wakeLastPassPath(), {
    at: new Date(0).toISOString(),
    pid: 1,
    ok: true,
    parts: {},
    sources,
  });
}

/** A SQLite store in WAL mode, as a running install keeps it, with one committed row. */
function openStore(): Database {
  const db = new Database(join(home, 'archon.db'));
  db.run('PRAGMA journal_mode = WAL');
  db.run('CREATE TABLE IF NOT EXISTS runs (id TEXT)');
  db.run("INSERT INTO runs VALUES ('committed')");
  return db;
}

beforeEach(async () => {
  tick = 0;
  home = await scratch('home');
  process.env.ARCHON_HOME = home;
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  await writeFile(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  await writeFile(join(home, '.env'), `ANTHROPIC_API_KEY=${ENV_SECRET}\n`, { mode: 0o644 });
  await writeFile(join(home, 'credential-key'), KEY_SECRET, { mode: 0o600 });
  await mkdir(join(home, 'bindings', 'acme'), { recursive: true });
  await writeFile(join(home, 'bindings', 'acme', 'widgets.json'), '{}\n');
  await mkdir(join(home, 'triggers'));
  await writeFile(join(home, 'triggers', 'nightly.json'), '{}\n');
  await mkdir(join(home, 'stray-dir'));
  await mkdir(join(home, 'logs'));
});

afterEach(() => {
  for (const key of SAVED_ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('backup', () => {
  test('copies a store another connection writes to throughout, with the files byte for byte', async () => {
    openStore().close();
    const to = await scratch('dest');
    const writer = startWriter(join(home, 'archon.db'));
    let result: BackupHomeResult;
    let during: { before: number; after: number };
    try {
      await writer.started;
      const before = writer.committed();
      result = await backedUp(to);
      during = { before, after: writer.committed() };
    } finally {
      await writer.stop();
    }

    // The writer committed while the backup ran, and the copy is one consistent point of it.
    expect(during.after).toBeGreaterThan(during.before);
    expect(result.database.quickCheck).toBe('ok');
    const copy = new Database(join(result.path, 'archon.db'), { readonly: true });
    try {
      expect(copy.query('PRAGMA quick_check').values()).toEqual([['ok']]);
      const [[copied]] = copy.query("SELECT count(*) FROM runs WHERE id = 'during'").values();
      expect(Number(copied)).toBeGreaterThanOrEqual(during.before);
      expect(Number(copied)).toBeLessThanOrEqual(during.after);
    } finally {
      copy.close();
    }

    const files = join(result.path, 'files');
    for (const stored of [
      'config.yaml',
      '.env',
      'credential-key',
      join('bindings', 'acme', 'widgets.json'),
      join('triggers', 'nightly.json'),
    ])
      expect(await readFile(join(files, stored), 'utf8')).toBe(
        await readFile(join(home, stored), 'utf8')
      );
    expect(existsSync(join(files, 'logs'))).toBe(false);
    expect(existsSync(join(files, 'stray-dir'))).toBe(false);
    if (posix) {
      expect(statSync(result.path).mode & 0o777).toBe(0o700);
      expect(statSync(join(result.path, 'manifest.json')).mode & 0o777).toBe(0o600);
      expect(statSync(join(result.path, 'archon.db')).mode & 0o777).toBe(0o600);
    }

    expect(result.unclassified).toEqual(['stray-dir']);
    const manifest = JSON.parse(await readFile(join(result.path, 'manifest.json'), 'utf8')) as {
      engine: { version: string };
      skipped: { name: string }[];
    };
    expect(manifest.engine.version).toBe('9.9.9');
    expect(manifest.skipped.map(entry => entry.name)).toEqual(
      expect.arrayContaining(['archon.db-wal', 'logs'])
    );
  });

  test('holds every secret file owner-only, and never prints one or writes it into the manifest', async () => {
    openStore().close();
    const outside = await scratch('outside');
    const sourcesInHome = join(home, 'event-sources.json');
    const appKey = join(outside, 'app.pem');
    const watcherSources = join(outside, 'watched-sources.json');
    // Each secret file, with a value of its own, readable by others at its source.
    const secrets: Record<string, { source: string; value: string }> = {
      '.env': { source: join(home, '.env'), value: ENV_SECRET },
      'credential-key': { source: join(home, 'credential-key'), value: KEY_SECRET },
      'web-push-vapid.json': { source: join(home, 'web-push-vapid.json'), value: 'vapid-4471' },
      GITHUB_APP_PRIVATE_KEY_PATH: { source: appKey, value: 'app-key-5512' },
      ARCHON_WEBHOOK_SOURCES: { source: sourcesInHome, value: 'webhook-secret-6604' },
      'wake-watcher-sources': { source: watcherSources, value: 'watched-secret-7319' },
    };
    for (const { source, value } of Object.values(secrets)) {
      await writeFile(source, value);
      if (posix) await chmod(source, 0o644);
    }
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = appKey;
    process.env.ARCHON_WEBHOOK_SOURCES = sourcesInHome;
    await recordWatcherSources(watcherSources);

    const to = await scratch('dest');
    const { value: result, emitted } = await emittedDuring(() => backedUp(to));
    const manifestText = await readFile(join(result.path, 'manifest.json'), 'utf8');
    const manifest = homeBackupManifestSchema.parse(JSON.parse(manifestText));
    const secretFiles = manifest.files.filter(file => file.secret);
    expect(secretFiles.map(file => file.name).sort()).toEqual(Object.keys(secrets).sort());
    for (const file of secretFiles) {
      const { value } = secrets[file.name] ?? { value: '' };
      for (const text of [manifestText, JSON.stringify(result), ...emitted])
        expect(text).not.toContain(value);
      const stored = join(result.path, 'files', file.stored);
      expect(await readFile(stored, 'utf8')).toBe(value);
      if (posix) expect(statSync(stored).mode & 0o777).toBe(0o600);
    }
  });

  test('holds what a transaction committed, not what one still open wrote', async () => {
    const db = openStore();
    db.run('BEGIN IMMEDIATE');
    db.run("INSERT INTO runs VALUES ('uncommitted')");
    let result: BackupHomeResult;
    try {
      result = await backedUp(await scratch('dest'));
    } finally {
      db.run('COMMIT');
      db.close();
    }
    const copy = new Database(join(result.path, 'archon.db'), { readonly: true });
    try {
      const ids = copy.query('SELECT id FROM runs').values().flat();
      expect(ids).toContain('committed');
      expect(ids).not.toContain('uncommitted');
    } finally {
      copy.close();
    }
  });

  test('holds the App key a link names as a file of its own, leaving the original as it was', async () => {
    openStore().close();
    const keys = await scratch('keys');
    await writeFile(join(keys, 'app.pem'), 'pem');
    // Set, not asked of writeFile, so the fixture's mode does not depend on the umask.
    if (posix) await chmod(join(keys, 'app.pem'), 0o644);
    await symlink(join(keys, 'app.pem'), join(keys, 'current.pem'));
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(keys, 'current.pem');
    const result = await backedUp(await scratch('dest'));
    const stored = join(
      result.path,
      'files',
      'external',
      'GITHUB_APP_PRIVATE_KEY_PATH',
      'current.pem'
    );
    expect(lstatSync(stored).isSymbolicLink()).toBe(false);
    if (posix) expect(statSync(join(keys, 'app.pem')).mode & 0o777).toBe(0o644);
    await rm(join(keys, 'app.pem'));
    expect(await readFile(stored, 'utf8')).toBe('pem');
  });

  test('holds an inline App key set only in the environment, ignoring a stale key path as the runtime does', async () => {
    openStore().close();
    process.env.GITHUB_APP_PRIVATE_KEY = 'inline-pem';
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(home, 'stale.pem');
    const to = await scratch('dest');
    const { value: result, emitted } = await emittedDuring(() => backedUp(to));
    for (const text of emitted) expect(text).not.toContain('inline-pem');
    const stored = join(result.path, 'files', 'external', 'GITHUB_APP_PRIVATE_KEY');
    expect(await readFile(stored, 'utf8')).toBe('inline-pem');
    if (posix) expect(statSync(stored).mode & 0o777).toBe(0o600);
    expect(result.files).toContainEqual({
      name: 'GITHUB_APP_PRIVATE_KEY',
      secret: true,
      bytes: 10,
    });
    expect(await readFile(join(result.path, 'manifest.json'), 'utf8')).not.toContain('inline-pem');
  });

  test('fails on an App key file that is not there, naming the env key and never its value', async () => {
    openStore().close();
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(home, 'no-such-key-value.pem');
    const to = await scratch('dest');
    const failure = await run({ to }).then(
      () => undefined,
      (error: unknown) => (error as Error).message
    );
    expect(failure).toContain('GITHUB_APP_PRIVATE_KEY_PATH');
    expect(failure).not.toContain('no-such-key-value');
    expect(await readdir(to)).toEqual([]);
  });

  test('refuses a destination inside the home, through a link too, unless it is meant', async () => {
    openStore().close();
    const outside = await scratch('link');
    await symlink(home, join(outside, 'home-link'), 'junction');
    for (const to of [join(home, 'backups'), join(outside, 'home-link', 'backups')])
      expect(await run({ to })).toMatchObject({
        ok: false,
        refusal: { code: 'destination_inside_home' },
      });
    expect(existsSync(join(home, 'backups'))).toBe(false);
    expect(await run({ to: join(home, 'backups'), 'inside-home': true })).toMatchObject({
      ok: true,
    });
  });

  test('refuses a destination inside an entry it copies, even inside the home on purpose', async () => {
    openStore().close();
    const to = join(home, 'bindings', 'backups');
    expect(await run({ to, 'inside-home': true })).toMatchObject({
      ok: false,
      refusal: { code: 'destination_inside_home' },
    });
    expect(existsSync(to)).toBe(false);
  });

  test('leaves out a directory link inside a copied entry, so a destination it names is not copied into itself', async () => {
    openStore().close();
    const shared = await scratch('shared');
    await symlink(shared, join(home, 'bindings', 'shared'), 'junction');
    const result = await backedUp(join(shared, 'backups'));
    expect(existsSync(join(result.path, 'files', 'bindings', 'shared'))).toBe(false);
    expect(existsSync(join(result.path, 'files', 'bindings', 'acme', 'widgets.json'))).toBe(true);
  });

  test('holds an App key below a linked directory as its own file, leaving the original as it was', async () => {
    openStore().close();
    const keys = await scratch('keys');
    await writeFile(join(keys, 'key.pem'), 'pem');
    // Set, not asked of writeFile, so the fixture's mode does not depend on the umask.
    if (posix) await chmod(join(keys, 'key.pem'), 0o644);
    await symlink(keys, join(home, 'bindings', 'keys'), 'junction');
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(home, 'bindings', 'keys', 'key.pem');
    const to = await scratch('dest');
    const result = await backedUp(to);
    if (posix) expect(statSync(join(keys, 'key.pem')).mode & 0o777).toBe(0o644);
    const stored = join(result.path, 'files', 'bindings', 'keys');
    expect(lstatSync(stored).isSymbolicLink()).toBe(false);
    await rm(join(keys, 'key.pem'));
    expect(await readFile(join(stored, 'key.pem'), 'utf8')).toBe('pem');
    const listed = await list(to);
    expect(listed.ok && listed.result.backups[0]?.files.every(file => file.present)).toBe(true);
  });

  test('holds the event-sources file ARCHON_WEBHOOK_SOURCES names, in the home or outside it', async () => {
    openStore().close();
    await writeFile(join(home, 'event-sources.json'), '{"home":true}');
    process.env.ARCHON_WEBHOOK_SOURCES = join(home, 'event-sources.json');
    const to = await scratch('dest');
    const inHome = await backedUp(to);
    expect(await readFile(join(inHome.path, 'files', 'event-sources.json'), 'utf8')).toBe(
      '{"home":true}'
    );
    expect(inHome.unclassified).toEqual(['stray-dir']);

    const host = await scratch('host');
    await writeFile(join(host, 'sources.json'), '{"host":true}');
    process.env.ARCHON_WEBHOOK_SOURCES = join(host, 'sources.json');
    const outside = await backedUp(to);
    const stored = join(
      outside.path,
      'files',
      'external',
      'ARCHON_WEBHOOK_SOURCES',
      'sources.json'
    );
    expect(await readFile(stored, 'utf8')).toBe('{"host":true}');

    // List reports the file like any other item the manifest lists: present, then missing.
    const sourcesFile = async () => {
      const listed = await list(to);
      if (!listed.ok) throw new Error(listed.refusal.message);
      return listed.result.backups.map(
        backup => backup.files.find(file => file.name === 'ARCHON_WEBHOOK_SOURCES')?.present
      );
    };
    expect(await sourcesFile()).toEqual([true, true]);
    await rm(stored);
    expect(await sourcesFile()).toEqual([true, false]);
  });

  test('holds the sources file an installed wake watcher loads, and names by path one it could not copy', async () => {
    openStore().close();
    const host = await scratch('host');
    await writeFile(join(host, 'watched.json'), '{"watched":true}');
    await recordWatcherSources(join(host, 'watched.json'));
    const to = await scratch('dest');
    const held = await backedUp(to);
    expect(
      await readFile(
        join(held.path, 'files', 'external', 'wake-watcher-sources', 'watched.json'),
        'utf8'
      )
    ).toBe('{"watched":true}');
    expect(held.notHeld).toEqual([]);

    await recordWatcherSources(join(host, 'gone.json'));
    const missed = await backedUp(to);
    expect(missed.notHeld).toEqual([
      { name: 'wake-watcher-sources', path: join(host, 'gone.json'), reason: 'ENOENT' },
    ]);
    const listed = await list(to);
    expect(listed.ok && listed.result.backups.map(backup => backup.notHeld.length)).toEqual([0, 1]);
  });

  test('refuses PostgreSQL and the file store with the reason, writing nothing', async () => {
    const to = join(await scratch('dest'), 'backups');
    const postgres = await run({ to }, OPERATOR, 'postgresql');
    expect(postgres).toMatchObject({
      ok: false,
      refusal: { code: 'store_not_copyable', store: 'postgresql' },
    });
    expect(postgres.ok ? '' : postgres.refusal.message).toContain('pg_dump');
    expect(await run({ to }, OPERATOR, 'files')).toMatchObject({
      ok: false,
      refusal: { code: 'store_not_copyable', store: 'files' },
    });
    expect(existsSync(to)).toBe(false);
  });

  test('refuses an install whose SQLite store does not exist yet', async () => {
    expect(await run({ to: await scratch('dest') })).toMatchObject({
      ok: false,
      refusal: { code: 'store_absent' },
    });
  });

  test('a copy that fails or does not check is a refusal and leaves nothing that could pass for a backup', async () => {
    const database = join(home, 'archon.db');
    // A NULL under a NOT NULL column: VACUUM INTO copies it, and quick_check on the copy finds it.
    const db = new Database(database);
    db.run('CREATE TABLE runs (id TEXT /*nullable*/)');
    db.run('INSERT INTO runs VALUES (NULL)');
    db.close();
    const bytes = await readFile(database);
    bytes.write('NOT NULL    ', bytes.indexOf('/*nullable*/'));
    await writeFile(database, bytes);
    const unchecked = await scratch('dest');
    expect(await run({ to: unchecked })).toMatchObject({
      ok: false,
      refusal: { code: 'copy_failed', verdict: 'NULL value in runs.id' },
    });
    expect(await readdir(unchecked)).toEqual([]);

    // A malformed page: VACUUM INTO itself fails.
    const pages = new Database(database);
    pages.run('CREATE TABLE pages (body TEXT)');
    for (let i = 0; i < 500; i += 1) pages.run('INSERT INTO pages VALUES (?)', ['x'.repeat(100)]);
    pages.close();
    const malformed = await readFile(database);
    malformed.fill(0xab, 4096 * 3, 4096 * 3 + 200);
    await writeFile(database, malformed);
    const failed = await scratch('dest');
    expect(await run({ to: failed })).toMatchObject({
      ok: false,
      refusal: { code: 'copy_failed' },
    });
    expect(await readdir(failed)).toEqual([]);
  });

  test('only the operator or an admin may back up or list', async () => {
    openStore().close();
    const to = await scratch('dest');
    for (const actor of [
      { kind: 'unidentified' },
      { kind: 'user', userId: 'member' },
    ] as RunActor[]) {
      expect(await run({ to }, actor)).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await list(to, actor)).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
    }
    expect(await readdir(to)).toEqual([]);
    expect(await run({ to }, { kind: 'user', userId: 'admin' })).toMatchObject({ ok: true });
  });
});

describe('listBackups', () => {
  test('reports each backup from its manifest, each item present or missing, and names a manifest that does not read', async () => {
    openStore().close();
    const to = await scratch('dest');
    const first = await backedUp(to);
    const second = await backedUp(to);
    await mkdir(join(to, '.archon-backup-2026-12-11T00-00-09-000Z.partial'));
    await mkdir(join(to, 'archon-backup-broken'));
    await writeFile(join(to, 'archon-backup-broken', 'manifest.json'), '{"schemaVersion": 2}');
    await mkdir(join(to, 'archon-backup-no-manifest'));
    await mkdir(join(to, 'unrelated'));
    // A copy of the first backup that lost a nested binding and its database.
    const damaged = join(to, 'archon-backup-damaged');
    await cp(first.path, damaged, { recursive: true });
    await rm(join(damaged, 'files', 'bindings', 'acme', 'widgets.json'));
    await rm(join(damaged, 'archon.db'));
    const sourceHome = realpathSync(home);
    // Listed from another install, so what it reports comes from the manifests.
    process.env.ARCHON_HOME = await scratch('other-home');

    const outcome = await list(to);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    const { backups, unreadable }: ListBackupsResult = outcome.result;
    expect(backups.map(entry => entry.path).sort()).toEqual(
      [first.path, second.path, damaged].sort()
    );
    const listedFirst = backups.find(entry => entry.path === first.path);
    expect(listedFirst).toMatchObject({
      install: { home: sourceHome },
      takenAt: first.takenAt,
      engineVersion: '9.9.9',
      database: { quickCheck: 'ok', present: true },
      unclassified: ['stray-dir'],
    });
    expect(listedFirst?.files.every(file => file.present)).toBe(true);
    const listedDamaged = backups.find(entry => entry.path === damaged);
    expect(listedDamaged?.database.present).toBe(false);
    expect(listedDamaged?.files.filter(file => !file.present).map(file => file.name)).toEqual([
      'bindings',
    ]);
    expect(unreadable.map(entry => entry.name)).toEqual([
      '.archon-backup-2026-12-11T00-00-09-000Z.partial',
      'archon-backup-broken',
      'archon-backup-no-manifest',
    ]);
  });

  test('refuses a directory that does not exist', async () => {
    expect(await list(join(await scratch('dest'), 'missing'))).toMatchObject({
      ok: false,
      refusal: { code: 'destination_missing' },
    });
  });
});

const STORE = '11111111-1111-4111-8111-111111111111';
const OTHER_STORE = '22222222-2222-4222-8222-222222222222';
const SCHEDULE = 'home-backup-test';

/** A backup into `to` that `schedule` took of the home whose store id is `storeId`. */
async function scheduledBackup(to: string, schedule: string, storeId: string): Promise<string> {
  await writeFile(join(home, 'store-id'), `${storeId}\n`);
  const outcome = await takeBackup(deps(), { to }, schedule);
  if (!outcome.ok) throw new Error(`backup refused: ${outcome.refusal.message}`);
  return outcome.result.path;
}

describe('scheduled backups', () => {
  test('a backup records the schedule that took it and the home store id, and lists both', async () => {
    openStore().close();
    const to = await scratch('dest');
    const path = await scheduledBackup(to, SCHEDULE, STORE);
    const manifest = homeBackupManifestSchema.parse(
      JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
    );
    expect(manifest).toMatchObject({ schedule: SCHEDULE, install: { storeId: STORE } });
    const byHand = await backedUp(to);
    const outcome = await list(to);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    expect(outcome.result.backups.map(entry => [entry.schedule, entry.install.storeId])).toEqual([
      [SCHEDULE, STORE],
      [undefined, STORE],
    ]);
    expect(byHand.path).not.toBe(path);
  });

  test('a backup taken through the operation cannot be marked as a schedule one', async () => {
    openStore().close();
    const to = await scratch('dest');
    expect(await run({ to, schedule: SCHEDULE })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
    expect(await readdir(to)).toEqual([]);
  });

  test('retention removes only the oldest backups this schedule took of this store', async () => {
    openStore().close();
    const to = await scratch('dest');
    const own: string[] = [];
    for (let index = 0; index < 4; index++) own.push(await scheduledBackup(to, SCHEDULE, STORE));
    const foreign = [
      await scheduledBackup(to, 'home-backup-other', STORE),
      // A home recreated at the same path keeps the schedule id but not the store id.
      await scheduledBackup(to, SCHEDULE, OTHER_STORE),
      (await backedUp(to)).path,
    ];
    await mkdir(join(to, 'archon-backup-unreadable'));
    await writeFile(join(to, 'archon-backup-unreadable', 'manifest.json'), 'not json');
    await mkdir(join(to, '.archon-backup-2026-12-11T09-00-00-000Z.partial'));
    const elsewhere = await scratch('elsewhere');
    await cp(own[0] ?? '', join(elsewhere, 'copy'), { recursive: true });
    await symlink(join(elsewhere, 'copy'), join(to, 'archon-backup-linked'), 'junction');
    const before = (await readdir(to)).sort();

    const pruned = await pruneScheduledBackups({
      from: to,
      schedule: SCHEDULE,
      storeId: STORE,
      keep: 2,
      written: own[3] ?? '',
    });

    expect(pruned).toEqual({
      removed: [basename(own[0] ?? ''), basename(own[1] ?? '')],
      failed: [],
    });
    expect((await readdir(to)).sort()).toEqual(
      before.filter(name => name !== basename(own[0] ?? '') && name !== basename(own[1] ?? ''))
    );
    for (const path of [...foreign, own[2] ?? '', own[3] ?? ''])
      expect(existsSync(path)).toBe(true);
    expect(existsSync(join(elsewhere, 'copy', 'manifest.json'))).toBe(true);
  });

  test('retention keeps the backup it was given even when that is the oldest', async () => {
    openStore().close();
    const to = await scratch('dest');
    const own: string[] = [];
    for (let index = 0; index < 3; index++) own.push(await scheduledBackup(to, SCHEDULE, STORE));
    const pruned = await pruneScheduledBackups({
      from: to,
      schedule: SCHEDULE,
      storeId: STORE,
      keep: 2,
      written: own[0] ?? '',
    });
    expect(pruned.removed).toEqual([basename(own[1] ?? '')]);
    expect(existsSync(own[0] ?? '')).toBe(true);
    expect(existsSync(own[2] ?? '')).toBe(true);
  });

  test('backupTargetRefusal refuses what the operation refuses before it writes', () => {
    const outside = join(tmpdir(), 'archon-backup-target');
    expect(backupTargetRefusal('postgresql', { to: outside })).toMatchObject({
      refusal: { code: 'store_not_copyable', store: 'postgresql' },
    });
    expect(backupTargetRefusal('files', { to: outside })).toMatchObject({
      refusal: { code: 'store_not_copyable', store: 'files' },
    });
    expect(backupTargetRefusal('sqlite', { to: join(home, 'backups') })).toMatchObject({
      refusal: { code: 'destination_inside_home' },
    });
    expect(backupTargetRefusal('sqlite', { to: join(home, 'backups'), 'inside-home': true })).toBe(
      undefined
    );
    expect(backupTargetRefusal('sqlite', { to: outside })).toBe(undefined);
  });
});

test('the home entries core names are classified: the database, and the trigger files copied', () => {
  expect(classifyHomeEntry(basename(getSqliteDbPath())).backup).toBe('database');
  expect(classifyHomeEntry(basename(getTriggersPath())).backup).toBe('copy');
});
