// @archon-test-isolated
// @archon-test-postgres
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
import { nameTransaction } from './adapters/transaction-notes';
import { StartHeldError, RunLimitError, WorkflowItemHeldError } from '@archon/workflows/store';

// `retryConflicts` reruns a deadlocked transaction and only warns, so a warning is the one
// sign that two claims took the admission lock in conflicting orders.
const warnings: unknown[][] = [];

// The barrel is fully replaced (no partial merge), so re-export the constants the
// real module graph needs.
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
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
  isTelemetryDisabled: () => true,
  captureWorkflowTerminal: () => undefined,
}));

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const SCRATCH_DB = 'archon_pg_resource_slots_test';

describe.skipIf(!baseUrl)('resource slot holders — real Postgres behavior', () => {
  let admin: PgPool;
  let db: import('./adapters/postgres').PostgresAdapter;
  let slots: typeof import('./resource-slots');
  let liveRuns: typeof import('./live-admission-runs');
  let waits: typeof import('./workflow-run-waits');
  let users: typeof import('./isolation-env-users');
  let transitions: typeof import('./workflow-run-transitions');
  let hold: typeof import('./holds');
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
    liveRuns = await import('./live-admission-runs');
    waits = await import('./workflow-run-waits');
    users = await import('./isolation-env-users');
    transitions = await import('./workflow-run-transitions');
    hold = await import('./holds');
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
   * Admission reads live runs inside its write transaction, the checkout rule looks up one
   * checkout there, and the wake pass runs every 5 s. On a failure-heavy history whose quota
   * schedules already triggered, beside many paused runs on other checkouts, each must touch
   * only live runs and wake candidates: right after the history is loaded, before the planner
   * has statistics for it, and after ANALYZE.
   */
  test('admission, checkout and wake reads stay off the run history', async () => {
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
      admissionLiveRuns: { sql: liveRuns.liveAdmissionRunsSql(), params: [] },
      wake: {
        sql: waits.dueWorkflowContinuationsSql(),
        params: ['2026-01-01T00:00:00.000Z', 25, 0],
      },
      startHolders: { sql: users.startHoldersSql(), params: [] },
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
    // The history is 30,000 runs. Admission, the checkout's holder read and the wake pass may
    // read the live runs and candidates (running, paused, the due schedule and the first test's
    // live run).
    const live = 6 + 2000 + 1 + 1;
    const historyReads = async (): Promise<[string, { work: number; seqScans: number }][]> => {
      const offenders: [string, { work: number; seqScans: number }][] = [];
      for (const [name, { sql, params }] of Object.entries(queries)) {
        const explained = await db.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          params
        );
        const work = runTableWork(explained.rows[0]['QUERY PLAN'][0].Plan);
        if (work.seqScans > 0 || work.work > live) offenders.push([name, work]);
      }
      return offenders;
    };
    expect(await historyReads()).toEqual([]);
    await db.query('ANALYZE remote_agent_workflow_runs');
    expect(await historyReads()).toEqual([]);
  });

  /** Not judged by the checkout rule, so its claim can hold the admission lock shared. */
  const readOnly = { mutatesCheckout: false };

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
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 1797 AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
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

  /** Stop the next transaction at `after` (see `gate`): `reached` resolves there, `resume` lets it go on. */
  function stopAt(after: string): { reached: Promise<void>; resume: () => void } {
    let reach!: () => void;
    const reached = new Promise<void>(resolve => (reach = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => (resume = resolve));
    gate = {
      after,
      stop: () => {
        reach();
        return resumed;
      },
    };
    return { reached, resume };
  }

  test('a claim of a run that does not mutate its checkout waits on no other reader of the admission lock', async () => {
    const [id] = await pendingRuns(1);
    const release = await holdAdmission('shared');
    const stop = { done: false };
    try {
      const first = await Promise.race([
        transitions.claimPendingWorkflowRun(id, undefined, readOnly),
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
    const { reached: atCommit, resume } = stopAt('commit');
    let set: Promise<unknown> | undefined;
    try {
      const claim = transitions.claimPendingWorkflowRun(id);
      await atCommit;
      set = hold.setHold({ target: { scope: 'install' }, setBy: 'test', reason: null });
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
        StartHeldError
      );
    } finally {
      gate = undefined;
      resume();
      await set?.catch(() => undefined);
      await hold.withdrawHold({ scope: 'install' });
    }
  });

  test('a claim waiting on hold set that has written but not committed is refused', async () => {
    const [id] = await pendingRuns(1);
    const { reached: atCommit, resume } = stopAt('commit');
    let set: Promise<unknown> | undefined;
    try {
      set = hold.setHold({ target: { scope: 'install' }, setBy: 'test', reason: null });
      await atCommit;
      const claim = transitions.claimPendingWorkflowRun(id);
      claim.catch(() => undefined);
      const stop = { done: false };
      const first = await Promise.race([admissionWaiter(stop), claim.then(() => 'claimed')]);
      stop.done = true;
      expect(first).toBe('waiting');
      resume();
      await set;
      await expect(claim).rejects.toBeInstanceOf(StartHeldError);
    } finally {
      gate = undefined;
      resume();
      await set?.catch(() => undefined);
      await hold.withdrawHold({ scope: 'install' });
    }
  });

  test('a claim waits for another claim of its checkout that has not committed, and is refused', async () => {
    const [first, second] = await pendingRuns(2);
    const { reached: atCommit, resume } = stopAt('commit');
    const stop = { done: false };
    try {
      const winner = transitions.claimPendingWorkflowRun(first, '/checkout/uncommitted');
      await atCommit;
      gate = undefined;
      const loser = transitions.claimPendingWorkflowRun(second, '/checkout/uncommitted');
      loser.catch(() => undefined);
      expect(await Promise.race([admissionWaiter(stop), loser.then(() => 'claimed')])).toBe(
        'waiting'
      );
      resume();
      expect((await winner)?.status).toBe('running');
      await expect(loser).rejects.toMatchObject({ name: 'CheckoutHeldError', holderRunId: first });
    } finally {
      stop.done = true;
      gate = undefined;
      resume();
      await db.query("UPDATE remote_agent_workflow_runs SET status = 'cancelled' WHERE id = $1", [
        first,
      ]);
    }
  });

  test('a hold set while a capped claim moves from the shared lock to the exclusive one refuses it', async () => {
    const [id] = await pendingRuns(1);
    // The claim reads no limit, then waits for the shared lock while a limit is written: once
    // granted it finds the limit and gives the shared lock up for the exclusive one.
    const blocker = await holdAdmission('exclusive');
    // Stop the claim right after it gave up the shared lock, before it asks for the exclusive one.
    const { reached: released, resume } = stopAt('ROLLBACK TO SAVEPOINT');
    try {
      const claim = transitions.claimPendingWorkflowRun(id, undefined, readOnly);
      claim.catch(() => undefined);
      expect(await admissionWaiter({ done: false })).toBe('waiting');
      await writeRunLimit(1000);
      await blocker();
      await released;
      await hold.setHold({ target: { scope: 'install' }, setBy: 'test', reason: null });
      resume();
      await expect(claim).rejects.toBeInstanceOf(StartHeldError);
    } finally {
      gate = undefined;
      resume();
      await blocker();
      await hold.withdrawHold({ scope: 'install' });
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
      const claim = transitions.claimPendingWorkflowRun(id, undefined, readOnly);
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

  test('a transaction its own process stalls while it holds the admission lock is a warning naming both', async () => {
    warnings.length = 0;
    await db.withTransaction(async query => {
      nameTransaction(query, 'test.stall');
      await slots.lockAdmission(query);
      // A busy event loop: nothing runs, and the open transaction waits for this process.
      const until = performance.now() + 1100;
      while (performance.now() < until);
      await query('SELECT 1');
    });
    const stalled = warnings.filter(([, event]) => event === 'db.postgres_transaction_stalled');
    expect(stalled).toHaveLength(1);
    const fields = stalled[0]?.[0] as Record<string, unknown>;
    // BEGIN, the lock, SELECT 1 and COMMIT. No SQL text or parameters.
    expect(Object.keys(fields).sort()).toEqual([
      'advisoryLocks',
      'eventLoopDelayMs',
      'longestGapMs',
      'name',
      'statements',
      'totalMs',
    ]);
    expect(fields).toMatchObject({
      name: 'test.stall',
      advisoryLocks: [`${slots.ADMISSION_LOCK_KEY}:exclusive`],
      statements: 4,
    });
    expect(fields.longestGapMs as number).toBeGreaterThanOrEqual(1100);
  });

  test('a transaction whose result waits on a blocked event loop is a warning naming the lock', async () => {
    warnings.length = 0;
    await db.withTransaction(async query => {
      nameTransaction(query, 'test.starved');
      await slots.lockAdmission(query);
      // The loop blocks while the statement is in flight: its result waits on the socket, the
      // server shows the transaction idle, and no time falls between two statements.
      setTimeout(() => {
        const until = performance.now() + 1100;
        while (performance.now() < until);
      }, 5);
      await query('SELECT pg_sleep(0.02)');
    });
    const stalled = warnings.filter(([, event]) => event === 'db.postgres_transaction_stalled');
    expect(stalled).toHaveLength(1);
    const fields = stalled[0]?.[0] as Record<string, unknown>;
    expect(fields).toMatchObject({
      name: 'test.starved',
      advisoryLocks: [`${slots.ADMISSION_LOCK_KEY}:exclusive`],
    });
    expect(fields.eventLoopDelayMs as number).toBeGreaterThanOrEqual(1000);
    expect(fields.longestGapMs as number).toBeLessThan(1000);
  });

  test('a transaction that only waits on the server for a second is not a warning', async () => {
    warnings.length = 0;
    await db.withTransaction(async query => {
      await query('SELECT pg_sleep(1.1)');
    });
    expect(warnings).toEqual([]);
  });

  test('a held claim reports the hold even when the run limit config is broken', async () => {
    const [id] = await pendingRuns(1);
    await hold.setHold({ target: { scope: 'install' }, setBy: 'test', reason: null });
    await writeRunLimit(0);
    try {
      await expect(transitions.claimPendingWorkflowRun(id)).rejects.toBeInstanceOf(StartHeldError);
    } finally {
      await writeRunLimit(undefined);
      await hold.withdrawHold({ scope: 'install' });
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
      const shared = await pendingRuns(4);
      const exclusive = await pendingRuns(3, itemId);
      const settled = await Promise.allSettled([
        ...shared.map(id => transitions.claimPendingWorkflowRun(id, undefined, readOnly)),
        ...exclusive.map(id => transitions.claimPendingWorkflowRun(id)),
      ]);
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
