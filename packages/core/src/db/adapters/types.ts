/**
 * Database adapter interface for PostgreSQL/SQLite abstraction
 */

/**
 * Result from a database query
 */
export interface QueryResult<T> {
  readonly rows: readonly T[];
  readonly rowCount: number;
}

export interface TransactionOptions {
  /**
   * The block only reads: it sees one snapshot, waits on no writer or advisory-lock holder, and
   * any write in it fails. SQLite opens a deferred transaction with `query_only`; PostgreSQL
   * opens `REPEATABLE READ READ ONLY`.
   */
  readOnly?: boolean;
}

/**
 * Minimal database interface that both PostgreSQL and SQLite implement
 */
export interface IDatabase {
  /**
   * Execute a SQL query with parameters
   * @param sql - SQL query string with $1, $2, etc. placeholders
   * @param params - Parameter values (order matches placeholders)
   * @returns Query result with rows and affected row count
   */
  query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;

  /**
   * Execute a callback within a database transaction.
   * All queries using the provided function are atomic -
   * they either all commit or all roll back on error.
   * `fn` may run more than once: after a PostgreSQL deadlock or serialization failure
   * the adapter rolls back and reruns the whole callback, so it must have no effects
   * outside the transaction. SQLite takes the write lock before `fn` runs, so it waits
   * instead of rerunning.
   * @param fn - Callback receiving a transaction-scoped query function
   * @param options - See `TransactionOptions`
   * @returns The callback's return value
   */
  withTransaction<T>(
    fn: (query: <U>(sql: string, params?: unknown[]) => Promise<QueryResult<U>>) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T>;

  /**
   * Close the database connection
   */
  close(): Promise<void>;

  /**
   * Get the database type for dialect-specific SQL
   */
  readonly dialect: 'postgres' | 'sqlite';

  /**
   * Get the SQL dialect helpers for this database
   */
  readonly sql: SqlDialect;
}

/**
 * The Postgres `NOTIFY` channel. It carries two payloads: the bare `workflow_run_id` of
 * each workflow-event insert (the trigger in `postgres.ts`), and
 * `ATTENTION_NOTIFY_PAYLOAD` once per transaction that advanced the attention sequence
 * (`attention-sequence-sql.ts`). Named once here because it is a wire value with producers
 * and several consumers, and a hand-copied literal in each is how they drift.
 *
 * The name is a misnomer — it carries every workflow event, not only dashboard ones —
 * and is deliberately NOT renamed: an older binary sharing the same database listens
 * on this exact string, so a rename would need a dual-notify transition for nothing.
 */
export const WORKFLOW_EVENT_NOTIFY_CHANNEL = 'archon_dashboard_event';

/**
 * The payload on `WORKFLOW_EVENT_NOTIFY_CHANNEL` that says the attention sequence moved. A
 * fixed token with no item content, and never a run id, so a consumer of run ids ignores it.
 */
export const ATTENTION_NOTIFY_PAYLOAD = 'attention';

/**
 * Optional capability for databases that support push notifications
 * (Postgres `LISTEN/NOTIFY`). Kept as a NARROW interface separate from
 * `IDatabase` — only the Postgres adapter implements it; SQLite has no
 * equivalent, so callers feature-detect via `getDbNotificationListener()`.
 */
export interface DbNotificationListener {
  /**
   * Subscribe to a `LISTEN` channel on a dedicated held connection.
   * @param channel - channel name (validated; not parameterizable in `LISTEN`)
   * @param onNotify - called with each notification payload
   * @param onError - called when the underlying connection drops (so the caller can reconnect)
   * @returns an unsubscribe that stops listening and destroys the dedicated connection
   */
  listen(
    channel: string,
    onNotify: (payload: string) => void,
    onError: (err: Error) => void
  ): Promise<() => void>;
}

/**
 * Optional capability for databases that do not recreate a lost engine table when they open.
 * Only the Postgres adapter implements it; a SQLite open recreates a missing table itself.
 * The operator operation `databaseRecreateTables` feature-detects it.
 */
export interface LostTableRepair {
  /**
   * Create every engine table the store lacks, empty, and return their names. With none
   * missing it changes nothing and returns an empty list.
   */
  recreateMissingTables(): Promise<string[]>;
}

/**
 * SQL dialect helpers for building queries
 */
export interface SqlDialect {
  /**
   * Generate a UUID (called for each INSERT)
   */
  generateUuid(): string;

