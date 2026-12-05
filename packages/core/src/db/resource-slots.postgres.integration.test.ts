// @archon-test-isolated
/**
 * Integration test: resource slots and the admission lock against a REAL Postgres server.
 *
 * Holder IDs are text and run IDs are UUID on Postgres, so the release join is shaped
 * per dialect. Only a real server proves the Postgres branch runs and that the
 * continuation scheduler's every-tick release uses the runs primary key. Only a real server
 * also has the advisory lock that orders claims, which read the install hold under it shared,
 * against setting the hold and against the claims that take it exclusive.
 *
 * Opt-in via ARCHON_TEST_PG_URL (postgres://user:pass@host:port/db). The test creates
 * and drops its own scratch database; the database named in the URL is only used to
 * reach the server.
 */
import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Pool as PgPool } from 'pg';
import { removeTempTree } from '@archon/paths/test-utils';
import { InstallHeldError, RunLimitError, WorkflowItemHeldError } from '@archon/workflows/store';

// `retryConflicts` reruns a deadlocked transaction and only warns, so a warning is the one
// sign that two claims took the admission lock in conflicting orders.
const warnings: unknown[][] = [];

// The barrel is fully replaced (no partial merge), so re-export the constants the
// real module graph needs.
mock.module('@archon/paths', () => ({
  BUNDLED_IS_BINARY: false,
  createLogger: () => ({
    info() {},
    warn(...args: unknown[]) {
      warnings.push(args);
    },
    error() {},
    debug() {},
    trace() {},
    fatal() {},
  }),
  captureApprovalResolved: () => undefined,
  isTelemetryDisabled: () => true,
  captureWorkflowTerminal: () => undefined,
}));

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const SCRATCH_DB = 'archon_pg_resource_slots_test';

