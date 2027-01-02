// @archon-test-isolated
import { readFileSync } from 'node:fs';
import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtemp } from 'fs/promises';
import { trackTempRoots } from '@archon/paths/test-utils';
import { LEGACY_VENDOR_ALIASES } from '@archon/providers/credential-catalog';
import { getSchemaSQL } from '../bundled-schema';
import { ADOPT_USER_PROVIDER_KEYS_SQL } from '../credential-adoption';
import { runEventsSql } from '../run-events-sql';
import { metricRecordsSql } from '../workflow-metrics';
import { queuedItemStartsSql, skippedItemStartsSql } from '../resource-starts';
import { receiptBindingsSql } from '../start-receipt-reads';
import { heldStartsQuery, preparingBindingsSql } from '../install-hold';
import { withdrawnBindingsSql } from '../withdrawn-starts';
import { refusedStartBindingsSql } from '../refused-starts';
import { dashboardRunsSql, endedRunsSql, listRunsSql } from '../workflow-run-lists';
import { liveAdmissionRunsSql } from '../live-admission-runs';
import { countedTrees, liveItemRuns } from '../resource-slots';
import { checkoutHoldersQuery } from '../isolation-env-users';
import { dueWorkflowContinuationsSql } from '../workflow-run-waits';
import { disposableEventBatchSql } from '../workflow-run-writes';
import { startHoldersSql } from '../isolation-env-users';
import { runFailuresSql, stoppedItemRunsSql } from '../item-stops';
import { listItemLinksSql } from '../item-links';
import { itemScopedReads } from '../item-scoped-reads.test-fixture';
import { itemPrioritySql } from '../item-priorities';
import { OBSERVES_ITEM_METADATA_KEY } from '@archon/workflows/schemas/item-role';
import { SqliteAdapter, sqliteDialect } from './sqlite';
import { isSqliteSchemaCurrent } from './sqlite-schema-state';
import { prepareAll } from './sqlite-statements';
import { raw_indexes, raw_query } from './sqlite-test-harness';
import { expectOpenFailuresUpgrade } from '../open-failures-upgrade.contract';

const trackTempRoot = trackTempRoots();

/** A fresh on-disk database path for one upgrade fixture, reclaimed after the test. */
async function upgradeFixturePath(): Promise<string> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-core-sqlite-upgrade-')));
  return join(root, 'archon.db');
}

describe('SqliteAdapter upgrade path', () => {
  test('upgrades the shipped MAX allocator and keeps its head after deletes and reopen', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP TRIGGER remote_agent_workflow_events_assign_order');
      raw.run('DROP TABLE remote_agent_workflow_event_sequence');
      raw.run(`CREATE TRIGGER remote_agent_workflow_events_assign_order AFTER INSERT ON remote_agent_workflow_events
        WHEN NEW.event_order IS NULL BEGIN
        UPDATE remote_agent_workflow_events SET event_order = (SELECT COALESCE(MAX(event_order), 0) + 1 FROM remote_agent_workflow_events) WHERE rowid = NEW.rowid; END`);
      raw.run(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('feed-conversation', 'test', 'feed')"
      );
      raw.run(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message) VALUES ('feed-run', 'feed-conversation', 'feed', '')"
      );
      for (const id of ['first', 'second'])
        raw.run(
          "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type) VALUES (?, 'feed-run', 'workflow_started')",
          [id]
        );
    } finally {
      raw.close();
    }
    let db = new SqliteAdapter(path);
    try {
      await db.query("DELETE FROM remote_agent_workflow_events WHERE id = 'second'");
      await db.query(
        "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type) VALUES ('third', 'feed-run', 'workflow_started')"
      );
      expect(
        (
          await db.query<{ event_order: number }>(
            "SELECT event_order FROM remote_agent_workflow_events WHERE id = 'third'"
          )
        ).rows
      ).toEqual([{ event_order: 3 }]);
      await db.query('DELETE FROM remote_agent_workflow_events');
      await db.close();
      db = new SqliteAdapter(path);
      expect(
        (
          await db.query<{ id: string }>(
            'SELECT id FROM remote_agent_workflow_event_archive ORDER BY event_order'
          )
        ).rows
      ).toEqual([{ id: 'first' }, { id: 'second' }, { id: 'third' }]);
      await db.query(
        "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type) VALUES ('fourth', 'feed-run', 'workflow_started')"
      );
      expect(
        (
          await db.query<{ event_order: number }>(
            "SELECT event_order FROM remote_agent_workflow_events WHERE id = 'fourth'"
          )
        ).rows
      ).toEqual([{ event_order: 4 }]);
    } finally {
      await db.close();
    }
  });

  // The archive trigger copies by position; an events column added after the archive
  // existed made every event delete fail until the archive gained it too.
  test('archives deleted events after the events table gains a column', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('ALTER TABLE remote_agent_workflow_events ADD COLUMN later_column TEXT');
    } finally {
      raw.close();
    }
    const db = new SqliteAdapter(path);
    try {
      await db.query(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
      );
      await db.query(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message) VALUES ('r', 'c', 'w', '')"
      );
      await db.query(
        "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, later_column) VALUES ('e', 'r', 'workflow_started', 'kept')"
      );
      await db.query('DELETE FROM remote_agent_workflow_events');
      expect(
        (
          await db.query<{ id: string; later_column: string }>(
            'SELECT id, later_column FROM remote_agent_workflow_event_archive'
          )
        ).rows
      ).toEqual([{ id: 'e', later_column: 'kept' }]);
    } finally {
      await db.close();
    }
  });

  test("an item's config is copied from its latest run once, when the table is created", async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const sealed = (label: string) =>
      JSON.stringify({ version: 1, ciphertext: 'c', source: { kind: 'cli', label }, keys: [] });
    const run = (raw: Database, id: string, item: string, at: string, label: string | null) =>
      raw.run(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, item_id, started_at, metadata) VALUES (?, 'c', 'w', '', ?, ?, ?)",
        [
          id,
          item,
          at,
          JSON.stringify(label === null ? {} : { run_config: JSON.parse(sealed(label)) }),
        ]
      );
    const raw = new Database(path);
    try {
      // The database as a binary before the table left it.
      raw.run('DROP TABLE remote_agent_item_run_configs');
      raw.run(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
      );
      raw.run(
        "INSERT INTO remote_agent_items (id, project_key, key) VALUES ('item-a', 'p', 'a'), ('item-b', 'p', 'b')"
      );
      run(raw, 'a-1', 'item-a', '2026-12-01 10:00:00', 'old.yaml');
      run(raw, 'a-2', 'item-a', '2026-12-02 10:00:00', 'new.yaml');
      // An item whose latest run recorded no config runs on the install's config.
      run(raw, 'b-1', 'item-b', '2026-12-01 10:00:00', 'old.yaml');
      run(raw, 'b-2', 'item-b', '2026-12-02 10:00:00', null);
    } finally {
      raw.close();
    }
    const records = async (db: SqliteAdapter) =>
      (
        await db.query<{ item_id: string; run_config: string; via: string; created_at: string }>(
          'SELECT item_id, run_config, via, created_at FROM remote_agent_item_run_configs'
        )
      ).rows;
    const upgraded = [
      {
        item_id: 'item-a',
        run_config: sealed('new.yaml'),
        via: 'upgrade',
        created_at: '2026-12-02 10:00:00',
      },
    ];
    let db = new SqliteAdapter(path);
    try {
      expect(await records(db)).toEqual(upgraded);
      await db.query(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, item_id, metadata) VALUES ('a-3', 'c', 'w', '', 'item-a', ?)",
        [JSON.stringify({ run_config: JSON.parse(sealed('later.yaml')) })]
      );
    } finally {
      await db.close();
    }
    // A later convergence (the schema cookie moved) finds the table and copies nothing.
    const again = new Database(path);
    try {
      again.run('CREATE TABLE later_schema_change (id TEXT)');
    } finally {
      again.close();
    }
    db = new SqliteAdapter(path);
    try {
      expect(await records(db)).toEqual(upgraded);
    } finally {
      await db.close();
    }
  });
});

