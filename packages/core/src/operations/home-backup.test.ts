import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { classifyHomeEntry } from '@archon/paths/home-backup';
import { trackTempRoots } from '@archon/paths/test-utils';
import { getSqliteDbPath } from '../db/connection';
import { getTriggersPath } from '../workflows/trigger-files';
import {
  homeBackupOperationEntries,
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

const saved = {
  home: process.env.ARCHON_HOME,
  appKey: process.env.GITHUB_APP_PRIVATE_KEY_PATH,
};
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
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['GITHUB_APP_PRIVATE_KEY_PATH', saved.appKey],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('backup', () => {
  test('copies a store that is being written to, with the operator files and owner-only secrets', async () => {
    const db = openStore();
    const to = await scratch('dest');
    // A writer that keeps committing while the backup runs, and one transaction held open
    // across it: the copy takes what was committed, and the install never stops.
    const writer = setInterval(() => db.run("INSERT INTO runs VALUES ('during')"), 1);
    db.run('BEGIN IMMEDIATE');
    db.run("INSERT INTO runs VALUES ('uncommitted')");
    let result: BackupHomeResult;
    try {
      result = await backedUp(to);
    } finally {
      clearInterval(writer);
      db.run('COMMIT');
      db.close();
    }

    expect(result.database.quickCheck).toBe('ok');
    const copy = new Database(join(result.path, 'archon.db'), { readonly: true });
    try {
      expect(copy.query('PRAGMA quick_check').values()).toEqual([['ok']]);
      const ids = copy.query('SELECT id FROM runs').values().flat();
      expect(ids).toContain('committed');
      expect(ids).not.toContain('uncommitted');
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
      expect(existsSync(join(files, stored))).toBe(true);
    expect(existsSync(join(files, 'logs'))).toBe(false);
    expect(existsSync(join(files, 'stray-dir'))).toBe(false);
    if (posix) {
      expect(statSync(result.path).mode & 0o777).toBe(0o700);
      expect(statSync(join(files, '.env')).mode & 0o777).toBe(0o600);
      expect(statSync(join(files, 'credential-key')).mode & 0o777).toBe(0o600);
      expect(statSync(join(result.path, 'manifest.json')).mode & 0o777).toBe(0o600);
      expect(statSync(join(result.path, 'archon.db')).mode & 0o777).toBe(0o600);
    }

    expect(result.unclassified).toEqual(['stray-dir']);
    expect(result.files.filter(file => file.secret).map(file => file.name)).toEqual([
      '.env',
      'credential-key',
    ]);
    const manifestText = await readFile(join(result.path, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestText) as {
      engine: { version: string };
      skipped: { name: string }[];
    };
    expect(manifest.engine.version).toBe('9.9.9');
    expect(manifest.skipped.map(entry => entry.name)).toEqual(
      expect.arrayContaining(['archon.db-wal', 'logs'])
    );
    for (const text of [manifestText, JSON.stringify(result)]) {
      expect(text).not.toContain(ENV_SECRET);
      expect(text).not.toContain(KEY_SECRET);
    }
  });

  test('copies the App key file the env names from outside the home, owner-only', async () => {
    openStore().close();
    const keys = await scratch('keys');
    await writeFile(join(keys, 'app.pem'), 'pem', { mode: 0o644 });
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = join(keys, 'app.pem');
    const result = await backedUp(await scratch('dest'));
    const stored = join(result.path, 'files', 'external', 'GITHUB_APP_PRIVATE_KEY_PATH', 'app.pem');
    expect(await readFile(stored, 'utf8')).toBe('pem');
    if (posix) expect(statSync(stored).mode & 0o777).toBe(0o600);
    expect(result.files).toContainEqual({
      name: 'GITHUB_APP_PRIVATE_KEY_PATH',
      secret: true,
      bytes: 3,
    });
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

  test('a copy that fails is a refusal and leaves nothing that could pass for a backup', async () => {
    const db = new Database(join(home, 'archon.db'));
    db.run('CREATE TABLE runs (id INTEGER PRIMARY KEY, body TEXT)');
    for (let i = 0; i < 500; i += 1)
      db.run('INSERT INTO runs (body) VALUES (?)', ['x'.repeat(100)]);
    db.close();
    const bytes = await readFile(join(home, 'archon.db'));
    bytes.fill(0xab, 4096 * 3, 4096 * 3 + 200);
    await writeFile(join(home, 'archon.db'), bytes);
    const to = await scratch('dest');
    expect(await run({ to })).toMatchObject({ ok: false, refusal: { code: 'copy_failed' } });
    expect(await readdir(to)).toEqual([]);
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
  test('reports each complete backup and each directory that is not one, with no secret values', async () => {
    openStore().close();
    const to = await scratch('dest');
    const first = await backedUp(to);
    const second = await backedUp(to);
    await mkdir(join(to, '.archon-backup-2026-12-11T00-00-09-000Z.partial'));
    await mkdir(join(to, 'archon-backup-broken'));
    await writeFile(join(to, 'archon-backup-broken', 'manifest.json'), '{"schemaVersion": 2}');
    await mkdir(join(to, 'unrelated'));

    const outcome = await list(to);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    const { backups, unusable }: ListBackupsResult = outcome.result;
    expect(backups.map(entry => entry.path)).toEqual([first.path, second.path]);
    expect(backups[0]).toMatchObject({
      takenAt: first.takenAt,
      engineVersion: '9.9.9',
      database: { quickCheck: 'ok' },
      unclassified: ['stray-dir'],
    });
    expect(backups[0]?.files.map(file => file.name)).toEqual(first.files.map(file => file.name));
    expect(unusable.map(entry => entry.name)).toEqual([
      '.archon-backup-2026-12-11T00-00-09-000Z.partial',
      'archon-backup-broken',
    ]);
    const text = JSON.stringify(outcome.result);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).not.toContain(KEY_SECRET);
  });

  test('refuses a directory that does not exist', async () => {
    expect(await list(join(await scratch('dest'), 'missing'))).toMatchObject({
      ok: false,
      refusal: { code: 'destination_missing' },
    });
  });
});

test('the home entries core names are classified: the database, and the trigger files copied', () => {
  expect(classifyHomeEntry(basename(getSqliteDbPath())).backup).toBe('database');
  expect(classifyHomeEntry(basename(getTriggersPath())).backup).toBe('copy');
});