  /**
   * SQL expression for current timestamp
   */
  now(): string;

  /**
   * A time as this dialect stores it when a writer stamps it in code, to the millisecond.
   * SQLite: UTC `YYYY-MM-DD HH:MM:SS.SSS`, which sorts as text correctly against rows its
   * `datetime('now')` default wrote (ISO `T...Z` would sort after every one of the same day).
   * PostgreSQL: ISO 8601.
   */
  timestamp(at: Date): string;

  /**
   * SQL expression that compares as a time, for a stored timestamp column or an ISO 8601
   * parameter. Wrap both sides: SQLite stores `YYYY-MM-DD HH:MM:SS`, which as text sorts before
   * every ISO `T...` time of the same day.
   * @param expr - Timestamp column name or parameter placeholder
   */
  instant(expr: string): string;

  /**
   * Column that orders rows of one table whose timestamps tie. SQLite records timestamps to the
   * second, so rows written in one second tie and `rowid` (insertion order) breaks the tie truly;
   * PostgreSQL records microseconds and `id` only settles an exact tie. Every read and write that
   * must agree on an order (messages, an item's runs) takes it from here.
   */
  readonly rowOrderTieBreaker: string;

  /**
   * SQL expression for a top-level JSON merge (existing || new). Stored values that are
   * not a JSON object (SQL NULL, JSON null, arrays, scalars, or malformed text on SQLite)
   * merge as `{}` on every dialect. A null value in the patch removes that key on every
   * dialect, so `{ key: null }` is how a caller clears it.
   * @param column - Column name or SQL JSON expression
   * @param paramIndex - Parameter placeholder index
   */
  jsonMerge(column: string, paramIndex: number): string;

  /**
   * SQL expression for interval subtraction from now
   * @param paramIndex - Parameter placeholder index for days
   */
  nowMinusDays(paramIndex: number): string;

  /**
   * SQL expression for days since timestamp
   * @param column - Timestamp column name
   */
  daysSince(column: string): string;

  /**
   * SQL expression reading the JSON value at a dotted key path (`wait.nodeId`).
   * A JSON string reads as its unquoted text on both dialects, and a JSON null or an
   * absent key reads as SQL NULL. Postgres returns every scalar as text; SQLite
   * returns numbers and booleans as SQL numbers.
   * @param column - JSON column, optionally table-qualified (`r.metadata`)
   * @param path - Dot-separated object keys
   */
  jsonText(column: string, path: string): string;

  /**
   * SQL condition: the JSON value at a dotted key path is an array holding an object whose
   * `name` is the parameter. False, never an error, for any other stored shape.
   * @param column - JSON column, optionally table-qualified (`e.data`)
   * @param path - Dot-separated object keys
   * @param paramIndex - Parameter placeholder index
   */
  jsonArrayHasName(column: string, path: string, paramIndex: number): string;

  /**
   * SQL expression for a JSON object with the given top-level keys removed.
   * @param column - JSON object expression
   * @param keys - Top-level keys to remove
   */
  jsonRemove(column: string, ...keys: string[]): string;

  /**
   * Suffix for a SELECT whose rows a later write in the same transaction depends on:
   * ` FOR UPDATE` on Postgres (` FOR UPDATE OF <table>` when named), empty on SQLite.
   * SQLite needs no row lock: the adapter serializes transactions on one connection and
   * opens each with BEGIN IMMEDIATE, so no other process writes between the read and
   * the write.
   * @param table - Table or alias to lock when the SELECT joins others
   */
  rowLock(table?: string): string;

  /**
   * Clause after a FROM table that forces `index`: ` INDEXED BY <index>` on SQLite,
   * empty on Postgres. SQLite has no statistics unless ANALYZE ran, so it prefers any
   * index with an equality term over a partial index whose predicate the query repeats.
   */
  indexedBy(index: string): string;
}
