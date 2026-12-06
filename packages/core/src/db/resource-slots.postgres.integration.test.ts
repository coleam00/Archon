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
  let scratchUrl: URL;
  // Set by a test to stop a transaction once: after the first statement that starts with
  // `after`, or, for 'commit', after its last statement and before it commits.
  let gate: { after: string; stop: () => Promise<void> } | undefined;
  const previousHome = process.env.ARCHON_HOME;
  // A scratch home: the run limit is read from its config.yaml, never the operator's.
  let home: string;

  beforeAll(async () => {
    const { Pool } = await import('pg');
    admin = new Pool({ connectionString: baseUrl });
    // SCRATCH_DB is a compile-time constant, safe to inline as an identifier.
    await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${SCRATCH_DB}"`);
    scratchUrl = new URL(baseUrl!);
    scratchUrl.pathname = `/${SCRATCH_DB}`;

    const { PostgresAdapter, postgresDialect } = await import('./adapters/postgres');
    db = new PostgresAdapter(scratchUrl.toString());

    const withTransaction = <T>(fn: Parameters<typeof db.withTransaction<T>>[0]): Promise<T> =>
      db.withTransaction(async query => {
        const passGate = async (at: string): Promise<void> => {
          const open = gate;
          if (open === undefined || !at.startsWith(open.after)) return;
          gate = undefined;
          await open.stop();
        };
        const result = await fn(async <U>(sql: string, params?: unknown[]) => {
          const rows = await query<U>(sql, params);
          await passGate(sql);
          return rows;
        });
        await passGate('commit');
        return result;
      });
    const gated = new Proxy(db, {
      get: (target, key) => {
        if (key === 'withTransaction') return withTransaction;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    mock.module('./connection', () => ({
      pool: gated,
      getDatabase: () => gated,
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

  test('a failed run resume decides after an admission that holds the lock commits', async () => {
    const starts = await import('./resource-starts');
    const resume = await import('./workflow-run-resume');
    const codebaseId = (
      await db.query<{ id: string }>(
        `INSERT INTO remote_agent_codebases (name, default_cwd, ai_assistant_type)
         VALUES ('queued-resume', '/tmp/queued-resume', 'claude') RETURNING id`
      )
    ).rows[0].id;
    // A resource of its own, so no other test's holder fills it.
    const resource = `queued-resume-${crypto.randomUUID()}`;
    const launch = (runId: string) => ({
      version: 2 as const,
      run: {
        id: runId,
        workflow_name: 'test',
        codebase_id: codebaseId,
        user_message: '',
        metadata: {},
      },
      execution: {
        cwd: `/tmp/${runId}`,
        conversationId,
        isolation: { kind: 'in-place' as const },
      },
    });
    const id = crypto.randomUUID();
    await starts.admitResourceStart({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(id),
    });
    await transitions.claimPendingWorkflowRun(id, '/tmp/queued-resume/checkout');
    await transitions.failWorkflowRun(id, 'boom');
    // Another admission holds the lock and fills the free slot, not yet committed.
    const { Client } = await import('pg');
    const client = new Client({ connectionString: scratchUrl.toString() });
    await client.connect();
    const holder = crypto.randomUUID();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(1797)');
      await client.query(
        `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status)
         VALUES ($1, $2, 'test', '', 'running')`,
        [holder, conversationId]
      );
      await client.query(
        `INSERT INTO remote_agent_resource_start_requests
           (id, resource_key, host_id, overlap_policy, status, launch, admitted_at)
         VALUES ($1, $2, 'host', 'queue', 'admitted', $3, NOW())`,
        [holder, resource, JSON.stringify(launch(holder))]
      );
      await client.query(
        `INSERT INTO remote_agent_resource_slot_holders (resource_key, holder_kind, holder_id)
         VALUES ($1, 'run', $2)`,
        [resource, holder]
      );
      const claim = resume.resumeWorkflowRun(id);
      claim.catch(() => undefined);
      const stop = { done: false };
      expect(await admissionWaiter(stop)).toBe('waiting');
      await client.query('COMMIT');
      // The claim read the committed holder: its resume is queued behind it.
      await expect(claim).rejects.toMatchObject({
        refusal: 'waiting',
        blocker: { kind: 'run', id: holder },
      });
    } finally {
      await client.end();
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

  /** Take the admission lock on a connection of its own; `release` commits it. */
  async function holdAdmission(mode: 'shared' | 'exclusive'): Promise<() => Promise<void>> {
    const { Client } = await import('pg');
    const client = new Client({ connectionString: scratchUrl.toString() });
    await client.connect();
    await client.query('BEGIN');
    await client.query(
      mode === 'shared'
        ? 'SELECT pg_advisory_xact_lock_shared(1797)'
        : 'SELECT pg_advisory_xact_lock(1797)'
    );
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await client.query('COMMIT');
      await client.end();
    };
  }

  /** Resolves once some transaction waits for the admission lock; `stop` ends the polling. */
  async function admissionWaiter(stop: { done: boolean }): Promise<'waiting' | undefined> {
    while (!stop.done) {
      const waiting = await db.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 1797 AND NOT granted`
      );
      if (waiting.rows.length > 0) return 'waiting';
      await Bun.sleep(5);
    }
    return undefined;
  }

  /**
   * How many run trees count against the run limit now. Earlier tests leave live runs and a long
   * history behind; a limit set relative to this count leaves them as they are.
   */
  async function liveTrees(): Promise<number> {
    return (await db.withTransaction(query => slots.countedTrees(query))).length;
  }

  async function runningRun(): Promise<void> {
    await db.query(
      `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status)
       VALUES ($1, $2, 'test', '', 'running')`,
      [crypto.randomUUID(), conversationId]
    );
  }

  async function writeRunLimit(limit: number | undefined): Promise<void> {
    const configPath = join(home, 'config.yaml');
    if (limit === undefined) rmSync(configPath, { force: true });
    else writeFileSync(configPath, `concurrency:\n  runs: ${limit}\n`);
  }

  test('a hand claim does not wait on another reader of the admission lock', async () => {
    const [id] = await pendingRuns(1);
    const release = await holdAdmission('shared');
    const stop = { done: false };
    try {
      const first = await Promise.race([
        transitions.claimPendingWorkflowRun(id),
        admissionWaiter(stop),
      ]);
      expect(first).not.toBe('waiting');
      expect((first as { status: string } | null)?.status).toBe('running');
    } finally {
      stop.done = true;
      await release();
    }
  });

  test('hold set waits for a claim that has made its write but not committed', async () => {
    const [id] = await pendingRuns(1);
    let reached!: () => void;
    const atCommit = new Promise<void>(resolve => (reached = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => (resume = resolve));
    gate = {
      after: 'commit',
      stop: () => {
        reached();
        return resumed;
      },
    };
    let set: Promise<unknown> | undefined;
    try {
      const claim = transitions.claimPendingWorkflowRun(id);
      await atCommit;
      set = hold.setInstallHold({ setBy: 'test' });
      const stop = { done: false };
      const first = await Promise.race([admissionWaiter(stop), set.then(() => 'hold set')]);
      stop.done = true;
      expect(first).toBe('waiting');
      const written = await db.query('SELECT 1 FROM remote_agent_install_hold');
      expect(written.rows).toHaveLength(0);
      resume();
      expect((await claim)?.status).toBe('running');
      await set;
      const [late] = await pendingRuns(1);
      await expect(transitions.claimPendingWorkflowRun(late)).rejects.toBeInstanceOf(
        InstallHeldError
      );
    } finally {
      gate = undefined;
      resume();
      await set?.catch(() => undefined);
      await hold.liftInstallHold();
    }
  });

  test('a claim waiting on hold set that has written but not committed is refused', async () => {
    const [id] = await pendingRuns(1);
    let reached!: () => void;
    const atCommit = new Promise<void>(resolve => (reached = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => (resume = resolve));
    gate = {
      after: 'commit',
      stop: () => {
        reached();
        return resumed;
      },
    };
    let set: Promise<unknown> | undefined;
    try {
      set = hold.setInstallHold({ setBy: 'test' });
      await atCommit;
      const claim = transitions.claimPendingWorkflowRun(id);
      claim.catch(() => undefined);
      const stop = { done: false };
      const first = await Promise.race([admissionWaiter(stop), claim.then(() => 'claimed')]);
      stop.done = true;
      expect(first).toBe('waiting');
      resume();
      await set;
      await expect(claim).rejects.toBeInstanceOf(InstallHeldError);
    } finally {
      gate = undefined;
      resume();
      await set?.catch(() => undefined);
      await hold.liftInstallHold();
    }
  });

  test('a hold set while a capped claim moves from the shared lock to the exclusive one refuses it', async () => {
    const [id] = await pendingRuns(1);
    await writeRunLimit(1000);
    let reached!: () => void;
    const released = new Promise<void>(resolve => (reached = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => (resume = resolve));
    // Stop the claim right after it gave up the shared lock, before it asks for the exclusive one.
    gate = {
      after: 'ROLLBACK TO SAVEPOINT',
      stop: () => {
        reached();
        return resumed;
      },
    };
    try {
      const claim = transitions.claimPendingWorkflowRun(id);
      claim.catch(() => undefined);
      await released;
      await hold.setInstallHold({ setBy: 'test' });
      resume();
      await expect(claim).rejects.toBeInstanceOf(InstallHeldError);
    } finally {
      gate = undefined;
      resume();
      await hold.liftInstallHold();
      await writeRunLimit(undefined);
    }
  });

  test('a run limit tightened while a claim waits for the exclusive lock decides that claim', async () => {
    await runningRun();
    const live = await liveTrees();
    const [id] = await pendingRuns(1);
    await writeRunLimit(live + 1);
    // Another reader holds the lock shared: the claim gets it shared too, reads the limit, and
    // then waits for the lock exclusive.
    const release = await holdAdmission('shared');
    try {
      const claim = transitions.claimPendingWorkflowRun(id);
      claim.catch(() => undefined);
      expect(await admissionWaiter({ done: false })).toBe('waiting');
      await writeRunLimit(live);
      await release();
      await expect(claim).rejects.toBeInstanceOf(RunLimitError);
    } finally {
      await release();
      await writeRunLimit(undefined);
    }
  });

  test('a run limit written while a claim waits for the lock decides that claim', async () => {
    await runningRun();
    const live = await liveTrees();
    const [id] = await pendingRuns(1);
    const release = await holdAdmission('exclusive');
    try {
      const claim = transitions.claimPendingWorkflowRun(id);
      expect(await admissionWaiter({ done: false })).toBe('waiting');
      await writeRunLimit(live);
      await release();
      await expect(claim).rejects.toBeInstanceOf(RunLimitError);
    } finally {
      await release();
      await writeRunLimit(undefined);
    }
  });

  test('a held claim reports the hold even when the run limit config is broken', async () => {
    const [id] = await pendingRuns(1);
    await hold.setInstallHold({ setBy: 'test' });
    await writeRunLimit(0);
    try {
      await expect(transitions.claimPendingWorkflowRun(id)).rejects.toBeInstanceOf(
        InstallHeldError
      );
    } finally {
      await writeRunLimit(undefined);
      await hold.liftInstallHold();
    }
  });

  test('claims that take the admission lock exclusive do not deadlock with shared ones', async () => {
    // Every capped claim counts the live trees under the exclusive lock, one at a time, and the
    // history test leaves about 2,000 of them: a few claims show the ordering, many only add time.
    await writeRunLimit((await liveTrees()) + 3);
    try {
      const itemId = (
        await db.query<{ id: string }>(
          `INSERT INTO remote_agent_items (project_key, key) VALUES ('test', 'admission')
           RETURNING id`
        )
      ).rows[0].id;
      warnings.length = 0;
      const ids = [...(await pendingRuns(4)), ...(await pendingRuns(3, itemId))];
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
      expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(3);
      expect(warnings).toEqual([]);
    } finally {
      await writeRunLimit(undefined);
    }
  });
});
