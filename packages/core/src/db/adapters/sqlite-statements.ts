import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { timedRead } from './slow-read';
import { isReadStatement } from './statement-kind';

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
 * Which of them is timed is decided per statement by `isReadStatement`, not by the call site: a
 * slow write is not a stalled console, and `prepareAll` also serves `INSERT … RETURNING`, whose
 * statement returns rows like a read does.
 */

/**
 * Runs a statement that returns rows, timing it when it is a read.
 *
 * `INSERT … RETURNING` answers rows too, so the shape does not say what the statement is:
 * the statement does.
 */
export function prepareAll<T>(db: Database, sql: string, params: SQLQueryBindings[] = []): T[] {
  const run = (): T[] => readAll<T>(db, sql, params);
  return isReadStatement(sql) ? timedRead(sql, run) : run();
}

/** Runs a single-row statement, timing it when it is a read. */
export function prepareGet<T>(
  db: Database,
  sql: string,
  params: SQLQueryBindings[] = []
): Maybe<T> {
  const run = (): Maybe<T> => {
    const stmt = db.prepare(sql);
    try {
      return stmt.get(...params) as Maybe<T>;
    } finally {
      stmt.finalize();
    }
  };
  return isReadStatement(sql) ? timedRead(sql, run) : run();
}

function readAll<T>(db: Database, sql: string, params: SQLQueryBindings[]): T[] {
  const stmt = db.prepare(sql);
  try {
    return stmt.all(...params) as T[];
  } finally {
    stmt.finalize();
  }
}
