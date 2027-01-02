/**
 * PostgreSQL adapter using pg Pool
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createHash } from 'node:crypto';
import { DatabaseSchemaNotCurrentError } from './read-only';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type {
  DbNotificationListener,
  IDatabase,
  LostTableRepair,
  QueryResult,
  SqlDialect,
  TransactionOptions,
} from './types';
import { transactionNotes } from './transaction-notes';
import { WORKFLOW_EVENT_NOTIFY_CHANNEL } from './types';
import { POSTGRES_ATTENTION_SEQUENCE_SQL } from './attention-sequence-sql';
import { createLogger } from '@archon/paths';
import { LEGACY_VENDOR_ALIASES } from '@archon/providers/credential-catalog';
import { getSchemaSQL } from '../bundled-schema';
import {
  EngineTablesLostError,
  POSTGRES_PRESENT_TABLES_SQL,
  postgresTables,
} from '../postgres-tables';
import { APP_VERSION } from '../schema-version';
import { onDroppedConnection, readZonelessInSessionZone } from '../postgres-pool';
import { sqlState } from '../sql-state';
import { PENDING_ADOPTION_SQL } from '../credential-adoption';

const SCHEMA_LOCK_SQL = 'SELECT pg_advisory_xact_lock(1796)';
const SCHEMA_CURRENT_SAVEPOINT = 'schema_current';
const PUSH_TRIGGERS_SAVEPOINT = 'push_triggers';

/**
 * Postgres-only: NOTIFY `archon_dashboard_event` on every workflow_events insert, so
 * the server's PgNotifyListener can wake the dashboard poller to stream events from
 * out-of-process (CLI) runs in real time. Idempotent (CREATE OR REPLACE + DROP IF
 * EXISTS) — applied on every convergence. Not in the bundled schema, which SQLite does
 * not run: SQLite has no NOTIFY, and its schema init runs no PL/pgSQL.
 */
const WORKFLOW_EVENT_NOTIFY_SQL = `
CREATE OR REPLACE FUNCTION archon_notify_workflow_event() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('${WORKFLOW_EVENT_NOTIFY_CHANNEL}', NEW.workflow_run_id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS archon_workflow_event_notify ON remote_agent_workflow_events;
CREATE TRIGGER archon_workflow_event_notify
  AFTER INSERT ON remote_agent_workflow_events
  FOR EACH ROW EXECUTE FUNCTION archon_notify_workflow_event();
`;

/**
 * Fingerprint of everything a boot converges: the bundled schema, the push triggers
 * and the app version the vintage row records. A boot that finds this fingerprint
 * already recorded skips convergence entirely. Running the DDL on every boot is not
 * free: DROP/CREATE TRIGGER takes an exclusive lock on remote_agent_workflow_events,
 * and every short-lived CLI process (a status query, a timer tick) used to take it
 * while live runs were inserting node events, which deadlocked those inserts.
 */
function schemaFingerprint(schemaSql: string): string {
  return createHash('sha256')
    .update(schemaSql)
    .update('\0')
    .update(WORKFLOW_EVENT_NOTIFY_SQL)
    .update('\0')
    .update(POSTGRES_ATTENTION_SEQUENCE_SQL)
    .update('\0')
    .update(APP_VERSION)
    .digest('hex');
}

/** The tables of `$1` the store lacks, sorted. */
const MISSING_TABLES_SQL = `ARRAY(
  SELECT unnest($1::text[]) EXCEPT ${POSTGRES_PRESENT_TABLES_SQL} ORDER BY 1)`;

/**
 * Whether this build's schema was completed on the store, and which of its tables are missing.
 * Reads only the version table and the catalog, so any other table may be missing.
 */
const SCHEMA_COMPLETION_SQL = `
SELECT EXISTS (SELECT 1 FROM remote_agent_schema_version
               WHERE id = 1 AND schema_fingerprint = $2) AS completed,
  ${MISSING_TABLES_SQL} AS missing`;

/**
 * For a store that completed this build's schema and has every table: true only when the
 * recorded applied build is this build, and no data repair in the bundled schema has work
 * left: legacy provider ids an older build wrote, per-user credentials not yet adopted as
 * named ones, or an event-sequence head behind the events. The
 * app_version check catches an older released build that converged since and may have
 * replaced functions this build defines. It cannot catch a source checkout that
 * predates this fingerprint: every checkout stamps 'dev' and that one leaves the
 * fingerprint alone, so this build skips and the older function bodies stay until
 * this build's schema SQL changes or schema_fingerprint is cleared.
 * The SQLite adapter checks the same repairs before skipping its convergence.
 */