describe('provider-key vendor-id migration (#1955)', () => {
  test.each(
    Object.entries(LEGACY_VENDOR_ALIASES).flatMap(([legacy, vendor]) =>
      ['sqlite', 'postgres DML'].map(migration => [migration, legacy, vendor] as const)
    )
  )(
    '%s normalizes %s to %s and preserves the vendor row on conflict',
    async (migration, legacy, vendor) => {
      const path = await upgradeFixturePath();
      await new SqliteAdapter(path).close();
      const raw = new Database(path);
      try {
        raw.run("INSERT INTO remote_agent_users (id) VALUES ('legacy'), ('conflict')");
        const kind = vendor === 'github-copilot' ? 'oauth' : 'api_key';
        const encrypted = kind === 'api_key' ? 'legacy-key' : null;
        for (const user of ['legacy', 'conflict']) {
          raw.run(
            `INSERT INTO remote_agent_user_provider_keys (id, user_id, provider, kind, api_key_encrypted, label)
                VALUES (?, ?, ?, ?, ?, 'legacy')`,
            [`${user}-${legacy}`, user, legacy, kind, encrypted]
          );
        }
        raw.run(
          `INSERT INTO remote_agent_user_provider_keys (id, user_id, provider, kind, api_key_encrypted, label)
              VALUES (?, 'conflict', ?, 'api_key', 'vendor-key', 'vendor')`,
          [`vendor-${vendor}`, vendor]
        );
        expect(
          raw.transaction(() => isSqliteSchemaCurrent(raw, SqliteAdapter.schemaDigest)).deferred()
        ).toBe(false);
        const apply = async () => {
          if (migration === 'sqlite') {
            await new SqliteAdapter(path).close();
          } else {
            // This portable DML is executed verbatim to enforce SQL/catalog conformance.
            const sql = getSchemaSQL();
            const start = sql.indexOf('DELETE FROM remote_agent_user_provider_keys');
            const end = sql.indexOf('-- Phase 3:', start);
            expect(start).toBeGreaterThan(-1);
            expect(end).toBeGreaterThan(start);
            raw.exec(sql.slice(start, end));
            // The bundled schema adopts the renamed rows as named credentials later in the
            // same file; credential-adoption.test.ts covers that SQL.
            raw.exec(ADOPT_USER_PROVIDER_KEYS_SQL);
          }
        };
        await apply();
        const expected = [
          {
            user_id: 'conflict',
            provider: vendor,
            label: 'vendor',
            kind: 'api_key',
            api_key_encrypted: 'vendor-key',
          },
          {
            user_id: 'legacy',
            provider: vendor,
            label: 'legacy',
            kind,
            api_key_encrypted: encrypted,
          },
        ];
        const rows = () =>
          prepareAll(
            raw,
            'SELECT user_id, provider, label, kind, api_key_encrypted FROM remote_agent_user_provider_keys ORDER BY user_id, provider'
          );
        expect(rows()).toEqual(expected);
        expect(
          raw.transaction(() => isSqliteSchemaCurrent(raw, SqliteAdapter.schemaDigest)).deferred()
        ).toBe(true);
        await apply();
        expect(rows()).toEqual(expected);
      } finally {
        raw.close();
      }
    }
  );
});

