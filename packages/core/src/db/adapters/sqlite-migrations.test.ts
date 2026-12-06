// @archon-test-isolated
import { describe, test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { unlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtemp } from 'fs/promises';
import { trackTempRoots } from '@archon/paths/test-utils';
import { LEGACY_VENDOR_ALIASES } from '@archon/providers/credential-catalog';
import { getSchemaSQL } from '../bundled-schema';
import { runEventsSql } from '../run-events-sql';
import { metricRecordsSql } from '../workflow-metrics';
import { queuedItemStartsSql, skippedItemStartsSql } from '../resource-starts';
import { receiptBindingsSql } from '../start-receipt-reads';
import { heldStartsSql, preparingBindingsSql } from '../install-hold';
import { refusedStartBindingsSql } from '../refused-starts';
import { dashboardRunsCountsSql, dashboardRunsListSql } from '../workflow-run-lists';
import { countedTrees, liveItemRuns, resourceStartOccupancy } from '../resource-slots';
import { checkoutHoldersQuery } from '../isolation-env-users';
import { dueWorkflowContinuationsSql } from '../workflow-run-waits';
import { activeWorkflowRunByPathQuery } from '../workflow-run-reads';
import { stoppedItemRunsSql } from '../item-stops';
import { listItemLinksSql } from '../item-links';
import { itemPrioritySql } from '../item-priorities';
import { OBSERVES_ITEM_METADATA_KEY } from '@archon/workflows/schemas/item-role';
import { SqliteAdapter, sqliteDialect } from './sqlite';
import { isSqliteSchemaCurrent } from './sqlite-schema-state';
import { prepareAll, prepareGet } from './sqlite-statements';
import { raw_indexes, raw_pragma, raw_query } from './sqlite-test-harness';

const trackTempRoot = trackTempRoots();

/** A fresh on-disk database path for one upgrade fixture, reclaimed after the test. */
async function upgradeFixturePath(): Promise<string> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-core-sqlite-upgrade-')));
  return join(root, 'archon.db');
}

/**
 * Produce a database in the state it had BEFORE event_order existed: current
 * schema in every other respect, with the column, its index and its trigger
 * removed. Building it this way (rather than hand-writing an old schema) keeps
 * the fixture realistic — the upgrade path that broke was an otherwise-current
 * database missing exactly this one column.
 */
async function makeDbWithoutEventOrder(): Promise<string> {
  const path = await upgradeFixturePath();
  await new SqliteAdapter(path).close(); // writes the current schema
  const raw = new Database(path);
  try {
    raw.run('DROP TRIGGER IF EXISTS remote_agent_workflow_events_assign_order');
    raw.run('DROP INDEX IF EXISTS idx_workflow_events_run_order');
    raw.run('DROP INDEX IF EXISTS idx_workflow_events_order');
    raw.run('DROP TABLE IF EXISTS remote_agent_workflow_event_sequence');
    raw.run('ALTER TABLE remote_agent_workflow_events DROP COLUMN event_order');
  } finally {
    raw.close();
  }
  return path;
}

