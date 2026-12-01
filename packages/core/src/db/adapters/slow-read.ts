/**
 * One log line for a read slow enough to explain a stalled console.
 *
 * The console's reads are millisecond-scale, so a read over the threshold is a query whose plan
 * or predicate has to be looked at. Without this line the only evidence of one was an `strace`
 * of the process and a guess about which statement the pages belonged to.
 *
 * Only the statement's text is logged. Values are bound, never inlined, so no row, token or
 * user text can reach the log through it.
 */
import { createLogger } from '@archon/paths';

/** Reads above this are worth a line. */
export const SLOW_READ_MS = 50;

/** An unnamed statement's text, cut so a long one names its own first line without filling the log. */
const SQL_PREFIX_CHARS = 300;

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.sqlite');
  return cachedLog;
}

export function logSlowRead(sql: string, ms: number): void {
  if (ms <= SLOW_READ_MS) return;
  getLog().warn({ ms: Math.round(ms), sql: sql.slice(0, SQL_PREFIX_CHARS) }, 'db.sqlite_slow_read');
}

/** Runs a read, and reports it when it took long enough to matter. */
export function timedRead<T>(sql: string, run: () => T): T {
  const startedAt = performance.now();
  try {
    return run();
  } finally {
    logSlowRead(sql, performance.now() - startedAt);
  }
}
