import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { timedRead } from './slow-read';

/** bun:sqlite's get() returns null (not undefined) when the query has no row. */
type Maybe<T> = T | null;

/*
 * bun:sqlite does not finalize statements automatically when the connection
 * closes: one unfinalized statement keeps the database file pinned until GC
 * (delete-after-close fails with EBUSY on Windows). So every prepare() against
 * the adapter's connection must funnel through a wrapper that finalizes the
 * statement within the operation's scope: these three, or the adapter's
 * prepareRun (#2875).
 *
 * Only the reads are timed (`prepareAllRead`, `prepareGet`), because a slow write is not a
 * stalled console: `db.sqlite_slow_read` names a read whose plan or predicate has to be
 * looked at, and `prepareAll` also serves `INSERT … RETURNING`.
 */

/** Runs a statement that may write. Untimed: a slow insert is not a read (see above). */
export function prepareAll<T>(db: Database, sql: string, params: SQLQueryBindings[] = []): T[] {
  return readAll<T>(db, sql, params);
}

/** Runs a read and reports it when it took long enough to matter. */
export function prepareAllRead<T>(db: Database, sql: string, params: SQLQueryBindings[] = []): T[] {
  return timedRead(sql, () => readAll<T>(db, sql, params));
}

/** Runs a single-row read and reports it when it took long enough to matter. */
export function prepareGet<T>(
  db: Database,
  sql: string,
  params: SQLQueryBindings[] = []
): Maybe<T> {
  return timedRead(sql, () => {
    const stmt = db.prepare(sql);
    try {
      return stmt.get(...params) as Maybe<T>;
    } finally {
      stmt.finalize();
    }
  });
}

function readAll<T>(db: Database, sql: string, params: SQLQueryBindings[]): T[] {
  const stmt = db.prepare(sql);
  try {
    return stmt.all(...params) as T[];
  } finally {
    stmt.finalize();
  }
}