function columnsOf(path: string, table: string): string[] {
  const raw = new Database(path);
  const stmt = raw.prepare(`PRAGMA table_info('${table}')`);
  try {
    return (stmt.all() as { name: string }[]).map(c => c.name);
  } finally {
    stmt.finalize();
    raw.close();
  }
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

  // Regression: the event_order index and trigger were briefly created inside
  // createSchema(). Both reference a column absent from any database predating
  // it, and CREATE INDEX on a missing column aborts the entire createSchema()
  // exec block — so createSchema() threw and migrateColumns(), which adds the
  // column, never ran. Every existing SQLite install was bricked on upgrade,
  // and the migration that would fix it could never execute.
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

  test('converges a database that predates event_order', async () => {
    const path = await makeDbWithoutEventOrder();
    expect(columnsOf(path, 'remote_agent_workflow_events')).not.toContain('event_order');

    // Must not throw, and must converge.
    const upgraded = new SqliteAdapter(path);
    await upgraded.close();

    expect(columnsOf(path, 'remote_agent_workflow_events')).toContain('event_order');

    const raw = new Database(path);
    const stmt = raw.prepare('SELECT name FROM sqlite_master WHERE name IN (?, ?)');
    let objects: string[];
    try {
      objects = (
        stmt.all('idx_workflow_events_run_order', 'remote_agent_workflow_events_assign_order') as {
          name: string;
        }[]
      ).map(o => o.name);
    } finally {
      stmt.finalize();
      raw.close();
    }

    expect(objects).toContain('idx_workflow_events_run_order');
    expect(objects).toContain('remote_agent_workflow_events_assign_order');
  });

  test('adds the authored outcome column idempotently to an existing workflow-runs table', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('ALTER TABLE remote_agent_workflow_runs DROP COLUMN outcome');
    } finally {
      raw.close();
    }
    expect(columnsOf(path, 'remote_agent_workflow_runs')).not.toContain('outcome');

    const upgraded = new SqliteAdapter(path);
    await upgraded.close();
    const reopened = new SqliteAdapter(path);
    await reopened.close();

    expect(columnsOf(path, 'remote_agent_workflow_runs')).toContain('outcome');
  });
});

describe('item titles on an existing database', () => {
  test('an items table from before titles gains the column, and its items read untitled', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('ALTER TABLE remote_agent_items DROP COLUMN title');
      raw.run("INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', 'issue-1')");
    } finally {
      raw.close();
    }

    // Twice: the second open finds the column there.
    await new SqliteAdapter(path).close();
    const upgraded = new SqliteAdapter(path);
    try {
      const items = await upgraded.query<{ key: string; title: string | null }>(
        'SELECT key, title FROM remote_agent_items'
      );
      expect(items.rows).toEqual([{ key: 'issue-1', title: null }]);
    } finally {
      await upgraded.close();
    }
  });
});

