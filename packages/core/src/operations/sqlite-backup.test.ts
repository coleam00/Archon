import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

  it('reports what quick_check finds in a copy that VACUUM INTO wrote', async () => {
    // A NULL under a NOT NULL column: VACUUM INTO copies the row as it is, and only the
    // check on the copy finds it.
    const dir = tempDir();
    const path = join(dir, 'archon.db');
    const db = new Database(path);
    db.run('CREATE TABLE runs (id TEXT /*nullable*/)');
    db.run('INSERT INTO runs VALUES (NULL)');
    db.close();
    const bytes = readFileSync(path);
    bytes.write('NOT NULL    ', bytes.indexOf('/*nullable*/'));
    writeFileSync(path, bytes);
    const dest = join(dir, 'backup.db');
    expect(await backupSqlite(path, dest)).toBe('NULL value in runs.id');
    expect(existsSync(dest)).toBe(true);
  });
});
