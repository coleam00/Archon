import { Database } from 'bun:sqlite';
import { join } from 'node:path';

/**
 * The one way a CLI integration test opens `archon.db`; `scripts/check-cli-spec-sqlite.ts`
 * refuses any other `bun:sqlite` opener in those tests.
 *
 * A raw handle has busy timeout 0, so a read that lands while another process holds the write
 * lock throws SQLITE_BUSY at once. That process is often a run's detached executor, which keeps
 * writing after `workflow run` has returned, so "read only after spawnSync returns" is not safe.
 * Each handle here waits out the lock instead. The wait applies only under contention, so it
 * never slows a passing test; 15 s covers a loaded CI runner.
 *
 * Handles do not set WAL or foreign keys (unlike the product's `configureConnection`): a seed
 * that needs `foreign_keys = OFF`, or a fixture whose journal mode matters, sets its own.
 */
const BUSY_TIMEOUT_MS = 15_000;

export function archonDbPath(home: string): string {
  return join(home, 'archon.db');
}

function withArchonDb<T>(home: string, readonly: boolean, use: (db: Database) => T): T {
  const db = new Database(archonDbPath(home), readonly ? { readonly: true } : undefined);
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return use(db);
  } finally {
    db.close();
  }
}

/** Read `archon.db` under `home` while a run's executor may be writing. Closed when `read` returns. */
export function readArchonDb<T>(home: string, read: (db: Database) => T): T {
  return withArchonDb(home, true, read);
}

/** Seed or corrupt `archon.db` under `home` on purpose. Closed when `write` returns. */
export function writeArchonDb<T>(home: string, write: (db: Database) => T): T {
  return withArchonDb(home, false, write);
}
