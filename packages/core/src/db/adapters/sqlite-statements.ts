import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { timedRead } from './slow-read';

/** bun:sqlite's get() returns null (not undefined) when the query has no row. */
type Maybe<T> = T | null;

/*
 * Every read is timed here, at the one place a read is prepared: `db.sqlite_slow_read` names a
 * read that took long enough to explain a stalled console (see `slow-read.ts`).
 *
 * bun:sqlite does not finalize statements automatically when the connection
 * closes: one unfinalized statement keeps the database file pinned until GC
 * (delete-after-close fails with EBUSY on Windows). So every prepare() against
 * the adapter's connection must funnel through a wrapper that finalizes the
 * statement within the operation's scope: these two, or the adapter's
 * prepareRun (#2875).
 */

export function prepareAll<T>(db: Database, sql: string, params: SQLQueryBindings[] = []): T[] {
  return timedRead(sql, () => {
    const stmt = db.prepare(sql);
    try {
      return stmt.all(...params) as T[];
    } finally {
      stmt.finalize();
    }
  });
}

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