describe.skipIf(!baseUrl)('resource slot holders — real Postgres behavior', () => {
  let admin: PgPool;
  let db: import('./adapters/postgres').PostgresAdapter;
  let slots: typeof import('./resource-slots');
  let waits: typeof import('./workflow-run-waits');
  let reads: typeof import('./workflow-run-reads');
  let transitions: typeof import('./workflow-run-transitions');
  let hold: typeof import('./install-hold');
  let conversationId: string;
  const previousHome = process.env.ARCHON_HOME;
  // A scratch home: the run limit is read from its config.yaml, never the operator's.
  let home: string;

  beforeAll(async () => {
    const { Pool } = await import('pg');
    admin = new Pool({ connectionString: baseUrl });
    // SCRATCH_DB is a compile-time constant, safe to inline as an identifier.
    await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${SCRATCH_DB}"`);
    const scratchUrl = new URL(baseUrl!);
    scratchUrl.pathname = `/${SCRATCH_DB}`;

    const { PostgresAdapter, postgresDialect } = await import('./adapters/postgres');
    db = new PostgresAdapter(scratchUrl.toString());

    mock.module('./connection', () => ({
      pool: db,
      getDatabase: () => db,
      getDialect: () => postgresDialect,
      getDatabaseType: () => 'postgresql',
    }));

    slots = await import('./resource-slots');
    waits = await import('./workflow-run-waits');
    reads = await import('./workflow-run-reads');
    transitions = await import('./workflow-run-transitions');
    hold = await import('./install-hold');
    home = mkdtempSync(join(tmpdir(), 'archon-pg-admission-'));
    process.env.ARCHON_HOME = home;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', 'admission') RETURNING id`
    );
    conversationId = rows[0].id;
  });

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
    if (home) await removeTempTree(home);
    await db?.close();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`);
      await admin.end();
    }
  });

  test('release follows the run state and looks the run up by its primary key', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', 'slots') RETURNING id`
    );
    const conversationId = rows[0].id;
    const live = crypto.randomUUID();
    const ended = crypto.randomUUID();
    const vanished = crypto.randomUUID();
    for (const [id, status] of [
      [live, 'running'],
      [ended, 'completed'],
    ] as const) {
      await db.query(
        `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status)
         VALUES ($1, $2, 'test', '', $3)`,
        [id, conversationId, status]
      );
    }

    const { holders, plan } = await db.withTransaction(async query => {
      await slots.lockResourceSlot(query, 'slot');
      for (const id of [live, ended, vanished]) {
        await slots.addResourceSlotHolder(query, 'slot', { kind: 'run', id });
      }
      const statements: { sql: string; params?: unknown[] }[] = [];
      const recording: typeof query = (sql, params) => {
        statements.push({ sql, params });
        return query(sql, params);
      };
      const remaining = await slots.liveResourceSlotHolders(recording, 'slot');
      const release = statements.find(statement => statement.sql.includes('DELETE'));
      if (!release) throw new Error('no release statement');
      // A tiny table is cheapest to scan; disabling that choice leaves the planner a
      // scan only when the predicate cannot use the index at all.
      await query('SET LOCAL enable_seqscan = off');
      const explained = await query<{ 'QUERY PLAN': string }>(
        `EXPLAIN ${release.sql}`,
        release.params
      );
      return { holders: remaining, plan: explained.rows.map(row => row['QUERY PLAN']).join('\n') };
    });

    expect(holders).toEqual([{ kind: 'run', id: live }]);
    expect(plan).toContain('remote_agent_workflow_runs_pkey');
    expect(plan).not.toMatch(/Seq Scan on remote_agent_workflow_runs/);
  });

  /**
   * Admission reads live runs inside its write transaction, the path lock looks up one
   * checkout, and the wake pass runs every 5 s. On a failure-heavy history whose quota
   * schedules already triggered, beside many paused runs on other checkouts, each must touch
   * only live runs and wake candidates: right after the history is loaded, before the planner
   * has statistics for it, and after ANALYZE.
   */
  test('admission, path-lock and wake reads stay off the run history', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', 'history') RETURNING id`
    );
    const conversationId = rows[0].id;
    // A restored or bulk-loaded history has no statistics until autoanalyze reaches it; keep
    // it from arriving in the middle of the test. This scratch database is the test's own.
    await db.query('ALTER TABLE remote_agent_workflow_runs SET (autovacuum_enabled = false)');
    // A long-lived item carries two thirds of the history.
    const item = (
      await db.query<{ id: string }>(
        `INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', 'hot') RETURNING id`
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (conversation_id, item_id, workflow_name, user_message, status, working_path, metadata, started_at)
       SELECT $1::uuid, CASE WHEN g <= 20000 THEN $2::uuid END, 'wf', '',
              CASE WHEN g % 3 = 0 THEN 'completed' ELSE 'failed' END, '/w/' || (g % 20),
              CASE WHEN g % 3 <> 0 AND g % 2 = 0
                THEN '{"scheduled_resume":{"resumeAt":"2025-06-01T00:00:00.000Z","triggeredAt":"2025-06-01T00:00:01.000Z"}}'::jsonb
                ELSE '{}'::jsonb END,
              NOW() - INTERVAL '1 year' + g * INTERVAL '1 second'
         FROM generate_series(1, 30000) g`,
      [conversationId, item]
    );
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (conversation_id, item_id, workflow_name, user_message, status, working_path, metadata)
       SELECT $1::uuid, CASE WHEN g = 1 THEN $2::uuid END, 'wf', '', 'running', '/live/' || g,
              '{}'::jsonb
         FROM generate_series(1, 6) g
       UNION ALL
       SELECT $1::uuid, NULL, 'wf', '', 'paused', '/paused/' || g,
              '{"wait":{"kind":"time","resumeAt":"2099-01-01T00:00:00.000Z"}}'::jsonb
         FROM generate_series(1, 2000) g
       UNION ALL
       SELECT $1::uuid, NULL, 'wf', '', 'failed', NULL,
              '{"scheduled_resume":{"resumeAt":"2025-06-01T00:00:00.000Z"}}'::jsonb`,
      [conversationId, item]
    );

    const statements: { sql: string; params: unknown[] }[] = [];
    const record = <U>(sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return db.query<U>(sql, params);
    };
    const captured = async (
      read: () => Promise<unknown>,
      pick: (sql: string) => boolean = () => true
    ): Promise<{ sql: string; params: unknown[] }> => {
      statements.length = 0;
      await read();
      const statement = statements.find(({ sql }) => pick(sql));
      if (!statement) throw new Error('the read issued no matching statement');
      return statement;
    };
    const queries: Record<string, { sql: string; params: unknown[] }> = {
      liveItemRuns: await captured(() => slots.liveItemRuns(record)),
      liveItemRunsOnItem: await captured(() => slots.liveItemRuns(record, item)),
      countedTrees: await captured(() => slots.countedTrees(record)),
      occupancy: await captured(
        () => slots.resourceStartOccupancy(record, 'res', 1),
        sql => sql.includes('holds_path')
      ),
      wake: {
        sql: waits.dueWorkflowContinuationsSql(),
        params: ['2026-01-01T00:00:00.000Z', 25, 0],
      },
      pathLock: reads.activeWorkflowRunByPathQuery('/w/7'),
    };

    // Rows each plan node on the run table produced or filtered out, summed over its loops.
    type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
    const runTableWork = (node: PlanNode): { work: number; seqScans: number } => {
      const own =
        node['Relation Name'] === 'remote_agent_workflow_runs'
          ? (Number(node['Actual Rows']) +
              Number(node['Rows Removed by Filter'] ?? 0) +
              Number(node['Rows Removed by Index Recheck'] ?? 0)) *
            Number(node['Actual Loops'])
          : 0;
      const seq =
        node['Relation Name'] === 'remote_agent_workflow_runs' && node['Node Type'] === 'Seq Scan'
          ? 1
          : 0;
      return (node.Plans ?? []).map(runTableWork).reduce(
        (sum, child) => ({
          work: sum.work + child.work,
          seqScans: sum.seqScans + child.seqScans,
        }),
        { work: own, seqScans: seq }
      );
    };
    // The history is 30,000 runs. Admission and the wake pass may read the live runs and
    // candidates (running, paused, the due schedule and the first test's live run); the path
    // lookup reads only the live runs on its checkout, which has none.
    const live = 6 + 2000 + 1 + 1;
    const historyReads = async (): Promise<[string, { work: number; seqScans: number }][]> => {
      const offenders: [string, { work: number; seqScans: number }][] = [];
      for (const [name, { sql, params }] of Object.entries(queries)) {
        const explained = await db.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          params
        );
        const work = runTableWork(explained.rows[0]['QUERY PLAN'][0].Plan);
        if (work.seqScans > 0 || work.work > (name === 'pathLock' ? 0 : live))
          offenders.push([name, work]);
      }
      return offenders;
    };
    expect(await historyReads()).toEqual([]);
    await db.query('ANALYZE remote_agent_workflow_runs');
    expect(await historyReads()).toEqual([]);
  });

  async function pendingRuns(count: number, itemId: string | null = null): Promise<string[]> {
    const ids = Array.from({ length: count }, () => crypto.randomUUID());
    for (const id of ids) {
      await db.query(
        `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, workflow_name, user_message, status, item_id)
         VALUES ($1, $2, 'test', '', 'pending', $3)`,
        [id, conversationId, itemId]
      );
    }
    return ids;
  }

  test('no claim gets past a hold set while claims run', async () => {
    for (let round = 0; round < 5; round++) {
      const ids = await pendingRuns(30);
      const claims = ids.map(id => transitions.claimPendingWorkflowRun(id));
      const set = hold.setInstallHold({ setBy: 'test' });
      const settled = await Promise.allSettled(claims);
      await set;

      const claimed: string[] = [];
      for (const [index, result] of settled.entries()) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(InstallHeldError);
        } else {
          expect(result.value?.status).toBe('running');
          claimed.push(ids[index]);
        }
      }
      // A transaction id is assigned at its first write, and setting the hold writes only after
      // every claim holding the lock shared has committed: a claim that started a run
      // committed before the hold.
      const holdXid = (
        await db.query<{ xid: string }>(
          'SELECT xmin::text AS xid FROM remote_agent_install_hold WHERE id = $1',
          [slots.INSTALL_HOLD_ID]
        )
      ).rows[0].xid;
      const claimedXids = await db.query<{ xid: string }>(
        'SELECT xmin::text AS xid FROM remote_agent_workflow_runs WHERE id = ANY($1::uuid[])',
        [claimed]
      );
      for (const { xid } of claimedXids.rows) expect(BigInt(xid)).toBeLessThan(BigInt(holdXid));

      const [late] = await pendingRuns(1);
      await expect(transitions.claimPendingWorkflowRun(late)).rejects.toBeInstanceOf(
        InstallHeldError
      );
      await hold.liftInstallHold();
      expect((await transitions.claimPendingWorkflowRun(late))?.status).toBe('running');
    }
  });

  test('claims that take the admission lock exclusive do not deadlock with shared ones', async () => {
    // Earlier tests leave running runs that would count against the limit.
    await db.query(`UPDATE remote_agent_workflow_runs SET status = 'completed'`);
    const configPath = join(home, 'config.yaml');
    writeFileSync(configPath, 'concurrency:\n  runs: 10\n');
    try {
      const itemId = (
        await db.query<{ id: string }>(
          `INSERT INTO remote_agent_items (project_key, key) VALUES ('test', 'admission')
           RETURNING id`
        )
      ).rows[0].id;
      warnings.length = 0;
      const ids = [...(await pendingRuns(20)), ...(await pendingRuns(10, itemId))];
      const settled = await Promise.allSettled(
        ids.map(id => transitions.claimPendingWorkflowRun(id))
      );
      for (const result of settled) {
        if (result.status === 'fulfilled') expect(result.value?.status).toBe('running');
        else
          expect(
            result.reason instanceof RunLimitError || result.reason instanceof WorkflowItemHeldError
          ).toBe(true);
      }
      expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(10);
      expect(warnings).toEqual([]);
    } finally {
      rmSync(configPath, { force: true });
    }
  });
});