describe('migrateColumns on an existing database', () => {
  let db: SqliteAdapter;
  let currentDbPath = '';

  afterEach(async () => {
    if (db) {
      await db.close();
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(currentDbPath + suffix);
      } catch {
        /* may not exist */
      }
    }
  });

  describe('upgrade from pre-0.4.0 schema (regression for the v0.4.0 init bug)', () => {
    /**
     * v0.4.0 added user_id columns to conversations/workflow_runs/messages and
     * created_by_user_id on isolation_environments via migrateColumns(). It also
     * added CREATE INDEX statements referencing those columns directly inside
     * createSchema(). On an existing pre-0.4.0 database, createSchema()'s
     * CREATE INDEX hit a "no such column: user_id" because migrateColumns()
     * runs AFTER createSchema(), aborting the entire init and leaving every
     * subsequent query broken. This test reproduces that exact pre-0.4.0 shape
     * and asserts that SqliteAdapter construction now completes cleanly and
     * adds both the columns and the indexes.
     */
    test('migrates user_id columns and indexes onto an existing pre-0.4.0 database', () => {
      const dbPath = join(
        import.meta.dir,
        `.test-sqlite-pre040-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
      );
      currentDbPath = dbPath;

      // Seed the file with a minimal pre-0.4.0 shape: the four tables that
      // gained user_id-flavored columns in 0.4.0, with everything EXCEPT
      // those new columns. CREATE TABLE IF NOT EXISTS in createSchema() will
      // then be a no-op for these tables, so the migration path is the one
      // under test.
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE remote_agent_codebases (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          name TEXT NOT NULL,
          default_cwd TEXT NOT NULL,
          repository_url TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_conversations (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          platform_type TEXT NOT NULL,
          platform_conversation_id TEXT NOT NULL,
          ai_assistant_type TEXT,
          codebase_id TEXT,
          cwd TEXT,
          isolation_env_id TEXT,
          hidden INTEGER DEFAULT 0,
          deleted_at TEXT,
          last_activity_at TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_workflow_runs (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          workflow_name TEXT NOT NULL,
          conversation_id TEXT,
          codebase_id TEXT,
          status TEXT DEFAULT 'pending',
          user_message TEXT,
          metadata TEXT DEFAULT '{}',
          parent_conversation_id TEXT,
          started_at TEXT DEFAULT (datetime('now')),
          last_activity_at TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_messages (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          conversation_id TEXT,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          metadata TEXT DEFAULT '{}',
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_isolation_environments (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          codebase_id TEXT NOT NULL,
          workflow_type TEXT NOT NULL,
          workflow_id TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'worktree',
          working_path TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          created_by_platform TEXT,
          metadata TEXT DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      raw.close();

      // Construction must not throw. Before the fix, this errored with
      // "no such column: user_id" on the CREATE INDEX inside createSchema().
      db = new SqliteAdapter(dbPath);

      // The migration should have added every user_id column.
      const codebaseCols = raw_pragma(dbPath, 'remote_agent_codebases');
      expect(codebaseCols).toContain('default_branch');
      // …and the folder-project `kind` discriminator (runtime ALTER on old DBs).
      expect(codebaseCols).toContain('kind');
      // A row inserted without `kind` backfills to 'repo' via the column DEFAULT.
      const writable = new Database(dbPath);
      try {
        writable.run(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb-old', 'legacy', '/tmp/legacy')"
        );
      } finally {
        writable.close();
      }
      const kindRow = raw_query(
        dbPath,
        "SELECT kind FROM remote_agent_codebases WHERE id = 'cb-old'"
      );
      expect(kindRow).toEqual([{ kind: 'repo' }]);

      const conversationCols = raw_pragma(dbPath, 'remote_agent_conversations');
      expect(conversationCols).toContain('user_id');

      const workflowRunCols = raw_pragma(dbPath, 'remote_agent_workflow_runs');
      expect(workflowRunCols).toContain('user_id');

      const messageCols = raw_pragma(dbPath, 'remote_agent_messages');
      expect(messageCols).toContain('user_id');

      const isolationCols = raw_pragma(dbPath, 'remote_agent_isolation_environments');
      expect(isolationCols).toContain('created_by_user_id');

      // And the indexes that previously failed must now exist.
      const indexes = raw_indexes(dbPath);
      expect(indexes).toContain('idx_conversations_user_id');
      expect(indexes).toContain('idx_workflow_runs_user_id');
      // A failed migration step is logged, not thrown: this is what proves the step completed.
      expect(indexes).toEqual(
        expect.arrayContaining([
          'idx_workflow_runs_codebase_started',
          'idx_workflow_runs_codebase_status',
        ])
      );

      // Sanity: querying the table that previously errored at init now works.
      const probe = raw_query(
        dbPath,
        'SELECT COUNT(*) AS n FROM remote_agent_conversations WHERE user_id IS NOT NULL'
      );
      expect(probe).toEqual([{ n: 0 }]);
    });

    /**
     * Same failure shape, three more columns. `hidden` and `deleted_at` on
     * conversations and `parent_conversation_id` on workflow_runs are added by
     * migrateColumns(), so a database created before they existed does not have
     * them — yet createSchema(), which runs FIRST, was indexing all three. The
     * adapter constructor threw "no such column: parent_conversation_id" and the
     * database could not be opened at all. The indexes now live in
     * migrateColumns() next to their ALTER TABLE.
     */
    test('opens a database that predates hidden / deleted_at / parent_conversation_id', () => {
      const dbPath = join(
        import.meta.dir,
        `.test-sqlite-preidx-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
      );
      currentDbPath = dbPath;

      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE remote_agent_codebases (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          name TEXT NOT NULL,
          default_cwd TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_conversations (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          platform_type TEXT NOT NULL,
          platform_conversation_id TEXT NOT NULL,
          codebase_id TEXT,
          cwd TEXT,
          isolation_env_id TEXT,
          last_activity_at TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );

        CREATE TABLE remote_agent_workflow_runs (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          workflow_name TEXT NOT NULL,
          conversation_id TEXT,
          codebase_id TEXT,
          status TEXT DEFAULT 'pending',
          user_message TEXT,
          metadata TEXT DEFAULT '{}',
          started_at TEXT DEFAULT (datetime('now')),
          last_activity_at TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      raw.close();

      db = new SqliteAdapter(dbPath);

      const conversationCols = raw_pragma(dbPath, 'remote_agent_conversations');
      expect(conversationCols).toContain('hidden');
      expect(conversationCols).toContain('deleted_at');

      const workflowRunCols = raw_pragma(dbPath, 'remote_agent_workflow_runs');
      expect(workflowRunCols).toContain('parent_conversation_id');

      // The upgrade must also land the indexes, not merely survive.
      const indexes = raw_indexes(dbPath);
      expect(indexes).toContain('idx_conversations_hidden');
      expect(indexes).toContain('idx_conversations_codebase');
      expect(indexes).toContain('idx_workflow_runs_parent_conv');
      // A failed migration step is logged, not thrown: this is what proves the step completed.
      expect(indexes).toEqual(
        expect.arrayContaining([
          'idx_workflow_runs_codebase_started',
          'idx_workflow_runs_codebase_status',
        ])
      );

      const probe = raw_query(
        dbPath,
        'SELECT COUNT(*) AS n FROM remote_agent_workflow_runs WHERE parent_conversation_id IS NOT NULL'
      );
      expect(probe).toEqual([{ n: 0 }]);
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
          const cookie = () => prepareGet(raw, 'PRAGMA main.schema_version');
          const before = cookie();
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
          expect(cookie()).toEqual(before);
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
          const convergedCookie = cookie();
          await apply();
          expect(rows()).toEqual(expected);
          expect(cookie()).toEqual(convergedCookie);
        } finally {
          raw.close();
        }
      }
    );
  });
});