test.each([
  ['idx_workflow_events_metrics', () => metricRecordsSql(sqliteDialect, [])],
  // EXPLAIN binds no value; the plan does not depend on one.
  ['idx_workflow_events_metrics', () => metricRecordsSql(sqliteDialect, [], 'factory.prs_merged')],
  [
    'idx_workflow_events_run_type',
    () => runEventsSql('*', [], ['run-a', 'run-b'], ['type-a', 'type-b']),
  ],
])('%s serves its event read', async (index, sql) => {
  const path = await upgradeFixturePath();
  await new SqliteAdapter(path).close();
  const plan = raw_query(path, `EXPLAIN QUERY PLAN ${sql()}`) as { detail: string }[];
  expect(plan.map(row => row.detail).join('\n')).toContain(index);
});

test('a retention batch reads only its event_order window without planner statistics', async () => {
  const path = await upgradeFixturePath();
  await new SqliteAdapter(path).close();
  expect(raw_query(path, "SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'")).toEqual([]);
  const plan = (table: Parameters<typeof disposableEventBatchSql>[0]): string[] =>
    (
      raw_query(path, `EXPLAIN QUERY PLAN ${disposableEventBatchSql(table)}`) as {
        detail: string;
      }[]
    ).map(row => row.detail);
  expect(plan('remote_agent_workflow_events')).toContain(
    'SEARCH remote_agent_workflow_events USING INDEX idx_workflow_events_order (event_order>? AND event_order<?)'
  );
  expect(plan('remote_agent_workflow_event_archive')).toContain(
    'SEARCH remote_agent_workflow_event_archive USING INDEX idx_workflow_event_archive_order (event_order>? AND event_order<?)'
  );
});

describe('dashboard run list indexes', () => {
  /**
   * The console's run list is the dashboard: one codebase's runs newest first, plus the counts
   * the filter bar shows. Without them the listing is a full scan and the counts fetch a run
   * row per row to name one: 13 904 page reads per call on a 3 500-run registry instead of 729.
   * The listing reads a run and its joined names, and no events: `listRunNodeActivity` reads
   * those once per page, where a subquery in the list would read them once per run.
   */
  test('serve the list and its counts', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();

    // The listing's ORDER BY is the second column of its index, which is what keeps the sort
    // out of the plan; the plan itself names the leading column only.
    const columns = (index: string): string[] =>
      (raw_query(path, `PRAGMA index_info('${index}')`) as { seqno: number; name: string }[])
        .sort((a, b) => a.seqno - b.seqno)
        .map(column => column.name);
    expect(columns('idx_workflow_runs_codebase_started')).toEqual(['codebase_id', 'started_at']);
    expect(columns('idx_workflow_runs_codebase_status_started')).toEqual([
      'codebase_id',
      'status',
      'started_at',
    ]);
    expect(raw_indexes(path)).not.toContain('idx_workflow_runs_codebase_status');

    type PlanRow = { parent: number; detail: string };
    const plan = (sql: string): PlanRow[] =>
      raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as PlanRow[];
    const reads = (options: Parameters<typeof dashboardRunsSql>[0]) => {
      const { list, counts } = dashboardRunsSql(options);
      const listPlan = plan(list.sql);
      const read = listPlan.flatMap(row => /^(?:SEARCH|SCAN) (\S+)/.exec(row.detail)?.[1] ?? []);
      expect(read.sort()).toEqual(['c', 'cb', 'i', 'pc', 'r']);
      return {
        list: listPlan.map(row => row.detail).find(detail => detail.includes(' r ')),
        sorts: listPlan.some(row => row.parent === 0 && row.detail.startsWith('USE TEMP B-TREE')),
        counts: plan(counts.sql)
          .map(row => row.detail)
          .find(detail => detail.includes(' r ')),
      };
    };
    const codebaseId = 'dee2076d8cac70882e057ae684791224';
    const counts =
      'SEARCH r USING COVERING INDEX idx_workflow_runs_codebase_status_started (codebase_id=?)';
    expect(reads({ codebaseId })).toEqual({
      list: 'SEARCH r USING INDEX idx_workflow_runs_codebase_started (codebase_id=?)',
      sorts: false,
      counts,
    });
    const byStatus =
      'SEARCH r USING INDEX idx_workflow_runs_codebase_status_started (codebase_id=? AND status=?)';
    expect(reads({ codebaseId, status: 'failed' })).toEqual({
      list: byStatus,
      sorts: false,
      counts,
    });
    // Two statuses are two ranges of the index, so only the runs in them are read and sorted.
    expect(reads({ codebaseId, status: ['running', 'pending'] })).toEqual({
      list: byStatus,
      sorts: true,
      counts,
    });
    for (const scope of [{}, { codebaseId }]) {
      const ended = reads({ ...scope, endedAfter: new Date() });
      for (const read of [ended.list, ended.counts])
        expect(read).toMatch(/^SEARCH r USING INDEX idx_workflow_runs_ended \(<expr>>/);
    }
  });
});

