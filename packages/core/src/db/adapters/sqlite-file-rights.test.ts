import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { SqliteAdapter } from './sqlite';

const roots = trackTempRoots();
const rights = (path: string) => statSync(path).mode & 0o777;

function databasePath(): string {
  return join(roots(mkdtempSync(join(tmpdir(), 'archon-db-rights-'))), 'archon.db');
}

test.skipIf(process.platform === 'win32')(
  'only its owner can read the database, a new one and one an older Archon left open',
  async () => {
    const path = databasePath();
    const link = `${path}.link`;
    symlinkSync(path, link);
    const umask = process.umask(0o222);
    try {
      const first = new SqliteAdapter(path);
      const files = [path, `${path}-wal`, `${path}-shm`];
      expect(files.map(rights)).toEqual([0o600, 0o600, 0o600]);

      for (const file of files) chmodSync(file, 0o644);
      const second = new SqliteAdapter(link);
      expect(files.map(rights)).toEqual([0o600, 0o600, 0o600]);
      await second.close();
      await first.close();
    } finally {
      process.umask(umask);
    }
  }
);