const SCHEMA_CURRENT_SQL = `
SELECT
  EXISTS (SELECT 1 FROM remote_agent_schema_version WHERE id = 1 AND app_version = $1)
  AND NOT EXISTS (SELECT 1 FROM remote_agent_user_provider_keys WHERE provider = ANY($2))
  AND NOT EXISTS (${PENDING_ADOPTION_SQL})
  AND EXISTS (SELECT 1 FROM remote_agent_workflow_event_sequence
              WHERE id = 1 AND value >= (SELECT COALESCE(MAX(event_order), 0)
                                         FROM remote_agent_workflow_events))
  AS current`;

/**
 * What an open finds. `current` runs no DDL; `behind` converges. `tables_lost`: this build's
 * schema was completed here, so a missing table was dropped or lost with its rows. An open
 * does not converge it: the new table would be empty and would hide the loss from every
 * process nobody reads (the wake job, `--json`). `recreateMissingTables` is the way back.
 */
type SchemaState =
  { kind: 'current' } | { kind: 'behind' } | { kind: 'tables_lost'; tables: string[] };

/** SQLSTATEs Postgres asks the client to retry: deadlock victim, serialization failure. */
const RETRYABLE_SQLSTATES = new Set(['40P01', '40001']);
const RETRY_ATTEMPTS = 4;

/**
 * A transaction open this long, or held up this long by its own process, is logged
 * (`transactionClock`).
 */
const SLOW_TRANSACTION_MS = 1000;

/** How often an open transaction's clock checks that this process's event loop is running. */
const LOOP_PROBE_MS = 100;

/**
 * Where an open transaction's time goes, measured two ways that the process holds it up:
 * - `longestGapMs`: the longest time between one statement's result and the next statement
 *   being sent, while the process did other work between them.
 * - `eventLoopDelayMs`: the longest time the event loop ran late while the transaction was open,
 *   from a timer the clock keeps until `times`. A blocked loop also delays reading a result that
 *   is already waiting on the socket, which the server shows as `idle in transaction` and the
 *   gap alone would book as server time.
 * Server time, lock waits and the network are in neither. No SQL text or parameters are kept.
 */
function transactionClock() {
  const began = performance.now();
  let statements = 0;
  let idleSince = began;
  let longestGapMs = 0;
  let lastTick = began;
  let eventLoopDelayMs = 0;
  const lateness = (): number => performance.now() - lastTick - LOOP_PROBE_MS;
  const probe = setInterval(() => {
    eventLoopDelayMs = Math.max(eventLoopDelayMs, lateness());
    lastTick = performance.now();
  }, LOOP_PROBE_MS);
  probe.unref();
  return {
    sending(): void {
      longestGapMs = Math.max(longestGapMs, performance.now() - idleSince);
    },
    received(): void {
      statements += 1;
      idleSince = performance.now();
    },
    /** Stops the clock; called once, when the transaction has ended. */
    times(): {
      statements: number;
      totalMs: number;
      longestGapMs: number;
      eventLoopDelayMs: number;
    } {
      clearInterval(probe);
      // A delay still running when the transaction ended has not reached the timer yet.
      eventLoopDelayMs = Math.max(eventLoopDelayMs, lateness());
      return {
        statements,
        totalMs: Math.round(performance.now() - began),
        longestGapMs: Math.round(longestGapMs),
        eventLoopDelayMs: Math.round(eventLoopDelayMs),
      };
    },
  };
}

/**
 * A transaction its own process held up for `SLOW_TRANSACTION_MS` or more, between two
 * statements or by a late event loop, is a warning, with its name and the advisory locks it held
 * (`transactionNotes`): those locks waited on this process. One that was only open that long,
 * with its time in the server, lock waits or the network, is logged at debug.
 */
function logSlowTransaction(
  times: ReturnType<ReturnType<typeof transactionClock>['times']>,
  notes: ReturnType<typeof transactionNotes> | undefined
): void {
  if (times.totalMs < SLOW_TRANSACTION_MS) return;
  const fields = { ...(notes ?? { advisoryLocks: [] }), ...times };
  if (Math.max(times.longestGapMs, times.eventLoopDelayMs) >= SLOW_TRANSACTION_MS)
    getLog().warn(fields, 'db.postgres_transaction_stalled');
  else getLog().debug(fields, 'db.postgres_transaction_slow');
}