describe('run list indexes', () => {
  /**
   * Whatever the filter, the page's ids are read in order from an index and the read stops at the
   * page's size: no sort of the matching runs, and no whole row read but the page's own.
   */
  test('serve every page in its order, after an upgrade', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const older = new Database(path);
    try {
      for (const index of ['started', 'status_started'])
        older.run(`DROP INDEX idx_workflow_runs_${index}`);
      older.run('CREATE INDEX idx_workflow_runs_status ON remote_agent_workflow_runs(status)');
    } finally {
      older.close();
    }
    await new SqliteAdapter(path).close();
    // One index over the statuses, not two.
    expect(raw_indexes(path)).not.toContain('idx_workflow_runs_status');

    const after = { startedAt: '2026-12-01 10:00:00', id: 'a' };
    for (const [query, index, sortsWithinASecond] of [
      [{}, 'idx_workflow_runs_started', false],
      [{ after }, 'idx_workflow_runs_started ((started_at,id)<(?,?))', false],
      [{ statuses: ['failed'] }, 'idx_workflow_runs_status_started (status=?)', false],
      [
        { statuses: ['failed', 'paused'], after },
        'idx_workflow_runs_status_started (status=? AND (started_at,id)<(?,?))',
        false,
      ],
      [{ codebaseId: 'a' }, 'idx_workflow_runs_codebase_started (codebase_id=?)', true],
      [
        { codebaseId: 'a', statuses: ['failed'], after },
        'idx_workflow_runs_codebase_status_started (codebase_id=? AND status=? AND started_at<?)',
        true,
      ],
    ] as const) {
      const { sql } = listRunsSql({ ...query, limit: 20 });
      const plan = (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[]).map(
        row => row.detail
      );
      const pages = plan.filter(detail => detail.includes('idx_workflow_runs_'));
      expect(pages).toHaveLength('statuses' in query ? query.statuses.length : 1);
      for (const page of pages) expect(page).toEndWith(index);
      // An index without the id leaves only runs of one second to order.
      expect(plan.includes('USE TEMP B-TREE FOR LAST TERM OF ORDER BY')).toBe(sortsWithinASecond);
    }
  });
});

describe('ended-run list indexes', () => {
  /**
   * SQLite uses a partial expression index only when the read spells its expression and its
   * predicate the same way, so this also holds the migration and the read together.
   */
  test('serve the page and the counts, for one project and for all, after an upgrade', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const older = new Database(path);
    try {
      // An older database has no attention triggers, and the update trigger names every column.
      for (const event of ['insert', 'delete', 'update'])
        older.run(`DROP TRIGGER archon_attention_remote_agent_workflow_runs_${event}`);
      // It has none of the indexes on when a run ended either.
      for (const index of ['ended', 'ended_failed', 'ended_named'])
        older.run(`DROP INDEX idx_workflow_runs_${index}`);
      older.run('ALTER TABLE remote_agent_workflow_runs DROP COLUMN completed_outcome');
    } finally {
      older.close();
    }
    await new SqliteAdapter(path).close();

    for (const codebaseId of [undefined, 'a'])
      for (const [ending, index] of [
        [{ kind: 'failed' }, 'idx_workflow_runs_ended_failed'],
        [{ kind: 'named', outcome: 'replan' }, 'idx_workflow_runs_ended_named'],
      ] as const) {
        const { page, total, named } = endedRunsSql({
          since: new Date(),
          limit: 20,
          ending,
          ...(codebaseId === undefined ? {} : { codebaseId }),
        });
        for (const [read, by] of [
          [page, index],
          [total, index],
          [named, 'idx_workflow_runs_ended_named'],
        ] as const) {
          const plan = raw_query(path, `EXPLAIN QUERY PLAN ${read.sql}`) as { detail: string }[];
          expect(plan.map(row => row.detail).find(detail => detail.includes(' r '))).toMatch(
            new RegExp(`^SEARCH r USING (COVERING )?INDEX ${by} \\(<expr>>`)
          );
        }
      }
  });
});

