import {
  type ParityDifference,
  postgresSchemaShape,
  readBalancedParens,
  schemaDifferences,
  sqliteSchemaShape,
  stripSqlComments,
} from '../sqlite-schema-test-helpers';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  resourceStartOverlapSchema,
  resourceStartRequestStatusSchema,
  sourceReceiptOutcomeSchema,
  startBindingPreparationStatusSchema,
} from '@archon/workflows/schemas/resource-start';
import { SqliteAdapter } from '../sqlite';
import { PAGE_CACHE_KIB } from '../sqlite-connection';
import { getSchemaSQL } from '../../bundled-schema';
import { APP_VERSION, readSchemaVersion } from '../../schema-version';
import { webPushSubscriptionRowSchema } from '../../../schemas/web-push';
import { Database, SQLiteError } from 'bun:sqlite';
import { unlinkSync } from 'fs';
import { join } from 'path';
import { raw_indexes, raw_pragma, raw_query } from '../sqlite-test-harness';
import { resolve } from 'node:path';
import type { setupSqliteTests } from './sqlite-fixtures';

export function registerFailureLoggingTests(shared: ReturnType<typeof setupSqliteTests>) {
  describe('SqliteAdapter failure logging', () => {
    test.each(['query', 'transaction'] as const)(
      'keeps diagnostics without bound values for a failing %s insert',
      async mode => {
        const path = await shared.upgradeFixturePath();
        const db = new SqliteAdapter(path);
        const sql =
          'INSERT INTO remote_agent_messages (conversation_id, role, content) VALUES ($1, $2, $3)';
        const secret = 'recognizable-private-message-3809';
        const output = spyOn(process.stdout, 'write').mockImplementation(() => true);
        let failure: unknown;
        let lines: string[];
        try {
          const insert = (query: SqliteAdapter['query']) =>
            query(sql, ['missing-conversation', 'user', secret]);
          failure = await (mode === 'query'
            ? insert(db.query.bind(db))
            : db.withTransaction(insert)
          ).catch((error: unknown) => error);
          lines = output.mock.calls.map(call => String(call[0]));
        } finally {
          output.mockRestore();
          await db.close();
        }
        expect(failure).toBeInstanceOf(SQLiteError);
        if (!(failure instanceof SQLiteError))
          throw new Error('Expected SQLite constraint failure');
        const record = lines
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .find(line => line.msg === 'db.sqlite_query_failed');
        expect(record).toMatchObject({
          sql,
          paramCount: 3,
          err: {
            code: failure.code,
            errno: failure.errno,
            message: 'Query failed (error details withheld to protect bound values)',
          },
        });
        expect(lines.join('')).not.toContain(secret);
        expect(lines.join('')).not.toContain('missing-conversation');
        expect(record).not.toHaveProperty('params');
      }
    );

    test.each(
      (['query', 'transaction'] as const).flatMap(mode =>
        [
          'SELECT json_extract($1, $2)',
          'WITH value AS (SELECT json_extract($1, $2) AS result) SELECT * FROM value',
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('test', json_extract($1, $2), '/tmp')",
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('test', json_extract($1, $2), '/tmp') RETURNING *",
        ].map(sql => ({ mode, sql }))
      )
    )('withholds driver-echoed values for $mode: $sql', async ({ mode, sql }) => {
      const db = new SqliteAdapter(await shared.upgradeFixturePath());
      const secret = 'recognizable-private-json-path-3809';
      const output = spyOn(process.stdout, 'write').mockImplementation(() => true);
      let failure: unknown;
      let lines: string[];
      try {
        const query = (execute: SqliteAdapter['query']) => execute(sql, ['{}', secret]);
        failure = await (mode === 'query'
          ? query(db.query.bind(db))
          : db.withTransaction(query)
        ).catch((error: unknown) => error);
        lines = output.mock.calls.map(call => String(call[0]));
      } finally {
        output.mockRestore();
        await db.close();
      }
      expect(failure).toBeInstanceOf(SQLiteError);
      if (!(failure instanceof SQLiteError)) throw new Error('Expected SQLite JSON-path failure');
      expect(failure.message).toContain(secret);
      const record = lines
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .find(line => line.msg === 'db.sqlite_query_failed');
      expect(record).toMatchObject({
        sql,
        paramCount: 2,
        err: {
          code: failure.code,
          errno: failure.errno,
          message: 'Query failed (error details withheld to protect bound values)',
        },
      });
      expect(lines.join('')).not.toContain(secret);
    });
  });
}

