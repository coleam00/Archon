import { afterEach, beforeEach } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, resetDatabase } from '../db/connection';

/**
 * Run every test of the calling file on the real `db/connection` module, over a fresh SQLite
 * database in its own scratch Archon home. Reach it through `getDatabase()`.
 *
 * The environment and the open database belong to the whole process, so the calling file
 * needs `// @archon-test-isolated`.
 */
export function useScratchHomeDatabase(): void {
  const inherited = {
    ARCHON_HOME: process.env.ARCHON_HOME,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'archon-scratch-home-'));
    process.env.ARCHON_HOME = home;
    delete process.env.DATABASE_URL;
    resetDatabase();
  });

  afterEach(async () => {
    await closeDatabase();
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeTempTree(home);
  });
}