describe('run indexes for admission, the checkout rule and the wake pass', () => {
  /**
   * Admission reads live runs inside its write transaction, the checkout rule looks up one
   * checkout there, and the wake pass runs every 5 s. Each must read only live runs or wake
   * candidates, never the terminal history, whether or not the database has statistics.
   */
  test('are created on an existing database and keep each read off run history', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const indexes = [
      'idx_workflow_runs_live',
      'idx_workflow_runs_live_path',
      'idx_workflow_runs_wake',
    ];
    const raw = new Database(path);
    try {
      for (const index of indexes) raw.run(`DROP INDEX ${index}`);
    } finally {
      raw.close();
    }
    // The digest covers the migration steps' source, so reopening converges the indexes.
    await new SqliteAdapter(path).close();
    expect(raw_indexes(path)).toEqual(expect.arrayContaining(indexes));

    // A failure-heavy history: failed runs with and without a quota schedule already
    // triggered, completed runs on the same checkouts, and a few live runs and candidates.
    const live = { running: 6, paused: 4, due: 1 };
    const seeded = new Database(path);
    try {
      seeded.run(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
      );
      const insert = seeded.prepare(
        `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, workflow_name, user_message, status, item_id, working_path, metadata, started_at)
         VALUES (?, 'c', 'wf', 'm', ?, ?, ?, ?, datetime('2025-01-01', ? || ' minutes'))`
      );
      const triggered = JSON.stringify({
        scheduled_resume: {
          resumeAt: '2025-06-01T00:00:00.000Z',
          triggeredAt: '2025-06-01T00:00:01.000Z',
        },
      });
      const due = JSON.stringify({ scheduled_resume: { resumeAt: '2025-06-01T00:00:00.000Z' } });
      const timeWait = JSON.stringify({
        wait: { kind: 'time', resumeAt: '2099-01-01T00:00:00.000Z' },
      });
      seeded.transaction(() => {
        for (let i = 0; i < 3000; i++) {
          const status = i % 3 === 0 ? 'completed' : 'failed';
          const metadata = status === 'failed' && i % 2 === 0 ? triggered : '{}';
          insert.run(
            `t${i}`,
            status,
            i < 2000 ? 'item0' : `item${i % 50}`,
            `/w/${i % 20}`,
            metadata,
            i
          );
        }
        for (let i = 0; i < live.running; i++)
          insert.run(`r${i}`, 'running', `item${i}`, `/live/${i}`, '{}', 3000 + i);
        for (let i = 0; i < live.paused; i++)
          insert.run(`p${i}`, 'paused', null, `/paused/${i}`, timeWait, 3100 + i);
        insert.run('due', 'failed', null, null, due, 3200);
      })();
      insert.finalize();
    } finally {
      seeded.close();
    }

    const statements: string[] = [];
    const record = async (sql: string): Promise<{ rows: never[]; rowCount: number }> => {
      statements.push(sql);
      return { rows: [], rowCount: 0 };
    };
    const captured = async (
      read: (query: typeof record) => Promise<unknown>,
      pick: (sql: string) => boolean = () => true
    ): Promise<string> => {
      statements.length = 0;
      await read(record);
      const sql = statements.find(pick);
      if (sql === undefined) throw new Error('the read issued no matching statement');
      return sql;
    };
    const reads: Record<string, string> = {
      liveItemRuns: await captured(query => liveItemRuns(query)),
      liveItemRunsOnItem: await captured(query => liveItemRuns(query, 'item0')),
      countedTrees: await captured(query => countedTrees(query)),
      admissionLiveRuns: liveAdmissionRunsSql(),
      wake: dueWorkflowContinuationsSql(),
      startHolders: startHoldersSql(),
    };

    // Every access to the run table goes through the primary key or an index that holds only
    // live runs or wake candidates. Other tables (q, h) and the recursive CTE are not runs. The
    // status index searched by status is bounded too where the only status term is
    // `liveRunCondition()`, whose equalities name live statuses; the wake query names its index.
    const runTable = /^(SCAN|SEARCH) (remote_agent_workflow_runs|w|p|r|l)\b/;
    const bounded =
      /USING (COVERING )?INDEX (idx_workflow_runs_(live|live_path|wake)\b|sqlite_autoindex_remote_agent_workflow_runs_1 \(id=\?\))/;
    const liveStatusSearch =
      /USING (COVERING )?INDEX idx_workflow_runs_status_started \(status=\?\)$/;
    const historyReads = (): string[] =>
      Object.entries(reads).flatMap(([name, sql]) =>
        (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[])
          .map(row => row.detail)
          .filter(
            detail =>
              runTable.test(detail) &&
              !bounded.test(detail) &&
              !(name !== 'wake' && liveStatusSearch.test(detail))
          )
          .map(detail => `${name}: ${detail}`)
      );
    expect(historyReads()).toEqual([]);

    // With statistics the planner weighs the status index differently; the plans must hold,
    // and the partial indexes must be as small as what they are for.
    const analyzed = new Database(path);
    try {
      analyzed.run('ANALYZE');
    } finally {
      analyzed.close();
    }
    expect(historyReads()).toEqual([]);
    const entries = (index: string): number =>
      Number(
        (
          raw_query(path, `SELECT stat FROM sqlite_stat1 WHERE idx = '${index}'`) as {
            stat: string;
          }[]
        )[0]?.stat.split(' ')[0]
      );
    expect(entries('idx_workflow_runs_live')).toBe(live.running + live.paused);
    expect(entries('idx_workflow_runs_live_path')).toBe(live.running + live.paused);
    expect(entries('idx_workflow_runs_wake')).toBe(live.paused + live.due);
  });
});

describe('checkout holder indexes', () => {
  /**
   * Every removal and start reads a checkout's holders, so the read must look each one up and
   * never walk runs, bindings or asks. SQLite uses an expression index only when the read spells
   * its expression the same way, so this also holds the two spellings together.
   */
  test('serve every lookup of the holder read', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const { sql } = checkoutHoldersQuery('env', { release: { kind: 'settled' } });
    const plan = (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[]).map(
      row => row.detail
    );
    for (const index of [
      'idx_workflow_runs_env',
      'idx_workflow_runs_owned_env',
      'idx_workflow_runs_handoff_from',
      'idx_start_binding_checkout_from',
    ]) {
      expect(plan.join('\n')).toContain(`USING INDEX ${index} (<expr>=?)`);
    }
    expect(plan.join('\n')).toContain(
      'idx_workflow_runs_codebase_path (codebase_id=? AND working_path=?)'
    );
    expect(plan.join('\n')).toContain(
      'idx_workflow_runs_asks_worktree (codebase_id=? AND <expr>=?)'
    );
    // What is left to scan are the statement's own small results, not tables.
    const scanned = plan.filter(detail => detail.startsWith('SCAN')).map(d => d.split(' ')[1]);
    expect(
      scanned.filter(
        name => !['CONSTANT', 'attached', 'claimants', 'base', 'o', 's', 'w', 'k'].includes(name)
      )
    ).toEqual([]);
  });
});

