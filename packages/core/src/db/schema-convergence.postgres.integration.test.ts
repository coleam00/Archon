// @archon-test-postgres
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Pool } from 'pg';
import { PostgresAdapter } from './adapters/postgres';
import { EngineTablesLostError } from './postgres-tables';
import { expectOpenFailuresUpgrade } from './open-failures-upgrade.contract';
import { findMissingTables } from './schema-tables';
import { APP_VERSION } from './schema-version';
import { endPgPool } from '../test/end-pg-pool';

const baseUrl = process.env.ARCHON_TEST_PG_URL;

describe.skipIf(!baseUrl)('PostgreSQL schema convergence and conflict retry', () => {
  const scratchName = `archon_schema_convergence_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let scratch: Pool;
  let scratchUrl: string;
  let created = false;

  /** Boots an adapter and closes it once its first query has awaited schema init. */
  async function boot(): Promise<void> {
    const adapter = new PostgresAdapter(scratchUrl);
    try {
      await adapter.query('SELECT 1');
    } finally {
      await adapter.close();
    }
  }

  // DROP/CREATE TRIGGER gives the trigger a new oid, so an unchanged oid proves the
  // boot ran no convergence DDL.
  async function notifyTriggerOid(): Promise<number> {
    const result = await scratch.query<{ oid: number }>(
      "SELECT oid FROM pg_trigger WHERE tgname = 'archon_workflow_event_notify'"
    );
    return result.rows[0].oid;
  }

  beforeAll(async () => {
    if (!baseUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    created = true;
    const url = new URL(baseUrl);
    url.pathname = `/${scratchName}`;
    scratchUrl = url.toString();
    scratch = new Pool({ connectionString: scratchUrl });
    await boot();
  });

  afterAll(async () => {
    if (scratch) await endPgPool(scratch);
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin?.end();
  });

  // The upgrade checker compares catalogs built from the same migration, so a `CREATE INDEX`
  // deleted from it stays green there. This one reads the catalogue this boot wrote.
  test('the start ledger index carries the key columns its reads ask for', async () => {
    const keys = await scratch.query<{ attname: string }>(
      `SELECT a.attname
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         CROSS JOIN LATERAL unnest(string_to_array(i.indkey::text, ' ')::smallint[])
           WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE c.relname = 'idx_start_binding_status_updated'
        ORDER BY k.ord`
    );
    // One index, not two: the held starts merge two statuses and sort either way, so an
    // index on created_at would be write cost on a hot table for no read.
    const created = await scratch.query(
      "SELECT 1 FROM pg_class WHERE relname = 'idx_start_binding_status_created'"
    );
    expect(created.rowCount).toBe(0);
    // Status leads, then the ordering column, then the tie-breaker: the two single-status
    // reads come back in order without a sort.
    expect(keys.rows.map(row => row.attname)).toEqual([
      'preparation_status',
      'updated_at',
      'binding_id',
    ]);
  });

  test('a second boot of the same build runs no DDL', async () => {
    const before = await notifyTriggerOid();
    await boot();
    expect(await notifyTriggerOid()).toBe(before);
  });

  // One table the currency query never reads, and one it does: its absence raises 42P01 there.
  test.each(['remote_agent_web_push_subscriptions', 'remote_agent_workflow_event_sequence'])(
    'a boot does not recreate the lost table %s: queries name it until the repair runs',
    async table => {
      await scratch.query(`DROP TABLE ${table}`);
      await boot();
      const db = new PostgresAdapter(scratchUrl);
      try {
        expect(await findMissingTables(db)).toEqual([table]);
        const read = `SELECT * FROM ${table}`;
        for (const failed of [db.query(read), db.withTransaction(query => query(read))]) {
          const error: unknown = await failed.catch((e: unknown) => e);
          expect(error).toBeInstanceOf(EngineTablesLostError);
          expect((error as Error).message).toContain(table);
        }

        expect(await db.recreateMissingTables()).toEqual([table]);
        expect(await findMissingTables(db)).toEqual([]);
        await db.query(read);
      } finally {
        await db.close();
      }
      const repaired = await notifyTriggerOid();
      await boot();
      expect(await notifyTriggerOid()).toBe(repaired);
    }
  );

  test('a table missing under another build is one the upgrade adds: the boot creates it', async () => {
    await scratch.query('DROP TABLE remote_agent_web_push_subscriptions');
    await scratch.query("UPDATE remote_agent_schema_version SET schema_fingerprint = 'other'");
    const db = new PostgresAdapter(scratchUrl);
    try {
      await db.query('SELECT 1 FROM remote_agent_web_push_subscriptions');
    } finally {
      await db.close();
    }
  });

  test('an upgrade ends the failures the earlier rule had closed for good, once', async () => {
    // A database from before the stored end has neither index.
    await scratch.query('DROP INDEX idx_workflow_runs_open_failures');
    await scratch.query('DROP INDEX idx_workflow_runs_open_failures_no_item');
    await expectOpenFailuresUpgrade({
      query: async sql => (await scratch.query<Record<string, unknown>>(sql)).rows,
      upgrade: async () => {
        await scratch.query("UPDATE remote_agent_schema_version SET schema_fingerprint = 'other'");
        await boot();
      },
    });
  });

  test('recreating tables on a complete store runs no DDL', async () => {
    const before = await notifyTriggerOid();
    const db = new PostgresAdapter(scratchUrl);
    try {
      expect(await db.recreateMissingTables()).toEqual([]);
    } finally {
      await db.close();
    }
    expect(await notifyTriggerOid()).toBe(before);
  });

  test('waiting boots take no relation locks and converge only once', async () => {
    await scratch.query('UPDATE remote_agent_workflow_event_sequence SET value = -1');
    await scratch.query('CREATE TABLE boot_write_probe (n INT NOT NULL)');
    const reader = await scratch.connect();
    const adapters: PostgresAdapter[] = [];
    const writes: Promise<number>[] = [];
    const before = await notifyTriggerOid();
    try {
      await reader.query('BEGIN');
      await reader.query('SELECT pg_advisory_xact_lock(1796)');
      await reader.query('LOCK TABLE remote_agent_schema_version IN ACCESS SHARE MODE');
      for (let i = 0; i < 8; i++) {
        const db = new PostgresAdapter(scratchUrl);
        adapters.push(db);
        const write = (async () => {
          await db.query('INSERT INTO boot_write_probe VALUES (1)');
          const result = await db.query<{ oid: number }>(
            "SELECT oid FROM pg_trigger WHERE tgname = 'archon_workflow_event_notify'"
          );
          return result.rows[0].oid;
        })();
        void write.catch(() => {});
        writes.push(write);
      }
      let waiting = 0;
      for (let i = 0; i < 200; i++) {
        const locks = await scratch.query<{ waiting: number; relations: number }>(
          `WITH waiters AS (
             SELECT pid FROM pg_locks
             WHERE locktype = 'advisory' AND objid = 1796 AND NOT granted
           ) SELECT (SELECT count(*)::int FROM waiters) AS waiting,
             (SELECT count(*)::int FROM pg_locks
              WHERE pid IN (SELECT pid FROM waiters) AND relation IS NOT NULL) AS relations`
        );
        waiting = locks.rows[0].waiting;
        expect(locks.rows[0].relations).toBe(0);
        if (waiting === 8) break;
        await Bun.sleep(10);
      }
      expect(waiting).toBe(8);
      // This was the second edge of the version/events deadlock. Waiting boots
      // now hold no events lock, so the read completes before we release version.
      await reader.query('SELECT 1 FROM remote_agent_workflow_events');
      await reader.query('COMMIT');
      const oids = await Promise.all(writes);
      expect(new Set(oids).size).toBe(1);
      expect(oids[0]).not.toBe(before);
      const count = await scratch.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM boot_write_probe'
      );
      expect(count.rows[0].n).toBe(8);
      const repaired = await scratch.query<{ value: string }>(
        'SELECT value FROM remote_agent_workflow_event_sequence WHERE id = 1'
      );
      expect(repaired.rows[0].value).toBe('0');
    } finally {
      await reader.query('ROLLBACK');
      reader.release();
      await Promise.allSettled(writes);
      await Promise.all(adapters.map(db => db.close()));
    }
  });

  test('active convergence waits for a version reader before locking events', async () => {
    const reader = new PostgresAdapter(scratchUrl);
    await reader.query('SELECT 1');
    await scratch.query('UPDATE remote_agent_schema_version SET schema_fingerprint = NULL');
    let bootResult: Promise<void> | undefined;
    let readerRuns = 0;
    try {
      await reader.withTransaction(async query => {
        readerRuns++;
        await query('SELECT 1 FROM remote_agent_schema_version');
        bootResult = boot();
        void bootResult.catch(() => {});
        let waiting = false;
        for (let i = 0; i < 200; i++) {
          const locks = await scratch.query<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM pg_locks
               WHERE locktype = 'relation' AND NOT granted AND pid IN (
                 SELECT pid FROM pg_locks
                 WHERE locktype = 'advisory' AND objid = 1796 AND granted
               )
             ) AS waiting`
          );
          waiting = locks.rows[0].waiting;
          if (waiting) break;
          await Bun.sleep(10);
        }
        expect(waiting).toBe(true);
        await query('SELECT 1 FROM remote_agent_workflow_events');
      });
      await bootResult;
      expect(readerRuns).toBe(1);
      const before = await notifyTriggerOid();
      await boot();
      expect(await notifyTriggerOid()).toBe(before);
    } finally {
      await bootResult?.catch(() => {});
      await reader.close();
    }
  });

  test.each([
    [
      'an older build converged since',
      "UPDATE remote_agent_schema_version SET app_version = 'older-build'",
    ],
    [
      'a legacy provider id is waiting for its rename',
      `WITH u AS (INSERT INTO remote_agent_users DEFAULT VALUES RETURNING id)
       INSERT INTO remote_agent_user_provider_keys (user_id, provider, kind)
       SELECT id, 'claude', 'api_key' FROM u`,
    ],
    [
      'a per-user credential is waiting for its adoption',
      `WITH u AS (INSERT INTO remote_agent_users (display_name) VALUES ('Ada') RETURNING id)
       INSERT INTO remote_agent_user_provider_keys (user_id, provider, kind, api_key_encrypted)
       SELECT id, 'openrouter', 'api_key', 'ciphertext' FROM u`,
    ],
    [
      'the event-sequence head is behind',
      'UPDATE remote_agent_workflow_event_sequence SET value = -1',
    ],
  ])('a boot converges again when %s', async (_reason, invalidate) => {
    await scratch.query(invalidate);
    const before = await notifyTriggerOid();
    await boot();
    expect(await notifyTriggerOid()).not.toBe(before);
    const state = await scratch.query<{
      app_version: string;
      legacy: number;
      unadopted: number;
      behind: number;
    }>(
      `SELECT
         (SELECT app_version FROM remote_agent_schema_version WHERE id = 1) AS app_version,
         (SELECT count(*)::int FROM remote_agent_user_provider_keys WHERE provider = 'claude') AS legacy,
         (SELECT count(*)::int FROM remote_agent_user_provider_keys k WHERE NOT EXISTS (
            SELECT 1 FROM remote_agent_credential_adoptions a WHERE a.source_id = k.id
          )) AS unadopted,
         (SELECT count(*)::int FROM remote_agent_workflow_event_sequence WHERE value < 0) AS behind`
    );
    expect(state.rows[0]).toEqual({
      app_version: APP_VERSION,
      legacy: 0,
      unadopted: 0,
      behind: 0,
    });
  });

  test('an older database gains both dashboard run indexes, and loses the one they replace', async () => {
    const dashboardIndexes = async (): Promise<{ index: string; columns: string[] }[]> =>
      (
        await scratch.query<{ index: string; columns: string[] }>(
          `SELECT i.relname AS index,
                  array_agg(a.attname::text ORDER BY k.ord) AS columns
           FROM pg_index x
           JOIN pg_class i ON i.oid = x.indexrelid
           JOIN pg_class t ON t.oid = x.indrelid
           CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
           -- Key columns only: an INCLUDE column is in indkey too, but it cannot order the
           -- listing, so (codebase_id) INCLUDE (started_at) must not pass for the sort index.
           WHERE k.ord <= x.indnkeyatts
             AND t.relname = 'remote_agent_workflow_runs'
             AND i.relname LIKE 'idx_workflow_runs_codebase_sta%'
           GROUP BY i.relname
           ORDER BY i.relname`
        )
      ).rows;
    await scratch.query('DROP INDEX IF EXISTS idx_workflow_runs_codebase_started');
    await scratch.query('DROP INDEX IF EXISTS idx_workflow_runs_codebase_status_started');
    await scratch.query(
      'CREATE INDEX idx_workflow_runs_codebase_status ON remote_agent_workflow_runs(codebase_id, status)'
    );
    // An older build's fingerprint: the next boot re-applies the bundled schema.
    await scratch.query('UPDATE remote_agent_schema_version SET schema_fingerprint = NULL');
    expect(await dashboardIndexes()).toEqual([
      { index: 'idx_workflow_runs_codebase_status', columns: ['codebase_id', 'status'] },
    ]);

    await boot();

    expect(await dashboardIndexes()).toEqual([
      { index: 'idx_workflow_runs_codebase_started', columns: ['codebase_id', 'started_at'] },
      {
        index: 'idx_workflow_runs_codebase_status_started',
        columns: ['codebase_id', 'status', 'started_at'],
      },
    ]);
  });

  test('an item run index replaces the single-column one and carries the start time', async () => {
    const keyColumns = async (index: string): Promise<string[]> =>
      (
        await scratch.query<{ column: string }>(
          `SELECT a.attname::text AS column
             FROM pg_index x
             JOIN pg_class i ON i.oid = x.indexrelid
             JOIN pg_class t ON t.oid = x.indrelid
             CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
            -- Key columns only, as above: an INCLUDE column cannot order a seek.
            WHERE k.ord <= x.indnkeyatts AND i.relname = $1
            ORDER BY k.ord`,
          [index]
        )
      ).rows.map(row => row.column);
    const present = async (index: string): Promise<boolean> =>
      ((await scratch.query('SELECT 1 FROM pg_class WHERE relname = $1', [index])).rowCount ?? 0) >
      0;

    // An older build's shape: the single-column index, and no index that carries the start time.
    await scratch.query(
      `CREATE INDEX IF NOT EXISTS idx_workflow_runs_item
         ON remote_agent_workflow_runs(item_id) WHERE item_id IS NOT NULL`
    );
    await scratch.query('DROP INDEX IF EXISTS idx_workflow_runs_item_started');
    await scratch.query('UPDATE remote_agent_schema_version SET schema_fingerprint = NULL');
    expect(await present('idx_workflow_runs_item')).toBe(true);

    await boot();

    // `started_at` is a key column, not an INCLUDE column, and the legacy index is gone.
    expect(await keyColumns('idx_workflow_runs_item_started')).toEqual(['item_id', 'started_at']);
    expect(await present('idx_workflow_runs_item')).toBe(false);
  });

  test('the victim of a real deadlock reruns its transaction and both commit', async () => {
    const db = new PostgresAdapter(scratchUrl);
    try {
      await db.query('CREATE TABLE deadlock_probe (id INT PRIMARY KEY, n INT NOT NULL)');
      await db.query('INSERT INTO deadlock_probe VALUES (1, 0), (2, 0)');
      let firstLocks = 0;
      let release: () => void = () => {};
      const bothHoldOneRow = new Promise<void>(resolve => {
        release = resolve;
      });
      let runs = 0;
      // Each transaction locks one row, waits until the other holds the second, then
      // reaches for it: a lock cycle Postgres breaks by failing one with 40P01.
      const crossing = (first: number, second: number): Promise<void> =>
        db.withTransaction(async q => {
          runs++;
          await q('UPDATE deadlock_probe SET n = n + 1 WHERE id = $1', [first]);
          if (++firstLocks === 2) release();
          await bothHoldOneRow;
          await q('UPDATE deadlock_probe SET n = n + 1 WHERE id = $1', [second]);
        });

      await Promise.all([crossing(1, 2), crossing(2, 1)]);

      expect(runs).toBe(3);
      const rows = await db.query<{ n: number }>('SELECT n FROM deadlock_probe ORDER BY id');
      expect(rows.rows).toEqual([{ n: 2 }, { n: 2 }]);
    } finally {
      await db.close();
    }
  });

  // Bun fails a test on an uncaught error, so these also fail when a drop raises one.
  describe('a connection PostgreSQL drops', () => {
    async function drop(pid: number): Promise<void> {
      const ended = await scratch.query<{ ended: boolean }>(
        'SELECT pg_terminate_backend($1, 5000) AS ended',
        [pid]
      );
      expect(ended.rows[0].ended).toBe(true);
    }

    test.each([
      ['between two statements', 'SELECT 1', false],
      ['during a statement', 'SELECT pg_sleep(30)', true],
    ])(
      '%s fails that transaction only, and the next one succeeds',
      async (_when, statement, running) => {
        const db = new PostgresAdapter(scratchUrl);
        try {
          let attempts = 0;
          const failed = db.withTransaction(async query => {
            attempts++;
            const backend = await query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            const [{ pid }] = backend.rows;
            if (!running) await drop(pid);
            await Promise.all([query(statement), ...(running ? [drop(pid)] : [])]);
          });
          await expect(failed).rejects.toThrow();
          // Whether a dropped transaction's COMMIT landed is unknown, so it is never rerun.
          expect(attempts).toBe(1);

          const next = await db.withTransaction(query => query<{ n: number }>('SELECT 1 AS n'));
          expect(next.rows).toEqual([{ n: 1 }]);
        } finally {
          await db.close();
        }
      }
    );

    test('while opening waits on the schema lock rejects the first query', async () => {
      const holder = await scratch.connect();
      let db: PostgresAdapter | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(1796)');
        db = new PostgresAdapter(scratchUrl);
        const failed = db.query('SELECT 1').then(
          () => undefined,
          (error: unknown) => error
        );
        let waiter: number | undefined;
        for (let i = 0; i < 200 && waiter === undefined; i++) {
          const waiting = await scratch.query<{ pid: number }>(
            `SELECT pid FROM pg_locks
              WHERE locktype = 'advisory' AND objid = 1796 AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
          );
          waiter = waiting.rows[0]?.pid;
          if (waiter === undefined) await Bun.sleep(10);
        }
        if (waiter === undefined) throw new Error('the open never waited on the schema lock');
        await drop(waiter);
        expect(await failed).toBeInstanceOf(Error);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await db?.close();
      }
    });

    test('while it listens is reported to the listener once', async () => {
      const db = new PostgresAdapter(scratchUrl);
      try {
        const onError = mock((_err: Error) => {});
        await db.listen('drop_probe', () => {}, onError);
        const listening = await scratch.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = 'LISTEN drop_probe'"
        );
        await drop(listening.rows[0].pid);
        // A new checkout is a round trip after the drop, so a second report would have arrived.
        await db.query('SELECT 1');
        expect(onError).toHaveBeenCalledTimes(1);
      } finally {
        await db.close();
      }
    });
  });

  // On a store with rows, the bundled SQL would fill two of these as a first upgrade does, and
  // the sequences the other two own would number from 1 again.
  test('the repair leaves lost tables empty and continues their numbering', async () => {
    const lost = [
      'remote_agent_credential_adoptions',
      'remote_agent_item_run_configs',
      'remote_agent_resource_start_requests',
      'remote_agent_workflow_events',
    ];
    await scratch.query(`
      WITH u AS (INSERT INTO remote_agent_users (display_name) VALUES ('Removed') RETURNING id)
      INSERT INTO remote_agent_user_provider_keys (user_id, provider, kind, api_key_encrypted)
      SELECT id, 'anthropic', 'api_key', 'ciphertext' FROM u;
      WITH i AS (INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', '1') RETURNING id),
           r AS (INSERT INTO remote_agent_start_limit_resets
                   (item_id, workflow_name, reset_at, after_position, queued_ids)
                 SELECT id, 'wf', NOW(), 40, '[]' FROM i)
      INSERT INTO remote_agent_workflow_runs
        (workflow_name, user_message, item_id, metadata)
      SELECT 'wf', '', id, '{"run_config":{"label":"old"}}' FROM i;
      INSERT INTO remote_agent_workflow_event_archive (id, event_type, event_order)
      VALUES (gen_random_uuid(), 'x', 45);
      UPDATE remote_agent_workflow_event_sequence SET value = 40;
      DROP TABLE ${lost.join(', ')} CASCADE;
      -- A partial restore without the table keeps its sequence, so the new table owns another.
      CREATE SEQUENCE remote_agent_resource_start_requests_queue_position_seq`);
    const db = new PostgresAdapter(scratchUrl);
    try {
      expect(await db.recreateMissingTables()).toEqual(lost);
    } finally {
      await db.close();
    }
    const repaired = await notifyTriggerOid();
    await boot();
    expect(await notifyTriggerOid()).toBe(repaired);

    const refilled = await scratch.query(`
      SELECT (SELECT count(*)::int FROM remote_agent_credentials c
                JOIN remote_agent_user_provider_keys k ON k.id = c.id
                JOIN remote_agent_users u ON u.id = k.user_id
               WHERE u.display_name = 'Removed') AS credentials,
             (SELECT count(*)::int FROM remote_agent_item_run_configs) AS configs`);
    expect(refilled.rows).toEqual([{ credentials: 0, configs: 0 }]);
    await scratch.query(
      `INSERT INTO remote_agent_workflow_events (workflow_run_id, event_type, data)
       SELECT id, 'x', '{}' FROM remote_agent_workflow_runs`
    );
    const next = await scratch.query(`
      SELECT (SELECT value::int > 45 FROM remote_agent_workflow_event_sequence) AS event,
             nextval(pg_get_serial_sequence(
               'remote_agent_resource_start_requests', 'queue_position'))::int AS start`);
    expect(next.rows).toEqual([{ event: true, start: 41 }]);
  });
});
