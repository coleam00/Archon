/**
 * A read-only SQLite open creates, migrates and writes nothing, does not wait on a writer,
 * and refuses a database that is not at this build's schema.
 */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { DatabaseSchemaNotCurrentError } from './read-only';
import { SqliteAdapter } from './sqlite';

const roots = trackTempRoots();

/**
 * Each file's name, size and change time. The `-shm` file is SQLite's shared-memory index
 * of the write-ahead log, where every reader of a WAL database marks what it reads; it
 * holds no data, so only its presence and size are compared.
 */
function files(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map(name => {
      if (name.endsWith('-shm')) return `${name} ${String(lstatSync(join(dir, name)).size)}`;
      const info = lstatSync(join(dir, name));
      return `${name} ${String(info.size)} ${String(info.mtimeMs)}`;
    });
}

async function currentDatabase(): Promise<{ dir: string; path: string }> {
  const dir = roots(await mkdtemp(join(tmpdir(), 'sqlite-read-only-')));
  const path = join(dir, 'archon.db');
  await new SqliteAdapter(path).close();
  return { dir, path };
}

test('reads without changing any file, and SQLite refuses a write', async () => {
  const { dir, path } = await currentDatabase();
  const before = files(dir);
  const reader = new SqliteAdapter(path, { readOnly: true });
  try {
    expect(
      (await reader.query<{ n: number }>('SELECT COUNT(*) AS n FROM remote_agent_workflow_events'))
        .rows[0]?.n
    ).toBe(0);
    await expect(
      reader.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('c', 'c', '/c')"
      )
    ).rejects.toThrow(/readonly/);
  } finally {
    await reader.close();
  }
  expect(files(dir)).toEqual(before);
});

test('reads while another connection holds a write transaction', async () => {
  const { path } = await currentDatabase();
  const writer = new Database(path);
  writer.run('BEGIN IMMEDIATE');
  writer.run("INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('c', 'c', '/c')");
  const reader = new SqliteAdapter(path, { readOnly: true });
  try {
    const started = performance.now();
    const rows = await reader.query('SELECT id FROM remote_agent_codebases');
    // The busy timeout is 5 s; a reader that waited on the writer would take that long.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(rows.rows).toEqual([]);
  } finally {
    await reader.close();
    writer.run('ROLLBACK');
    writer.close();
  }
});

test('refuses a database not at this build schema, and leaves it as it was', async () => {
  const dir = roots(await mkdtemp(join(tmpdir(), 'sqlite-read-only-')));
  const path = join(dir, 'archon.db');
  const older = new Database(path);
  older.run('CREATE TABLE remote_agent_codebases (id TEXT PRIMARY KEY)');
  older.close();
  const before = files(dir);
  expect(() => new SqliteAdapter(path, { readOnly: true })).toThrow(DatabaseSchemaNotCurrentError);
  expect(files(dir)).toEqual(before);
});

test('reads a checkpointed database with no write-ahead log or index beside it, creating neither', async () => {
  const { dir, path } = await currentDatabase();
  const checkpoint = new Database(path);
  checkpoint.run('PRAGMA wal_checkpoint(TRUNCATE)');
  checkpoint.close();
  for (const sidecar of [`${path}-wal`, `${path}-shm`]) rmSync(sidecar, { force: true });
  const before = files(dir);
  const reader = new SqliteAdapter(path, { readOnly: true });
  try {
    expect((await reader.query('SELECT id FROM remote_agent_codebases')).rows).toEqual([]);
  } finally {
    await reader.close();
  }
  expect(files(dir)).toEqual(before);
});

test('sees what a live writer committed to its write-ahead log', async () => {
  const { path } = await currentDatabase();
  const writer = new Database(path);
  writer.run('PRAGMA wal_autocheckpoint = 0');
  writer.run("INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('c', 'c', '/c')");
  const reader = new SqliteAdapter(path, { readOnly: true });
  try {
    expect((await reader.query('SELECT id FROM remote_agent_codebases')).rows).toEqual([
      { id: 'c' },
    ]);
  } finally {
    await reader.close();
    writer.close();
  }
});