const adapterDir = resolve(import.meta.dir, '..');

export function registerAdapterTests(shared: ReturnType<typeof setupSqliteTests>) {
  describe('SqliteAdapter', () => {
    let db: SqliteAdapter;

    afterEach(async () => {
      if (db) {
        await db.close();
      }
      try {
        unlinkSync(shared.currentDbPath);
      } catch {
        /* may not exist */
      }
      try {
        unlinkSync(shared.currentDbPath + '-wal');
      } catch {
        /* may not exist */
      }
      try {
        unlinkSync(shared.currentDbPath + '-shm');
      } catch {
        /* may not exist */
      }
    });

    describe('INSERT with RETURNING', () => {
      test('returns inserted row via native RETURNING', async () => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-1');

        const result = await db.query<{ id: string; status: string }>(
          `INSERT INTO remote_agent_isolation_environments
         (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
          ['test-id', 'cb-1', 'issue', '1', 'worktree', '/tmp/test', 'issue-1', 'active']
        );

        expect(result.rows).toHaveLength(1);
        expect(result.rows[0].id).toBe('test-id');
        expect(result.rows[0].status).toBe('active');
      });

      test('returns correct row on ON CONFLICT DO UPDATE', async () => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-1');

        // Insert initial row
        await db.query(
          `INSERT INTO remote_agent_isolation_environments
         (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          ['orig-id', 'cb-1', 'issue', '42', 'worktree', '/tmp/original', 'issue-42', 'active']
        );

        // Upsert with ON CONFLICT -- this is the scenario that was broken
        const result = await db.query<{ id: string; working_path: string; branch_name: string }>(
          `INSERT INTO remote_agent_isolation_environments
         (codebase_id, workflow_type, workflow_id, provider, working_path, branch_name)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (codebase_id, workflow_type, workflow_id) WHERE status = 'active'
         DO UPDATE SET
           working_path = EXCLUDED.working_path,
           branch_name = EXCLUDED.branch_name,
           status = 'active'
         RETURNING *`,
          ['cb-1', 'issue', '42', 'worktree', '/tmp/updated', 'issue-42-v2']
        );

        expect(result.rows).toHaveLength(1);
        // Must return the updated row, not a random/wrong row
        expect(result.rows[0].id).toBe('orig-id');
        expect(result.rows[0].working_path).toBe('/tmp/updated');
        expect(result.rows[0].branch_name).toBe('issue-42-v2');
      });
    });

    describe('placeholder conversion (#999 regression)', () => {
      test('$N inside SQL comments is treated as a placeholder — avoid $N in comments', async () => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-1');

        // A query with $1 and $2 as real params, but $3 only appears in a comment.
        // convertPlaceholders replaces ALL $N occurrences including inside comments,
        // producing 3 ? marks for only 2 params → SQLite error.
        const sql = `SELECT * FROM remote_agent_codebases WHERE id = $1 AND name = $2 -- $3 is not a real param`;
        await expect(db.query(sql, ['cb-1', 'test-codebase-cb-1'])).rejects.toThrow();
      });

      test('query succeeds when $N placeholders match param count', async () => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-1');

        const result = await db.query<{ id: string }>(
          `SELECT id FROM remote_agent_codebases WHERE id = $1 AND name = $2`,
          ['cb-1', 'test-codebase-cb-1']
        );
        expect(result.rows).toHaveLength(1);
        expect(result.rows[0].id).toBe('cb-1');
      });
    });

    describe('UPDATE/DELETE with RETURNING', () => {
      test('throws error for UPDATE RETURNING', async () => {
        db = shared.createTestDb();

        await expect(
          db.query(
            `UPDATE remote_agent_isolation_environments SET status = $1 WHERE id = $2 RETURNING *`,
            ['destroyed', 'test-id']
          )
        ).rejects.toThrow('does not support RETURNING clause on UPDATE/DELETE');
      });
    });

    describe('schema parity with the Postgres migration (000_combined.sql)', () => {
      /**
       * The SQLite schema (createSchema() in sqlite.ts) and the Postgres schema
       * (migrations/000_combined.sql) are two independently hand-maintained
       * sources of truth. Before this test nothing compared them, so a table
       * added to the migration but forgotten in sqlite.ts shipped silently and
       * threw `no such table: <name>` on SQLite. That regression actually
       * happened with remote_agent_user_ai_prefs (Phase 3 / credentials epic):
       * added to the migration, missed in sqlite.ts, invisible on the Postgres
       * VPS. The lookup is caught (runs degrade to config-only), but it spammed
       * two ERROR log lines on every SQLite run.
       *
       * Better Auth's remote_agent_auth_* tables are intentionally Postgres-only
       * (web auth never runs on SQLite — see migrateColumns() and CLAUDE.md), so
       * the parity checks exclude that prefix.
       *
       * Table discovery is deliberately independent of column-body parsing: a
       * table that is present in the migration but missing from sqlite.ts is the
       * original drift class (PR #2033), and it must stay caught even if its
       * CREATE body is unparseable for any reason.
       *
       * Beyond names, the two sides must agree on each column's nullability and
       * default and on the set of indexes: a column nullable on one side, or
       * defaulted on one side only, is an insert that passes on SQLite and fails
       * on Postgres. The schema is additive-only, so a shipped difference cannot
       * be fixed; it is listed in PARITY_EXCEPTIONS with its reason instead.
       */
      const POSTGRES_ONLY_PREFIX = 'remote_agent_auth_';

      type ParityException = ParityDifference & { reason: string };
      /**
       * Every difference between the two fresh schemas that is known and kept.
       * Each entry states what each side has, so a change to either side makes it
       * stale and fails the check until the entry is updated or deleted.
       */
      const PARITY_EXCEPTIONS: readonly ParityException[] = [
        {
          object: 'column remote_agent_attention_sequence.id',
          sqlite: 'not null',
          postgres: 'absent',
          reason:
            'The attention sequence is a one-row table on SQLite and a sequence on PostgreSQL, where a row counter would lock every attention writer until commit (attention-sequence-sql.ts).',
        },
        {
          object: 'column remote_agent_attention_sequence.value',
          sqlite: 'not null default 0',
          postgres: 'absent',
          reason:
            'The attention sequence is a one-row table on SQLite and a sequence on PostgreSQL, where a row counter would lock every attention writer until commit (attention-sequence-sql.ts).',
        },
        {
          object: 'index unique remote_agent_attention_sequence(id)',
          sqlite: 'present',
          postgres: 'absent',
          reason:
            'The attention sequence is a one-row table on SQLite and a sequence on PostgreSQL, where a row counter would lock every attention writer until commit (attention-sequence-sql.ts).',
        },
        {
          object: 'column remote_agent_codebases.allow_env_keys',
          sqlite: 'absent',
          postgres: 'not null default 0',
          reason:
            'Dead on both dialects. Issue 2318 ruled to leave it: dropping it is not additive, mirroring it adds a second dead column.',
        },
        {
          object: 'column remote_agent_isolation_environments.updated_at',
          sqlite: 'null default now',
          postgres: 'absent',
          reason:
            'Declared in sqlite.ts, never added to the migration, read by nothing. A shipped column cannot be dropped.',
        },
        {
          object: 'column remote_agent_sessions.ai_assistant_type',
          sqlite: "not null default 'claude'",
          postgres: 'not null',
          reason:
            'A shipped default cannot change. Every insert names the column (sessions.ts createSession and transitionSession), so the missing Postgres default is never reached.',
        },
        {
          object: 'column remote_agent_sessions.conversation_id',
          sqlite: 'not null',
          postgres: 'null',
          reason:
            'Shipped nullability cannot change. Every insert supplies a conversation, so no Postgres row relies on NULL.',
        },
        {
          object: 'column remote_agent_workflow_runs.conversation_id',
          sqlite: 'not null',
          postgres: 'null',
          reason:
            'Shipped nullability cannot change. Every production run insert supplies a conversation, so no production Postgres row relies on NULL.',
        },
        {
          object: 'column remote_agent_workflow_events.event_order',
          sqlite: 'null',
          postgres: 'null default sequence',
          reason:
            'Both dialects assign the final order in an after-insert trigger. The Postgres default only reserves a sequence value; the column was added without an identity to avoid rewriting the events table.',
        },
        {
          object: 'index remote_agent_conversations(codebase_id)',
          sqlite: 'absent',
          postgres: 'present',
          reason:
            "SQLite replaced its full index with the partial one (deleted_at IS NULL) that the listing reads use. The only full-column reader is a codebase delete's SET NULL update, which is rare; not worth a second SQLite index.",
        },
        {
          object: 'index remote_agent_conversations(platform_type, platform_conversation_id)',
          sqlite: 'present',
          postgres: 'absent',
          reason:
            'Redundant beside the UNIQUE constraint both sides have on these columns. A shipped index is never dropped.',
        },
        {
          object: 'index remote_agent_sessions(active)',
          sqlite: 'present',
          postgres: 'absent',
          reason:
            'Its only reader is the inactive-session cleanup, which matches most rows; an index would not help Postgres. A shipped index is never dropped.',
        },
        {
          object: 'index remote_agent_sessions(conversation_id)',
          sqlite: 'present',
          postgres: 'absent',
          reason:
            "SQLite's form of Postgres's (conversation_id, active) index. Lookups filter on conversation_id, which leads both; a conversation has few sessions.",
        },
        {
          object: 'index remote_agent_sessions(conversation_id, active)',
          sqlite: 'absent',
          postgres: 'present',
          reason: 'Postgres form of the SQLite (conversation_id) index; see that entry.',
        },
      ];

      const describeDifference = (difference: ParityDifference): string =>
        `${difference.object}: SQLite ${difference.sqlite}, Postgres ${difference.postgres}`;

      /** Table → columns as the fresh SQLite schema (createSchema()) built them. */
      async function sqliteSchemaColumns(): Promise<Map<string, Set<string>>> {
        const result = await db.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        );
        return new Map(
          result.rows.map(r => [r.name, new Set(raw_pragma(shared.currentDbPath, r.name))])
        );
      }

      /**
       * Archon table names declared by the Postgres migration. Body-independent
       * on purpose — see the note above about the PR #2033 drift class.
       */
      function postgresArchonTables(): string[] {
        const re = /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+"?([a-z0-9_]+)"?/gi;
        // All Archon tables share this prefix (CLAUDE.md).
        const names = [...stripSqlComments(getSchemaSQL()).matchAll(re)]
          .map(m => m[1].toLowerCase())
          .filter(name => name.startsWith('remote_agent_'));
        return [...new Set(names)];
      }

      test('the subscription row schema matches both persisted table shapes', async () => {
        db = shared.createTestDb();
        const table = 'remote_agent_web_push_subscriptions';
        const expected = Object.keys(webPushSubscriptionRowSchema.shape).sort();
        const sqliteColumns = (await sqliteSchemaColumns()).get(table);
        const postgresColumns = [...postgresSchemaShape().columns.keys()]
          .filter(column => column.startsWith(`${table}.`))
          .map(column => column.slice(table.length + 1));
        expect([...(sqliteColumns ?? [])].sort()).toEqual(expected);
        expect(postgresColumns.sort()).toEqual(expected);
      });

      test('every non-auth Postgres table is created by the SQLite schema', async () => {
        db = shared.createTestDb();
        const result = await db.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        );
        const sqliteTables = new Set(result.rows.map(r => r.name));

        const expected = postgresArchonTables().filter(
          table => !table.startsWith(POSTGRES_ONLY_PREFIX)
        );
        // Sanity: the parse found the table set, including the exact table whose
        // absence triggered this regression — guards against the regex silently
        // missing a name and the assertion below passing vacuously.
        expect(expected.length).toBeGreaterThan(10);
        expect(expected).toContain('remote_agent_user_ai_prefs');

        const missing = expected.filter(name => !sqliteTables.has(name)).sort();
        expect(missing).toEqual([]);
      });

      test('both schemas agree on columns, nullability, defaults and indexes', () => {
        db = shared.createTestDb();
        const differences = schemaDifferences(
          sqliteSchemaShape(shared.currentDbPath),
          postgresSchemaShape()
        ).filter(difference => !difference.object.includes(POSTGRES_ONLY_PREFIX));

        const listed = new Set(PARITY_EXCEPTIONS.map(describeDifference));
        const found = new Set(differences.map(describeDifference));
        const unlisted = [...found].filter(difference => !listed.has(difference));
        const stale = [...listed].filter(exception => !found.has(exception));

        const problems: string[] = [];
        if (unlisted.length > 0) {
          problems.push(
            'The SQLite schema (sqlite.ts, sqlite-migrations.ts) and migrations/000_combined.sql differ:',
            ...unlisted.map(difference => `  - ${difference}`),
            'Make the two sides agree. If a shipped declaration cannot change (the schema is ' +
              'additive-only), add an entry to PARITY_EXCEPTIONS with what each side has and why.'
          );
        }
        if (stale.length > 0) {
          problems.push(
            'These PARITY_EXCEPTIONS entries no longer match the schemas; update or delete them:',
            ...stale.map(exception => `  - ${exception}`)
          );
        }
        if (problems.length > 0) throw new Error(problems.join('\n'));
      });
      test('parent_run_id index exists on a fresh SQLite schema', () => {
        db = shared.createTestDb();
        const indexes = raw_indexes(shared.currentDbPath);
        expect(indexes).toContain('idx_workflow_runs_parent_run');
      });

      /**
       * Same rationale as parent_run_id above: `output_root` (#2200) is the
       * durable pointer to a run's storage tree. Missing on SQLite it would be
       * invisible on the Postgres VPS while breaking every default install.
       */
      test('output_root column present on a fresh SQLite schema and in the Postgres migration', () => {
        db = shared.createTestDb();
        expect(raw_pragma(shared.currentDbPath, 'remote_agent_workflow_runs')).toContain(
          'output_root'
        );
        expect(getSchemaSQL()).toContain('output_root');
      });

      test('admission CHECK vocabularies match their owning schemas in both dialects', async () => {
        db = shared.createTestDb();
        const checks = [
          {
            table: 'remote_agent_start_receipts',
            column: 'outcome',
            values: sourceReceiptOutcomeSchema.options,
          },
          {
            table: 'remote_agent_start_receipt_bindings',
            column: 'preparation_status',
            values: startBindingPreparationStatusSchema.options,
          },
          {
            table: 'remote_agent_resource_start_requests',
            column: 'overlap_policy',
            values: resourceStartOverlapSchema.options,
          },
          {
            table: 'remote_agent_resource_start_requests',
            column: 'status',
            values: resourceStartRequestStatusSchema.options.map(option => option.value),
          },
        ];
        const postgres = stripSqlComments(getSchemaSQL());
        for (const { table, column, values } of checks) {
          const sqlite = await db.query<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = $1",
            [table]
          );
          const declaration = new RegExp(
            `CREATE TABLE(?:\\s+IF NOT EXISTS)?\\s+${table}\\s*\\(`
          ).exec(postgres);
          if (!declaration) throw new Error(`Missing Postgres table ${table}`);
          const pgBody = readBalancedParens(
            postgres,
            declaration.index + declaration[0].length - 1
          );
          for (const body of [sqlite.rows[0]?.sql, pgBody]) {
            const constraint = new RegExp(`${column} IN \\(([^)]+)\\)`).exec(body ?? '');
            expect(constraint).not.toBeNull();
            const stored = [...(constraint?.[1] ?? '').matchAll(/'([^']+)'/g)].map(
              match => match[1]
            );
            expect(stored.sort()).toEqual([...values].sort());
          }
        }
      });

      test('authored outcome is nullable and constrained identically in both schema sources', async () => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-outcome');
        await db.query(
          `INSERT INTO remote_agent_conversations
           (id, platform_type, platform_conversation_id, codebase_id)
         VALUES ($1, $2, $3, $4)`,
          ['conv-outcome', 'web', 'thread-outcome', 'cb-outcome']
        );
        await db.query(
          `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, workflow_name, user_message, outcome)
         VALUES ($1, $2, $3, $4, $5)`,
          ['run-outcome', 'conv-outcome', 'verify', 'test', 'succeeded']
        );
        const rows = await db.query<{ outcome: string | null }>(
          'SELECT outcome FROM remote_agent_workflow_runs WHERE id = $1',
          ['run-outcome']
        );
        expect(rows.rows[0]?.outcome).toBe('succeeded');
        await expect(
          db.query(
            `INSERT INTO remote_agent_workflow_runs
             (id, conversation_id, workflow_name, user_message, outcome)
           VALUES ($1, $2, $3, $4, $5)`,
            ['run-bad-outcome', 'conv-outcome', 'verify', 'test', 'unknown']
          )
        ).rejects.toThrow();
        expect(getSchemaSQL()).toContain("CHECK (outcome IN ('succeeded', 'failed'))");
      });

      test('run-scoped session handles cascade with their workflow run in both schema shapes', async (): Promise<void> => {
        db = shared.createTestDb();
        await shared.insertCodebase(db, 'cb-session-cascade');
        await db.query(
          `INSERT INTO remote_agent_conversations
           (id, platform_type, platform_conversation_id, codebase_id)
         VALUES ($1, $2, $3, $4)`,
          ['conv-session-cascade', 'web', 'thread-session-cascade', 'cb-session-cascade']
        );
        await db.query(
          `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, workflow_name, user_message)
         VALUES ($1, $2, $3, $4)`,
          ['run-session-cascade', 'conv-session-cascade', 'lineage', 'test']
        );
        await db.query(
          `INSERT INTO remote_agent_workflow_run_node_sessions
           (workflow_run_id, node_id, provider, provider_session_id)
         VALUES ($1, $2, $3, $4)`,
          ['run-session-cascade', 'scope', 'claude', 'session-secret']
        );

        await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [
          'run-session-cascade',
        ]);
        const rows = await db.query<{ count: number }>(
          'SELECT COUNT(*) AS count FROM remote_agent_workflow_run_node_sessions'
        );
        expect(Number(rows.rows[0]?.count)).toBe(0);
        expect(getSchemaSQL()).toMatch(
          /remote_agent_workflow_run_node_sessions[\s\S]*workflow_run_id UUID NOT NULL REFERENCES remote_agent_workflow_runs\(id\) ON DELETE CASCADE/
        );
      });
    });

    /**
     * Schema vintage (#2316). The value that matters most is the one the adapter
     * refuses to invent: a database created before this table existed has an
     * unknowable creation vintage, and must report NULL rather than today's build.
     */
    describe('schema version', () => {
      test('records the creating build on a fresh database', () => {
        db = shared.createTestDb();
        const rows = raw_query(
          shared.currentDbPath,
          'SELECT id, created_app_version, app_version FROM remote_agent_schema_version'
        ) as { id: number; created_app_version: string | null; app_version: string }[];

        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe(1);
        expect(rows[0]?.created_app_version).toBe(APP_VERSION);
        expect(rows[0]?.app_version).toBe(APP_VERSION);
      });

      test('reopening a database does not revise the creation vintage', async () => {
        db = shared.createTestDb();
        const dbPath = shared.currentDbPath;
        await db.close();

        // Second open of the same file: created_app_version must survive untouched,
        // which is what makes it a record of the database rather than of this process.
        const reopened = new SqliteAdapter(dbPath);
        try {
          const rows = raw_query(
            dbPath,
            'SELECT created_app_version, app_version FROM remote_agent_schema_version'
          ) as { created_app_version: string | null; app_version: string }[];

          expect(rows).toHaveLength(1);
          expect(rows[0]?.created_app_version).toBe(APP_VERSION);
          expect(rows[0]?.app_version).toBe(APP_VERSION);
        } finally {
          await reopened.close();
          db = reopened;
        }
      });

      test('records a NULL creation vintage for a database that predates the table', async () => {
        // Simulate a pre-#2316 database: core tables already present, no version row.
        shared.currentDbPath = join(
          adapterDir,
          `.test-sqlite-adapter-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
        );
        const seed = new Database(shared.currentDbPath);
        seed.run(
          `CREATE TABLE remote_agent_codebases (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           default_cwd TEXT NOT NULL
         )`
        );
        seed.close();

        db = new SqliteAdapter(shared.currentDbPath);
        const rows = raw_query(
          shared.currentDbPath,
          'SELECT created_app_version, app_version FROM remote_agent_schema_version'
        ) as { created_app_version: string | null; app_version: string }[];

        expect(rows).toHaveLength(1);
        // Never back-filled with a guess — the unknowability is the reportable fact.
        expect(rows[0]?.created_app_version).toBeNull();
        expect(rows[0]?.app_version).toBe(APP_VERSION);
      });

      /**
       * migrateColumns() suppresses each table's failure so one bad ALTER cannot abort
       * startup — which means the schema may genuinely be incomplete. Stamping this
       * build onto that database would make the vintage a wrong answer that gets
       * believed, which is worse than no answer at all.
       */
      test('does not record a vintage when a column migration failed', async () => {
        shared.currentDbPath = join(
          adapterDir,
          `.test-sqlite-adapter-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
        );
        // Seed a `remote_agent_users` whose shape makes migrateColumns' ALTER fail:
        // adding a NOT NULL column with a DEFAULT is fine, so instead occupy the name
        // with an incompatible object — a view cannot be ALTERed.
        const seed = new Database(shared.currentDbPath);
        seed.run('CREATE TABLE remote_agent_users_backing (id TEXT PRIMARY KEY)');
        seed.run('CREATE VIEW remote_agent_users AS SELECT id FROM remote_agent_users_backing');
        seed.close();

        db = new SqliteAdapter(shared.currentDbPath);

        const rows = raw_query(
          shared.currentDbPath,
          "SELECT name FROM sqlite_master WHERE type='table' AND name='remote_agent_schema_version'"
        ) as { name: string }[];
        // The table itself is created by createSchema(); the row must be absent.
        expect(rows).toHaveLength(1);

        const versionRows = raw_query(
          shared.currentDbPath,
          'SELECT app_version, schema_fingerprint FROM remote_agent_schema_version'
        ) as { app_version: string; schema_fingerprint: string | null }[];
        expect(versionRows).toHaveLength(0);
        expect(await readSchemaVersion(db)).toBeNull();
      });

      test('readSchemaVersion surfaces the row through the adapter', async () => {
        db = shared.createTestDb();
        const info = await readSchemaVersion(db);

        expect(info).not.toBeNull();
        expect(info?.createdAppVersion).toBe(APP_VERSION);
        expect(info?.appVersion).toBe(APP_VERSION);
        // The row holds datetime('now') text; the reader names the same UTC instant in ISO form.
        const [raw] = raw_query(
          shared.currentDbPath,
          'SELECT created_at, applied_at FROM remote_agent_schema_version'
        ) as { created_at: string; applied_at: string }[];
        expect(raw?.applied_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        expect(info?.appliedAt).toBe(`${raw?.applied_at.replace(' ', 'T')}.000Z`);
        expect(info?.createdAt).toBe(`${raw?.created_at.replace(' ', 'T')}.000Z`);
      });
    });

    describe('connection settings', () => {
      /**
       * SQLite's default is 2 MB, less than one page of enriched dashboard runs reads. A
       * repeat of the same statement then re-reads those pages from the file instead of the
       * cache, which is what keeps the console's run list slow as the registry grows.
       */
      test("gives the connection a page cache larger than SQLite's default", async () => {
        db = shared.createTestDb();
        // The table-valued form, so the adapter's own query path reads it.
        const [row] = (
          await db.query<{ cache_size: number }>('SELECT cache_size FROM pragma_cache_size')
        ).rows;

        // A negative cache_size is KiB, so the answer does not move with the page size.
        const cacheKib = -(row?.cache_size ?? 0);
        expect(cacheKib).toBe(PAGE_CACHE_KIB);
        // And not the 2 MB default it replaced, which is what the threshold names.
        expect(cacheKib).toBeGreaterThanOrEqual(65_536);
      });
    });
  });
}