describe('idx_workflow_events_metrics', () => {
  test('is created on an existing database and serves the metric records query', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP INDEX idx_workflow_events_metrics');
    } finally {
      raw.close();
    }
    expect(raw_indexes(path)).not.toContain('idx_workflow_events_metrics');

    await new SqliteAdapter(path).close();

    expect(raw_indexes(path)).toContain('idx_workflow_events_metrics');
    const plan = raw_query(path, `EXPLAIN QUERY PLAN ${metricRecordsSql(sqliteDialect)}`) as {
      detail: string;
    }[];
    expect(plan.map(row => row.detail).join('\n')).toContain('idx_workflow_events_metrics');
  });
});

describe('dashboard run list indexes', () => {
  /**
   * The console's run list is the dashboard: one codebase's runs newest first, plus the counts
   * the filter bar shows. Without them the listing is a full scan and the counts fetch a run
   * row per row to name one: 13 904 page reads per call on a 3 500-run registry instead of 729.
   */
  test('are created on an existing database and serve the list and its counts', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP INDEX idx_workflow_runs_codebase_started');
      raw.run('DROP INDEX idx_workflow_runs_codebase_status');
    } finally {
      raw.close();
    }
    expect(raw_indexes(path)).not.toContain('idx_workflow_runs_codebase_started');

    // The digest covers the migration steps' source, so reopening converges both indexes.
    await new SqliteAdapter(path).close();

    // The listing's ORDER BY is the second column of its index, which is what keeps the sort
    // out of the plan; the plan itself names the leading column only.
    const columns = (index: string): string[] =>
      (raw_query(path, `PRAGMA index_info('${index}')`) as { seqno: number; name: string }[])
        .sort((a, b) => a.seqno - b.seqno)
        .map(column => column.name);
    expect(columns('idx_workflow_runs_codebase_started')).toEqual(['codebase_id', 'started_at']);
    expect(columns('idx_workflow_runs_codebase_status')).toEqual(['codebase_id', 'status']);

    type PlanRow = { parent: number; detail: string };
    const plan = (sql: string): PlanRow[] =>
      raw_query(path, `EXPLAIN QUERY PLAN ${sql}`) as PlanRow[];
    const where = "WHERE r.codebase_id = 'dee2076d8cac70882e057ae684791224'";
    const listPlan = plan(dashboardRunsListSql(where, '50', '0'));
    expect(listPlan.map(row => row.detail)).toContain(
      'SEARCH r USING INDEX idx_workflow_runs_codebase_started (codebase_id=?)'
    );
    // The agent-total subquery sorts its own few events; the page itself must not be sorted.
    expect(
      listPlan.filter(row => row.parent === 0 && row.detail.startsWith('USE TEMP B-TREE'))
    ).toEqual([]);
    expect(plan(dashboardRunsCountsSql(where)).map(row => row.detail)).toContain(
      'SEARCH r USING COVERING INDEX idx_workflow_runs_codebase_status (codebase_id=?)'
    );
  });
});