describe('item run index', () => {
  /** The WHERE of a partial index as it was created, whitespace collapsed. */
  const indexPredicate = (path: string, index: string): string | undefined =>
    (
      raw_query(
        path,
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = '${index}'`
      ) as {
        sql: string;
      }[]
    )[0]?.sql
      .replace(/\s+/g, ' ')
      .split(' WHERE ')[1];
  /** The ordered key columns of an index, as the planner sees them. */
  const keyColumns = (path: string, index: string): string[] =>
    (
      raw_query(path, `PRAGMA index_xinfo('${index}')`) as {
        seqno: number;
        name: string | null;
        key: number;
      }[]
    )
      .filter(row => row.key === 1)
      .sort((left, right) => left.seqno - right.seqno)
      .map(row => String(row.name));

  test('the indexes of the background passes hold no settled run', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    expect(indexPredicate(path, 'idx_workflow_runs_tracker_unsettled')).toBe(
      'item_id IS NOT NULL AND (tracker_settled_end IS NULL OR tracker_settled_end IS NOT completed_at)'
    );
    expect(indexPredicate(path, 'idx_workflow_runs_push_unsettled')).toBe(
      '(push_settled_end IS NULL OR push_settled_end IS NOT completed_at)'
    );
  });

  /**
   * The stopped-item read asks, for each candidate run, whether a later run of the same item is
   * still owed. With only `(item_id)` indexed it visited every run of that item and parsed each
   * one's metadata; the start time is what the comparison uses, so an index that carries it
   * answers from the key. Measured on a copy of a registry with 6 049 runs: 103 ms per pass
   * before, 37 ms after.
   */
  test('carries the item and its start time, and replaces the single-column index', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    expect(keyColumns(path, 'idx_workflow_runs_item_started')).toEqual(['item_id', 'started_at']);
    // One index, not two: `(item_id, started_at)` serves every seek `(item_id)` served.
    expect(raw_indexes(path)).not.toContain('idx_workflow_runs_item');

    const plan = (
      raw_query(path, `EXPLAIN QUERY PLAN ${stoppedItemRunsSql([])}`) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');
    // The read seeks the item's newest step, so neither the item's older runs nor the runs that
    // observe it cost anything; nothing reads the runs table whole. The
    // steps index is used only while the read states its predicate as the index does.
    expect(keyColumns(path, 'idx_workflow_runs_item_steps')).toEqual(['item_id', 'started_at']);
    // The index holds steps only: its predicate is the read's own step term, so an index that
    // let observing runs in would still be chosen and would read them all again.
    expect(indexPredicate(path, 'idx_workflow_runs_item_steps')).toBe(
      `item_id IS NOT NULL AND CASE WHEN json_valid(metadata) THEN ${sqliteDialect.jsonText('metadata', OBSERVES_ITEM_METADATA_KEY)} END IS NULL`
    );
    expect(plan).toContain('SEARCH l USING INDEX idx_workflow_runs_item_steps (item_id=?)');
    expect(plan).not.toMatch(/^SCAN r\b/m);
    expect(plan).not.toMatch(/^SCAN l\b/m);

    // Scoped to the runs and items a watch names, the read seeks the runs by key and each
    // item's last step through the steps index, whatever the history and however many are
    // named: an `IN` list beside the statuses lost to the status index at 20.
    for (const named of [1, 20, 2000]) {
      const ids = Array.from({ length: named }, (_, i) => `id-${String(i)}`);
      const scoped = (
        raw_query(
          path,
          `EXPLAIN QUERY PLAN ${stoppedItemRunsSql([], { runs: ids, items: ids })}`
        ) as { detail: string }[]
      )
        .map(row => row.detail)
        .join('\n');
      expect(scoped).toMatch(/^SEARCH r USING INDEX \S+ \(id=\?\)/m);
      expect(scoped).toContain('SEARCH l USING INDEX idx_workflow_runs_item_steps (item_id=?)');
      expect(scoped).not.toContain('idx_workflow_runs_status');
      expect(scoped).not.toMatch(/^SCAN (r|l)\b/m);
      // Both reads of failures take each item's open ones from the index that holds only those.
      const failures = (
        raw_query(
          path,
          `EXPLAIN QUERY PLAN ${runFailuresSql([], ['held'], { runs: ids, items: ids })}`
        ) as {
          detail: string;
        }[]
      )
        .map(row => row.detail)
        .join('\n');
      for (const read of [scoped, failures]) {
        expect(read).toContain('SEARCH f USING INDEX idx_workflow_runs_open_failures (item_id=?)');
        expect(read).not.toMatch(/^SCAN (f|r)\b/m);
      }
      // And each named run's timer takes its open ones from the index over those on no item.
      expect(failures).toContain(
        'SEARCH f USING INDEX idx_workflow_runs_open_failures_no_item (<expr>=? AND <expr>=?)'
      );
      expect(failures).not.toContain('idx_workflow_runs_status');
    }

    // The whole read of failures visits open failures only, and a timer's end its own.
    const wholeFailures = (
      raw_query(path, `EXPLAIN QUERY PLAN ${runFailuresSql([])}`) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');
    expect(wholeFailures).toContain('USING INDEX idx_workflow_runs_open_failures_no_item');
    expect(wholeFailures).toMatch(/USING INDEX idx_workflow_runs_open_failures(\s|$)/m);
    expect(wholeFailures).not.toContain('idx_workflow_runs_status');
    expect(wholeFailures).not.toMatch(/^SCAN r$/m);

    // Which items a change reaches is read from active links only: the database this fixture
    // made before the to-side index existed gains it, and each side seeks its partial index,
    // so ended links cost nothing.
    expect(indexPredicate(path, 'idx_item_links_active_to')).toBe('ended_at IS NULL');
    const links = (
      raw_query(path, `EXPLAIN QUERY PLAN ${listItemLinksSql({ active: true })}`) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');
    expect(links).toContain('SEARCH l USING INDEX idx_item_links_active (from_item_id=?)');
    expect(links).toContain('SEARCH l USING INDEX idx_item_links_active_to (to_item_id=?)');
    expect(links).not.toMatch(/^SCAN l\b/m);

    // One item's priority is read from its own ancestors, not from every priority row.
    const priority = (
      raw_query(path, `EXPLAIN QUERY PLAN ${itemPrioritySql()}`) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');
    expect(priority).toMatch(/SEARCH p USING \S* ?INDEX \S+ \(item_id=\?\)/);
    expect(priority).not.toMatch(/SCAN p\b/);
    expect(priority).not.toContain('SCAN remote_agent_item_priorities');
    expect(priority).not.toMatch(/SCAN l\b/);
    // The walk up reads active links only, so an item's ended links cost it nothing.
    expect(priority).toContain('SEARCH l USING INDEX idx_item_links_active (from_item_id=?)');
  });
});

test('an upgrade ends the failures the earlier rule had closed for good, once', async () => {
  const path = await upgradeFixturePath();
  const raw = new Database(path);
  try {
    raw.exec(
      readFileSync(join(import.meta.dir, '../fixtures/sqlite-vintages/v0.21.0.sql'), 'utf8')
    );
    await expectOpenFailuresUpgrade({
      query: async sql => raw.query(sql).all() as Record<string, unknown>[],
      upgrade: async () => {
        // Another build's fingerprint makes the open apply every step again.
        if (raw_indexes(path).includes('idx_workflow_runs_open_failures'))
          raw.run("UPDATE remote_agent_schema_version SET schema_fingerprint = 'other'");
        await new SqliteAdapter(path).close();
        expect(raw_indexes(path)).toContain('idx_workflow_runs_open_failures');
        expect(raw_indexes(path)).toContain('idx_workflow_runs_open_failures_no_item');
      },
    });
  } finally {
    raw.close();
  }
});

test('an upgrade gives a subscribed browser the time it takes questions from, once', async () => {
  const path = await upgradeFixturePath();
  const raw = new Database(path);
  try {
    raw.exec(
      readFileSync(join(import.meta.dir, '../fixtures/sqlite-vintages/v0.21.0.sql'), 'utf8')
    );
    raw.run("INSERT INTO remote_agent_users (id) VALUES ('user')");
    raw.run(`INSERT INTO remote_agent_web_push_subscriptions
      (id, user_id, endpoint, p256dh, auth, created_at)
      VALUES ('one', 'user', 'https://push.example/one', 'k', 'a', '2026-01-01 00:00:00')`);
    const before = Date.now();
    await new SqliteAdapter(path).close();
    const since = () =>
      raw.query('SELECT asks_since FROM remote_agent_web_push_subscriptions').get() as {
        asks_since: string;
      };
    const first = since();
    expect(Date.parse(first.asks_since)).toBeGreaterThanOrEqual(before);
    // Another build's fingerprint makes the open apply every step again.
    raw.run("UPDATE remote_agent_schema_version SET schema_fingerprint = 'other'");
    await new SqliteAdapter(path).close();
    expect(since()).toEqual(first);
  } finally {
    raw.close();
  }
});

test('a run on an item whose metadata does not parse leaves the item indexes to be created', async () => {
  const path = await upgradeFixturePath();
  await new SqliteAdapter(path).close();
  const raw = new Database(path);
  try {
    raw.run('DROP INDEX idx_workflow_runs_item_steps');
    raw.run('DROP INDEX idx_workflow_runs_open_failures');
    raw.run(
      "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, item_id, metadata) VALUES ('malformed', 'conversation', 'wf', '', 'failed', 'item', '{not json')"
    );
  } finally {
    raw.close();
  }
  await new SqliteAdapter(path).close();
  expect(raw_indexes(path)).toContain('idx_workflow_runs_item_steps');
  expect(raw_indexes(path)).toContain('idx_workflow_runs_open_failures');
});

describe('start ledger indexes', () => {
  /** The ordered key columns of an index, as the planner sees them (`PRAGMA index_xinfo`). */
  const keyColumns = (path: string, index: string): string[] => {
    const rows = raw_query(path, `PRAGMA index_xinfo('${index}')`) as {
      seqno: number;
      name: string | null;
      key: number;
    }[];
    return rows
      .filter(row => row.key === 1)
      .sort((left, right) => left.seqno - right.seqno)
      .map(row => String(row.name));
  };

  /**
   * The start ledger's three reads belong to the hold commands and the item readers: the bindings
   * being prepared, the held starts and the refusals. Each asks for a preparation status and names
   * no host, so `idx_start_binding_preparation` — which leads with host_id — cannot serve them, and
   * each read was a full scan of the table.
   */
  test('are created on an existing database and serve the ledger reads', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP INDEX idx_start_binding_status_updated');
      raw.run('DROP INDEX IF EXISTS idx_start_receipts_retries_receipt_id');
      raw.run('DROP INDEX IF EXISTS idx_start_binding_status_created');
    } finally {
      raw.close();
    }
    expect(raw_indexes(path)).not.toContain('idx_start_binding_status_updated');

    // The digest covers createSchema's source and the migration steps, so reopening converges
    // the index on a database that predates it.
    await new SqliteAdapter(path).close();

    expect(raw_indexes(path)).toContain('idx_start_binding_status_updated');
    // One index, not two: the held starts merge two statuses and sort either way, so an index
    // on created_at would be write cost on a hot table for no read.
    expect(raw_indexes(path)).not.toContain('idx_start_binding_status_created');
    // Read from the planner, not from the DDL text: a harmless reformat of the statement must
    // not turn this into a different test, and the order of the keys is the point.
    expect(keyColumns(path, 'idx_start_binding_status_updated')).toEqual([
      'preparation_status',
      'updated_at',
      'binding_id',
    ]);

    const plan = (sql: string): string =>
      (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[])
        .map(row => row.detail)
        .join('\n');
    for (const sql of [receiptBindingsSql, refusedStartBindingsSql([])]) {
      expect(plan(sql)).toContain(
        'SEARCH rr USING INDEX idx_start_receipts_retries_receipt_id (retries_receipt_id=?)'
      );
    }
    for (const sql of [preparingBindingsSql([]), refusedStartBindingsSql([])]) {
      expect(plan(sql)).toContain(
        'USING INDEX idx_start_binding_status_updated (preparation_status=?)'
      );
      // Single status, then updated_at then binding_id: the whole read comes back in order, and
      // a tie-breaker indexed in the wrong direction shows up here as a "RIGHT PART" sort.
      expect(plan(sql)).not.toMatch(/USE TEMP B-TREE/);
      expect(plan(sql)).not.toMatch(/^SCAN b\b/m);
    }
    // The held starts ask for two statuses, so their rows are merged and sorted; the seek is
    // what leaves the scan, and this index is the one that serves it. Its statuses are bound,
    // and the plan does not depend on their values.
    const held = plan(heldStartsQuery().sql);
    expect(held).toContain('USING INDEX idx_start_binding_status_updated (preparation_status=?)');
    expect(held).toContain('USE TEMP B-TREE FOR ORDER BY');
    expect(held).not.toMatch(/^SCAN b\b/m);
    expect(plan(withdrawnBindingsSql)).toContain('USING INDEX idx_start_binding_withdrawn');
  });

  test('return every ledger read in the order its statement promises', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run(`INSERT INTO remote_agent_start_receipts
                 (id, source_instance_id, content_digest, received_at, outcome, item_key)
               VALUES ('r1', 'source', 'digest', '2026-01-01T00:00:00Z', 'matched', 'item-1')`);
      // Every guarantee the reads make is broken by one row here: a wrong sort column answers a
      // different order, and a missing or reversed tie-breaker falls back to insertion order, so
      // each read's rows are inserted in an order the read must not return. The held rows sort by
      // `created_at, binding_id` while their `updated_at` runs the other way; the preparing and
      // refused rows sort by `updated_at, binding_id`.
      for (const [binding, status, created, updated, refusal] of [
        // Preparing: `c` is the oldest update, `a` and `b` tie and are broken by binding id.
        ['b', 'preparing', '2026-01-01T00:00:02Z', '2026-01-01T00:00:02Z', null],
        ['a', 'preparing', '2026-01-01T00:00:01Z', '2026-01-01T00:00:02Z', null],
        ['c', 'preparing', '2026-01-01T00:00:03Z', '2026-01-01T00:00:01Z', null],
        // Held: both statuses the read asks for, oldest created first, one tie on it.
        ['h1', 'pending', '2026-01-01T00:00:09Z', '2026-01-01T00:00:01Z', null],
        ['h4', 'pending', '2026-01-01T00:00:05Z', '2026-01-01T00:00:09Z', null],
        ['h3', 'pending', '2026-01-01T00:00:07Z', '2026-01-01T00:00:02Z', null],
        ['h2', 'failed', '2026-01-01T00:00:07Z', '2026-01-01T00:00:08Z', null],
        // Refused: one status, ordered by update, one tie on it.
        ['x2', 'rejected', '2026-01-01T00:00:02Z', '2026-01-01T00:00:06Z', '{"reason":"two"}'],
        ['x1', 'rejected', '2026-01-01T00:00:01Z', '2026-01-01T00:00:06Z', '{"reason":"one"}'],
        ['x3', 'rejected', '2026-01-01T00:00:03Z', '2026-01-01T00:00:02Z', '{"reason":"three"}'],
      ] as const)
        raw.run(
          `INSERT INTO remote_agent_start_receipt_bindings
             (receipt_id, binding_id, host_id, preparation_status, preparation_owner, refusal,
              created_at, updated_at)
           VALUES ('r1', ?, 'host', ?, ?, ?, ?, ?)`,
          [binding, status, status === 'preparing' ? 'owner' : null, refusal, created, updated]
        );
      const read = (sql: string, params: string[] = []): string[] =>
        (raw.query(sql).all(...params) as { binding_id: string }[]).map(row => row.binding_id);
      const held = heldStartsQuery();
      expect(read(preparingBindingsSql([]))).toEqual(['c', 'a', 'b']);
      expect(read(held.sql, held.params)).toEqual(['h4', 'h2', 'h3', 'h1']);
      expect(read(refusedStartBindingsSql([]))).toEqual(['x3', 'x1', 'x2']);
    } finally {
      raw.close();
    }
  });
});

describe("one item's read of the attention queue", () => {
  test.each(['fresh', 'upgraded'])(
    'is answered from the indexes on its item and runs, on a %s database',
    async database => {
      const path = await upgradeFixturePath();
      await new SqliteAdapter(path).close();
      if (database === 'upgraded') {
        const raw = new Database(path);
        try {
          for (const index of new Set(itemScopedReads().flatMap(({ seeks }) => Object.keys(seeks))))
            raw.run(`DROP INDEX ${index}`);
        } finally {
          raw.close();
        }
        await new SqliteAdapter(path).close();
      }
      for (const { sql, seeks } of itemScopedReads()) {
        const plan = (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[])
          .map(row => row.detail)
          .join('\n');
        for (const [index, column] of Object.entries(seeks))
          expect(plan).toContain(`USING INDEX ${index} (${column}=?`);
        // Nothing of the install is walked: no status index, and no table read whole.
        expect(plan).not.toMatch(/\((preparation_)?status=\?/);
        expect(plan).not.toMatch(/^SCAN (?!k\b|scoped\b)/m);
      }
    }
  );
});

describe('item start indexes', () => {
  test('are created on an existing database and serve the item reads', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP INDEX idx_resource_start_item');
      raw.run('DROP INDEX idx_resource_start_receipt');
    } finally {
      raw.close();
    }

    await new SqliteAdapter(path).close();

    const plan = (sql: string): string =>
      (raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[])
        .map(row => row.detail)
        .join('\n');
    expect(plan(skippedItemStartsSql)).toContain(
      'USING INDEX idx_resource_start_item (item_id=? AND status=?)'
    );
    expect(plan(queuedItemStartsSql())).toContain(
      'USING INDEX idx_resource_start_item (item_id=? AND status=?)'
    );
    expect(plan(receiptBindingsSql)).toContain(
      'USING INDEX idx_resource_start_receipt (receipt_id=? AND binding_id=?)'
    );
  });
});