function isRetryable(error: unknown): error is { code: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_SQLSTATES.has(code);
}

/**
 * Runs `operation` again, up to RETRY_ATTEMPTS in all, while it fails as a deadlock
 * victim or serialization failure. Postgres rolled the failed attempt back whole, so
 * the caller must pass a unit it rolls back whole: one statement or one transaction.
 * Backoff is 50, 100, 200 ms plus jitter, so two victims of one deadlock do not
 * collide again.
 */
async function retryConflicts<T>(operation: () => Promise<T>, event: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (e) {
      if (!isRetryable(e) || attempt + 1 >= RETRY_ATTEMPTS) throw e;
      getLog().warn({ code: e.code, attempt: attempt + 1 }, event);
      const ms = 50 * 2 ** attempt + Math.floor(Math.random() * 50);
      await new Promise(resolve => setTimeout(resolve, ms));
    }
  }
}

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.postgres');
  return cachedLog;
}

export class PostgresAdapter implements IDatabase, DbNotificationListener, LostTableRepair {
  private pool: Pool;
  // Schema convergence runs once on construction; every query() and
  // withTransaction() awaits this promise so the first DB op cannot race init.
  // After init resolves, the await is a no-op.
  private readonly schemaInitPromise: Promise<void>;
  /** The engine tables this open found lost; empty once they are recreated. */
  private lostTables: readonly string[] = [];
  readonly dialect = 'postgres' as const;
  readonly sql: SqlDialect = postgresDialect;