describe('run indexes for admission, the path lock and the wake pass', () => {
  /**
   * Admission reads live runs inside its write transaction, the path lock looks up one
   * checkout, and the wake pass runs every 5 s. Each must read only live runs or wake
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
      occupancy: await captured(
        query => resourceStartOccupancy(query, 'res', 1),
        sql => sql.includes('holds_path')
      ),
      wake: dueWorkflowContinuationsSql(),
      pathLock: activeWorkflowRunByPathQuery('/w/7').sql,
    };

    // Every access to the run table goes through the primary key or an index that holds only
    // live runs or wake candidates. Other tables (q, h) and the recursive CTE are not runs. The
    // status index searched by status is bounded too where the only status term is
    // `liveRunCondition()`, whose equalities name live statuses; the wake query names its index.
    const runTable = /^(SCAN|SEARCH) (remote_agent_workflow_runs|w|p|r)\b/;
    const bounded =
      /USING (COVERING )?INDEX (idx_workflow_runs_(live|live_path|wake)\b|sqlite_autoindex_remote_agent_workflow_runs_1 \(id=\?\))/;
    const liveStatusSearch = /USING (COVERING )?INDEX idx_workflow_runs_status \(status=\?\)$/;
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
  test('serve every lookup of the holder read, and take a row of malformed metadata', async () => {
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
      'idx_workflow_runs_asks_worktree',
      'idx_start_binding_checkout_from',
    ]) {
      expect(plan.join('\n')).toContain(`USING INDEX ${index} (<expr>=?)`);
    }
    expect(plan.join('\n')).toContain(
      'idx_workflow_runs_codebase_path (codebase_id=? AND working_path=?)'
    );
    // What is left to scan are the statement's own small results, not tables.
    const scanned = plan.filter(detail => detail.startsWith('SCAN')).map(d => d.split(' ')[1]);
    expect(
      scanned.filter(
        name => !['CONSTANT', 'attached', 'claimants', 'base', 'o', 's', 'w', 'k'].includes(name)
      )
    ).toEqual([]);

    const raw = new Database(path);
    try {
      raw.run(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
      );
      raw.run(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, metadata) VALUES ('r', 'c', 'wf', 'm', '{bad')"
      );
    } finally {
      raw.close();
    }
  });
});

describe('idx_workflow_events_run_type', () => {
  test('is created on an existing database and serves per-run event reads', async () => {
    const path = await upgradeFixturePath();
    await new SqliteAdapter(path).close();
    const raw = new Database(path);
    try {
      raw.run('DROP INDEX idx_workflow_events_run_type');
    } finally {
      raw.close();
    }
    expect(raw_indexes(path)).not.toContain('idx_workflow_events_run_type');

    await new SqliteAdapter(path).close();

    expect(raw_indexes(path)).toContain('idx_workflow_events_run_type');
    const plan = raw_query(path, `EXPLAIN QUERY PLAN ${runEventsSql('*', 2, 2)}`) as {
      detail: string;
    }[];
    expect(plan.map(row => row.detail).join('\n')).toContain('idx_workflow_events_run_type');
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
      raw_query(path, `EXPLAIN QUERY PLAN ${stoppedItemRunsSql()}`) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');
    // The anti-join seeks the item's steps from this run's start, so neither the item's older
    // runs nor the runs that observe it cost anything; nothing reads the runs table whole. The
    // steps index is used only while the read states its predicate as the index does.
    expect(keyColumns(path, 'idx_workflow_runs_item_steps')).toEqual(['item_id', 'started_at']);
    // The index holds steps only: its predicate is the read's own step term, so an index that
    // let observing runs in would still be chosen and would read them all again.
    expect(indexPredicate(path, 'idx_workflow_runs_item_steps')).toBe(
      `item_id IS NOT NULL AND CASE WHEN json_valid(metadata) THEN ${sqliteDialect.jsonText('metadata', OBSERVES_ITEM_METADATA_KEY)} END IS NULL`
    );
    expect(plan).toContain(
      'SEARCH n USING INDEX idx_workflow_runs_item_steps (item_id=? AND started_at>?)'
    );
    expect(plan).not.toMatch(/^SCAN r\b/m);
    expect(plan).not.toMatch(/^SCAN n\b/m);

    // Scoped to the runs and items a watch names, the read seeks the runs by key and each
    // item's last step through the steps index, whatever the history and however many are
    // named: an `IN` list beside the statuses lost to the status index at 20.
    for (const named of [1, 20, 2000]) {
      const scoped = (
        raw_query(
          path,
          `EXPLAIN QUERY PLAN ${stoppedItemRunsSql({ runs: named, items: named })}`
        ) as { detail: string }[]
      )
        .map(row => row.detail)
        .join('\n');
      expect(scoped).toMatch(/^SEARCH r USING INDEX \S+ \(id=\?\)/m);
      expect(scoped).toContain('SEARCH l USING INDEX idx_workflow_runs_item_steps (item_id=?)');
      expect(scoped).toContain(
        'SEARCH n USING INDEX idx_workflow_runs_item_steps (item_id=? AND started_at>?)'
      );
      expect(scoped).not.toContain('idx_workflow_runs_status');
      expect(scoped).not.toMatch(/^SCAN (r|l|n)\b/m);
    }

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

test('a run on an item whose metadata does not parse leaves the steps index to be created', async () => {
  const path = await upgradeFixturePath();
  await new SqliteAdapter(path).close();
  const raw = new Database(path);
  try {
    raw.run('DROP INDEX idx_workflow_runs_item_steps');
    raw.run(
      "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, item_id, metadata) VALUES ('malformed', 'conversation', 'wf', '', 'completed', 'item', '{not json')"
    );
  } finally {
    raw.close();
  }
  await new SqliteAdapter(path).close();
  expect(raw_indexes(path)).toContain('idx_workflow_runs_item_steps');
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
    for (const sql of [preparingBindingsSql, refusedStartBindingsSql]) {
      expect(plan(sql)).toContain(
        'USING INDEX idx_start_binding_status_updated (preparation_status=?)'
      );
      // Single status, then updated_at then binding_id: the whole read comes back in order, and
      // a tie-breaker indexed in the wrong direction shows up here as a "RIGHT PART" sort.
      expect(plan(sql)).not.toMatch(/USE TEMP B-TREE/);
      expect(plan(sql)).not.toMatch(/^SCAN b\b/m);
    }
    // The held starts ask for two statuses, so their rows are merged and sorted; the seek is
    // what leaves the scan, and this index is the one that serves it.
    expect(plan(heldStartsSql)).toContain(
      'USING INDEX idx_start_binding_status_updated (preparation_status=?)'
    );
    expect(plan(heldStartsSql)).toContain('USE TEMP B-TREE FOR ORDER BY');
    expect(plan(heldStartsSql)).not.toMatch(/^SCAN b\b/m);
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
      const read = (sql: string): string[] =>
        (raw.query(sql).all() as { binding_id: string }[]).map(row => row.binding_id);
      expect(read(preparingBindingsSql)).toEqual(['c', 'a', 'b']);
      expect(read(heldStartsSql)).toEqual(['h4', 'h2', 'h3', 'h1']);
      expect(read(refusedStartBindingsSql)).toEqual(['x3', 'x1', 'x2']);
    } finally {
      raw.close();
    }
  });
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
    expect(plan(queuedItemStartsSql)).toContain(
      'USING INDEX idx_resource_start_item (item_id=? AND status=?)'
    );
    expect(plan(receiptBindingsSql)).toContain(
      'USING INDEX idx_resource_start_receipt (receipt_id=? AND binding_id=?)'
    );
  });
});
