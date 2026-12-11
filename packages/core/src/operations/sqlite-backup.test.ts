import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { backupSqlite } from './sqlite-backup';

const track = trackTempRoots();
const tempDir = (): string => track(mkdtempSync(join(tmpdir(), 'archon-sqlite-backup-')));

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

  it('fails on a malformed database rather than returning a copy', async () => {
    const dir = tempDir();
    const path = join(dir, 'archon.db');
    const db = new Database(path);
    db.run('CREATE TABLE runs (id INTEGER PRIMARY KEY, body TEXT)');
    for (let i = 0; i < 500; i += 1)
      db.run('INSERT INTO runs (body) VALUES (?)', ['x'.repeat(100)]);
    db.close();
    const bytes = readFileSync(path);
    bytes.fill(0xab, 4096 * 3, 4096 * 3 + 200);
    writeFileSync(path, bytes);
    await expect(backupSqlite(path, join(dir, 'backup.db'))).rejects.toThrow(/malformed/);
  });
});