  /**
   * With `readOnly`, every transaction on the pool is read-only, so the server refuses a
   * write, and the schema is checked instead of converged: a database not at this build's
   * schema is refused. Neither open recreates a table the database lost (`SchemaState`).
   */
  constructor(connectionString: string, { readOnly = false }: { readOnly?: boolean } = {}) {
    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 0,
      connectionTimeoutMillis: 10000,
      onConnect: readZonelessInSessionZone,
      ...(readOnly ? { options: '-c default_transaction_read_only=on' } : {}),
    });

    onDroppedConnection(this.pool, err => {
      getLog().error({ err }, 'db.postgres_pool_connection_failed');
    });

    this.schemaInitPromise = readOnly ? this.checkSchema() : this.initSchema();
  }

  /** `work` in one transaction that holds the schema lock, so no two processes converge at once. */
  private async underSchemaLock<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Key 1796 is arbitrary: it only has to be the same in every process. Take no relation
      // locks before it: fingerprint reads otherwise lock version then events, opposite to the
      // bundled DDL's lock order.
      await client.query(SCHEMA_LOCK_SQL);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        getLog().error(
          {
            err: rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)),
          },
          'db.postgres_schema_rollback_failed'
        );
      });
      throw error;
    } finally {
      client.release();
    }
  }

  private async checkSchema(): Promise<void> {
    const state = await this.underSchemaLock(client => this.schemaState(client));
    if (state.kind === 'behind') throw new DatabaseSchemaNotCurrentError('named by DATABASE_URL');
    this.recordLostTables(state);
  }

  private async initSchema(): Promise<void> {
    try {
      const state = await this.underSchemaLock(async client => {
        const found = await this.schemaState(client);
        if (found.kind === 'behind') await this.converge(client);
        return found;
      });
      this.recordLostTables(state);
      if (state.kind === 'current') getLog().debug('db.postgres_schema_current');
      if (state.kind === 'behind') getLog().info('db.postgres_schema_init_completed');
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      getLog().fatal({ err }, 'db.postgres_schema_init_failed');
      throw err;
    }
  }

  /** The store still opens, so what does not need a lost table works, doctor and the repair too. */
  private recordLostTables(state: SchemaState): void {
    if (state.kind !== 'tables_lost') return;
    this.lostTables = state.tables;
    getLog().warn({ tables: state.tables }, 'db.postgres_tables_lost');
  }

  /** Apply the bundled schema and record this build as its author. */
  private async converge(client: PoolClient): Promise<void> {
    // Probe before applying: afterwards every table exists, and a database that
    // predates schema-version tracking is indistinguishable from a fresh one.
    const probe = await client.query<{ exists: boolean; version_exists: boolean }>(
      `SELECT to_regclass('remote_agent_codebases') IS NOT NULL AS exists,
              to_regclass('remote_agent_schema_version') IS NOT NULL AS version_exists`
    );
    const preExisting = probe.rows[0]?.exists ?? false;
    if (probe.rows[0]?.version_exists) {
      // Readers can hold version while requesting events. Take version's DDL
      // lock first, before the bundled SQL can exclusively lock events.
      await client.query('LOCK TABLE remote_agent_schema_version IN ACCESS EXCLUSIVE MODE');
    }
    // The SQL is fully idempotent (CREATE TABLE IF NOT EXISTS,
    // ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS).
    const sql = getSchemaSQL();
    await client.query(sql);
    await this.completeSchema(client, preExisting, schemaFingerprint(sql));
  }

  async recreateMissingTables(): Promise<string[]> {
    await this.schemaInitPromise;
    const recreated = await retryConflicts(
      () =>
        this.underSchemaLock(async client => {
          const missing = await this.missingTables(client);
          if (missing.length === 0) return missing;
          // The bundled SQL fills some new tables from older ones, as an upgrade needs. It
          // reads this, for the transaction, to leave a table that was lost empty.
          await client.query("SELECT set_config('archon.lost_tables', $1, true)", [
            missing.join(','),
          ]);
          await this.converge(client);
          const remaining = await this.missingTables(client);
          if (remaining.length > 0)
            throw new Error(`Schema setup did not create: ${remaining.join(', ')}`);
          return missing;
        }),
      'db.postgres_recreate_tables_retry'
    );
    this.lostTables = [];
    return recreated;
  }

  private async missingTables(client: PoolClient): Promise<string[]> {
    const { rows } = await client.query<{ missing: string[] }>(
      `SELECT ${MISSING_TABLES_SQL} AS missing`,
      [postgresTables()]
    );
    return rows[0].missing;
  }

  /** `error`, or what it means when it is a missing relation in a store that lost tables. */
  private explained(error: unknown): unknown {
    return this.lostTables.length > 0 && sqlState(error) === '42P01'
      ? new EngineTablesLostError(this.lostTables, { cause: error })
      : error;
  }

  private async recoverSavepoint(
    client: PoolClient,
    savepoint: typeof SCHEMA_CURRENT_SAVEPOINT | typeof PUSH_TRIGGERS_SAVEPOINT,
    originalError: unknown
  ): Promise<void> {
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      getLog().error(
        { err: error instanceof Error ? error : new Error(String(error)), savepoint },
        'db.postgres_savepoint_recovery_failed'
      );
      throw originalError;
    }
  }

  private async schemaState(client: PoolClient): Promise<SchemaState> {
    await client.query(`SAVEPOINT ${SCHEMA_CURRENT_SAVEPOINT}`);
    try {
      const state = await this.readSchemaState(client);
      await client.query(`RELEASE SAVEPOINT ${SCHEMA_CURRENT_SAVEPOINT}`);
      return state;
    } catch (error) {
      await this.recoverSavepoint(client, SCHEMA_CURRENT_SAVEPOINT, error);
      // Fresh and older databases can lack the fingerprint's table or column.
      const code = sqlState(error);
      if (code === '42P01' || code === '42703') return { kind: 'behind' };
      throw error;
    }
  }

  private async readSchemaState(client: PoolClient): Promise<SchemaState> {
    const completion = await client.query<{ completed: boolean; missing: string[] }>(
      SCHEMA_COMPLETION_SQL,
      [postgresTables(), schemaFingerprint(getSchemaSQL())]
    );
    const [found] = completion.rows;
    if (!found?.completed) return { kind: 'behind' };
    // Before the next query, which reads tables that may be the lost ones: its 42P01 would
    // read as `behind` and recreate them.
    if (found.missing.length > 0) return { kind: 'tables_lost', tables: found.missing };
    const repairs = await client.query<{ current: boolean }>(SCHEMA_CURRENT_SQL, [
      APP_VERSION,
      Object.keys(LEGACY_VENDOR_ALIASES),
    ]);
    return { kind: repairs.rows[0]?.current === true ? 'current' : 'behind' };
  }

  /**
   * Record which Archon build created this database and which last applied schema
   * to it (#2316). Runs inside the caller's advisory-locked schema transaction so
   * concurrent boots stay serialized. ON CONFLICT never touches created_app_version,
   * so the creation vintage is written once and never revised; the DO UPDATE is a
   * no-op when the app version has not changed.
   */
  private async completeSchema(
    client: PoolClient,
    preExisting: boolean,
    fingerprint: string
  ): Promise<void> {
    await client.query(
      `INSERT INTO remote_agent_schema_version (id, created_app_version, app_version)
       VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE
         SET app_version = EXCLUDED.app_version, applied_at = NOW()
         WHERE remote_agent_schema_version.app_version IS DISTINCT FROM EXCLUDED.app_version`,
      [preExisting ? null : APP_VERSION, APP_VERSION]
    );
    if (await this.installPushTriggers(client)) {
      const completion = await client.query(
        'UPDATE remote_agent_schema_version SET schema_fingerprint = $1 WHERE id = 1',
        [fingerprint]
      );
      if (completion.rowCount !== 1) {
        throw new Error('Schema completion requires exactly one version row');
      }
    }
  }

  /**
   * The workflow-event NOTIFY and the attention sequence's triggers. Trigger permissions are
   * optional: without them, the event tail and attention waiters fall back to their reads,
   * and completion is not published.
   */
  private async installPushTriggers(client: PoolClient): Promise<boolean> {
    await client.query(`SAVEPOINT ${PUSH_TRIGGERS_SAVEPOINT}`);
    try {
      await client.query(WORKFLOW_EVENT_NOTIFY_SQL);
      await client.query(POSTGRES_ATTENTION_SEQUENCE_SQL);
      await client.query(`RELEASE SAVEPOINT ${PUSH_TRIGGERS_SAVEPOINT}`);
      return true;
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== '42501') throw e;
      await this.recoverSavepoint(client, PUSH_TRIGGERS_SAVEPOINT, e);
      getLog().warn(
        { err: e instanceof Error ? e : new Error(String(e)) },
        'db.postgres_push_triggers_install_failed'
      );
      tellOperator(
        `PostgreSQL refused to install Archon's notification triggers, so changes are noticed by polling: ${(e as Error).message}`
      );
      return false;
    }
  }

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    await this.schemaInitPromise;
    // Cast to satisfy pg's QueryResultRow constraint while keeping our generic interface
    const result = await retryConflicts(
      () => this.pool.query(sql, params),
      'db.postgres_query_retry'
    ).catch((error: unknown) => {
      throw this.explained(error);
    });
    return {
      rows: result.rows as T[],
      rowCount: result.rowCount ?? 0,
    };
  }

  async withTransaction<T>(
    fn: (query: <U>(sql: string, params?: unknown[]) => Promise<QueryResult<U>>) => Promise<T>,
    options: TransactionOptions = {}
  ): Promise<T> {
    await this.schemaInitPromise;
    return retryConflicts(() => this.transactionOnce(fn, options), 'db.postgres_transaction_retry');
  }

  private async transactionOnce<T>(
    fn: (query: <U>(sql: string, params?: unknown[]) => Promise<QueryResult<U>>) => Promise<T>,
    { readOnly = false }: TransactionOptions
  ): Promise<T> {
    const client = await this.pool.connect();
    // Remembered even when the callback catches or wraps it: the transaction is
    // aborted either way, and only the conflict itself tells the caller to rerun it.
    let conflict: unknown;
    const clock = transactionClock();
    // Every statement of the transaction, BEGIN to COMMIT or ROLLBACK, goes through here.
    const send = async (sql: string, params?: unknown[]) => {
      clock.sending();
      const result = await client.query(sql, params);
      clock.received();
      return result;
    };
    let txQuery: (<U>(sql: string, params?: unknown[]) => Promise<QueryResult<U>>) | undefined;
    try {
      // REPEATABLE READ pins one snapshot for the whole block, where READ COMMITTED takes one
      // per statement; READ ONLY makes the server refuse a write. Reads take no lock a writer
      // or an advisory-lock holder makes them wait on.
      await send(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      txQuery = async <U>(sql: string, params?: unknown[]): Promise<QueryResult<U>> => {
        try {
          const result = await send(sql, params);
          return {
            rows: result.rows as U[],
            rowCount: result.rowCount ?? 0,
          };
        } catch (e) {
          if (isRetryable(e)) conflict = e;
          throw this.explained(e);
        }
      };
      const result = await fn(txQuery);
      if (conflict) throw conflict;
      await send('COMMIT');
      return result;
    } catch (e) {
      try {
        await send('ROLLBACK');
      } catch (rollbackError) {
        const connectionReset =
          rollbackError instanceof Error &&
          'code' in rollbackError &&
          rollbackError.code === 'ECONNRESET';
        getLog().error(
          { code: connectionReset ? 'ECONNRESET' : sqlState(rollbackError) },
          'db.postgres_transaction_rollback_failed'
        );
      }
      throw conflict ?? e;
    } finally {
      client.release();
      logSlowTransaction(clock.times(), txQuery && transactionNotes(txQuery));
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Subscribe to a Postgres `LISTEN` channel on a dedicated, held connection.
   * The client is never returned to the pool's normal rotation — it stays
   * checked out so it keeps receiving notifications, and is destroyed (not
   * recycled) on unsubscribe or error.
   */
  async listen(
    channel: string,
    onNotify: (payload: string) => void,
    onError: (err: Error) => void
  ): Promise<() => void> {
    await this.schemaInitPromise;
    // `LISTEN` cannot be parameterized — validate the channel name to keep it
    // out of injection territory (we only ever pass a fixed constant).
    if (!/^[a-z_][a-z0-9_]*$/i.test(channel)) {
      throw new Error(`Invalid LISTEN channel name: ${channel}`);
    }
    const client = await this.pool.connect();
    let released = false;
    const release = (destroy: boolean | Error): void => {
      if (released) return;
      released = true;
      client.removeAllListeners('notification');
      // Only this one: the pool's own listener must outlive the subscription.
      client.removeListener('error', onClientError);
      // Destroy rather than return to the pool — a LISTEN client must not be reused.
      client.release(destroy);
    };
    const onClientError = (err: Error): void => {
      release(err);
      onError(err);
    };
    try {
      client.on('notification', msg => {
        if (msg.channel === channel) onNotify(msg.payload ?? '');
      });
      client.on('error', onClientError);
      // If LISTEN setup throws, release the checked-out client so a flaky reconnect
      // loop can't exhaust the pool (max 10) and stall all DB work.
      await client.query(`LISTEN ${channel}`);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      release(e);
      throw e;
    }
    return () => {
      release(true);
    };
  }
}

/**
 * PostgreSQL SQL dialect helpers
 */
export const postgresDialect: SqlDialect = {
  rowOrderTieBreaker: 'id',
  generateUuid(): string {
    return crypto.randomUUID();
  },

  now(): string {
    return 'NOW()';
  },

  timestamp(at: Date): string {
    return at.toISOString();
  },

  instant(expr: string): string {
    return `${expr}::timestamptz`;
  },

  jsonMerge(column: string, paramIndex: number): string {
    // Non-object values (JSON null, array, scalar, or SQL NULL) read as {} everywhere,
    // so merge into {} instead: `||` on a non-object concatenates into an array and hides
    // the patch from readers, and `||` on SQL NULL yields SQL NULL.
    // `||` alone stores a patch's null values. Subtracting the null-valued top-level
    // keys makes `{ key: null }` remove the key, as the SQLite merge does, so both
    // databases hold the same shape after a clear.
    const base = `CASE WHEN jsonb_typeof(${column}) = 'object' THEN ${column} ELSE '{}'::jsonb END`;
    const patch = `$${String(paramIndex)}::jsonb`;
    return `(${base} || ${patch}) - ARRAY(SELECT key FROM jsonb_each(${patch}) WHERE jsonb_typeof(value) = 'null')`;
  },

  nowMinusDays(paramIndex: number): string {
    return `NOW() - ($${String(paramIndex)} || ' days')::INTERVAL`;
  },

  // float8, not EXTRACT's numeric: pg decodes numeric as a string, float8 as a number.
  daysSince(column: string): string {
    return `(EXTRACT(EPOCH FROM (NOW() - ${column})) / 86400)::float8`;
  },

  jsonText(column: string, path: string): string {
    const keys = path.split('.');
    const last = keys.length - 1;
    return column + keys.map((key, i) => `${i === last ? '->>' : '->'}'${key}'`).join('');
  },

  jsonArrayHasName(column: string, path: string, paramIndex: number): string {
    const value =
      column +
      path
        .split('.')
        .map(key => `->'${key}'`)
        .join('');
    return `${value} @> jsonb_build_array(jsonb_build_object('name', $${String(paramIndex)}::text))`;
  },

  jsonRemove(column: string, ...keys: string[]): string {
    return [column, ...keys.map(key => `'${key}'`)].join(' - ');
  },

  rowLock(table?: string): string {
    return table === undefined ? ' FOR UPDATE' : ` FOR UPDATE OF ${table}`;
  },

  indexedBy(): string {
    return '';
  },
};
