// @archon-test-isolated
// @archon-test-postgres
import { toolCallAttentionContract } from './tool-call-attention.contract';
/**
 * Integration tests: workflow-run queries that behave differently on a REAL Postgres
 * server than on SQLite.
 *
 * The unit suite mocks the pg driver and the other real-database suites run SQLite, so
 * Postgres-only semantics execute only here:
 * - a `null` in a run-metadata patch must clear the key, as the SQLite merge does.
 *   Plain `||` stores the null, which leaves `metadata.stop_reason: null` on a resumed
 *   run and breaks the API contract that declares the key absent-or-object.
 * - run ids are a uuid column, so a short-id prefix lookup must compare them as text;
 *   Postgres has no LIKE operator for uuid, and a lookup by an id that is no uuid finds no
 *   run where Postgres would refuse the comparison.
 * - a metadata merge locks its row, so an overlapping merge waits for it. SQLite has no row lock.
 *
 * Opt-in via ARCHON_TEST_PG_URL (postgres://user:pass@host:port/db). The test creates
 * and drops its own scratch database; the database named in the URL is only used to
 * reach the server.
 */
import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import type { Pool as PgPool } from 'pg';
import { currentExecutionOwner } from '@archon/workflows/store';
import { lockWaiters } from '../test/lock-waiters';
import type { TransactionQuery } from './resource-slots';

const workflowWarnings = mock((_context: unknown, _message: string) => {});
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  BUNDLED_IS_BINARY: false,
  createLogger: () => ({
    info() {},
    warn: workflowWarnings,
    error() {},
    debug() {},
    trace() {},
    fatal() {},
  }),
  // Named imports of ./workflows; unused by the paths under test.
  isTelemetryDisabled: () => true,
  captureWorkflowTerminal: () => undefined,
}));

/** The warning a write that replaced unreadable metadata logs, apart from a read's. */
const replaced = (id: string) => ({ workflowRunId: id, action: 'replaced' });

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const SCRATCH_DB = 'archon_pg_workflows_test';

describe.skipIf(!baseUrl)('workflow runs — real Postgres behavior', () => {
  let admin: PgPool;
  let db: import('./adapters/postgres').PostgresAdapter;
  let workflows: typeof import('./workflows');
  let mergePatch: (query: TransactionQuery, id: string, patch: object) => Promise<unknown>;
  let conversationId: string;
  let scratchUrl: string;

  beforeAll(async () => {
    const { Pool } = await import('pg');
    admin = new Pool({ connectionString: baseUrl });
    // SCRATCH_DB is a compile-time constant, safe to inline as an identifier.
    await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${SCRATCH_DB}"`);
    const scratch = new URL(baseUrl!);
    scratch.pathname = `/${SCRATCH_DB}`;
    scratchUrl = scratch.toString();

    const { PostgresAdapter, postgresDialect } = await import('./adapters/postgres');
    db = new PostgresAdapter(scratchUrl);

    mock.module('./connection', () => ({
      pool: db,
      getDatabase: () => db,
      getDialect: () => postgresDialect,
      getDatabaseType: () => 'postgresql',
      getDbNotificationListener: () => db,
    }));

    workflows = await import('./workflows');
    const { mergeMetadata } = await import('./metadata-merge');
    mergePatch = (query, id, patch) =>
      mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
            SET metadata = ${postgresDialect.jsonMerge('metadata', 2)} WHERE id = $1`,
        [id, JSON.stringify(patch)],
        { query }
      );
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', 'metadata-merge') RETURNING id`
    );
    conversationId = rows[0].id;
  });

  afterAll(async () => {
    await db?.close();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`);
      await admin.end();
    }
  });

  toolCallAttentionContract(
    () => db,
    () => workflows
  );

  test.each(['direct', 'parent'] as const)(
    '%s paused selection filters by project before limiting and leaves runs intact',
    async association => {
      const chat = crypto.randomUUID();
      const worker = crypto.randomUUID();
      const projectA = crypto.randomUUID();
      const projectB = crypto.randomUUID();
      const emptyProject = crypto.randomUUID();
      for (const id of [projectA, projectB, emptyProject]) {
        await db.query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1::uuid, $1::text, '/tmp')",
          [id]
        );
      }
      for (const id of [chat, worker]) {
        await db.query(
          "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1::uuid, 'test', $1::text)",
          [id]
        );
      }
      const newerA = crypto.randomUUID();
      const olderB = crypto.randomUUID();
      for (const [id, project, startedAt] of [
        [newerA, projectA, '2026-10-21T11:00:00Z'],
        [olderB, projectB, '2026-10-21T10:00:00Z'],
      ]) {
        await db.query(
          `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, parent_conversation_id, codebase_id, workflow_name, user_message, status, started_at)
           VALUES ($1, $2, $3, $4, 'test', '', 'paused', $5::timestamptz)`,
          [
            id,
            association === 'direct' ? chat : worker,
            association === 'direct' ? null : chat,
            project,
            startedAt,
          ]
        );
      }
      const stored = async () =>
        (
          await db.query(
            'SELECT * FROM remote_agent_workflow_runs WHERE id IN ($1, $2) ORDER BY id',
            [newerA, olderB]
          )
        ).rows;
      const before = await stored();
      expect((await workflows.getPausedWorkflowRun(chat, projectB))?.id).toBe(olderB);
      expect((await workflows.getPausedWorkflowRun(chat, projectA))?.id).toBe(newerA);
      expect(await workflows.getPausedWorkflowRun(chat, emptyProject)).toBeNull();
      expect((await workflows.getPausedWorkflowRun(chat))?.id).toBe(newerA);
      expect(await stored()).toEqual(before);
    }
  );

  test('an attention write from another connection wakes an attached waiter through NOTIFY', async () => {
    const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
    mock.module('../services/run-live-owner', () => ({
      ...realRunLiveOwner,
      isRunOwnedByThisProcess: () => false,
      watchRunLiveOwner: async () => ({ kind: 'attached', handle: { unsubscribe() {} } }),
    }));
    const { waitForRunAttention } = await import('../services/run-attention-watch');
    const { createAttentionSequenceWatcher } = await import('./attention-sequence');
    const { PostgresAdapter } = await import('./adapters/postgres');
    // The watcher listens on a pool of its own, as another process would.
    const listening = new PostgresAdapter(scratchUrl);
    // Never read on a timer: only the NOTIFY can wake the waiter before its deadline.
    const subscribeAttention = createAttentionSequenceWatcher(
      () => ({ db: listening, listener: listening }),
      { readMs: 60_000 }
    );
    const id = await seed('running', {});
    let attached: (() => void) | undefined;
    const ready = new Promise<void>(resolve => {
      attached = resolve;
    });
    const waiting = waitForRunAttention({ ...workflows, subscribeAttention }, id, {
      deadlineMs: 3000,
      pollIntervalMs: 60000,
      onAttached: () => {
        attached?.();
      },
    });
    await ready;
    const writtenAt = Date.now();
    await workflows.setToolCallAttention(id, 's', [
      {
        streamId: 's',
        nodeId: 'implement',
        provider: 'codex',
        toolCallId: 'tool',
        name: 'bash',
        startedAt: '2026-10-01T00:00:00.000Z',
        lastProgressAt: '2026-10-01T00:00:00.000Z',
        raisedAt: '2026-10-01T00:30:00.000Z',
        thresholdMs: 1800000,
      },
    ]);
    expect(await waiting).toMatchObject({
      kind: 'attention',
      attention: { kind: 'stalled_tool_calls', runId: id, status: 'running' },
    });
    // Well inside the deadline: the NOTIFY woke it.
    expect(Date.now() - writtenAt).toBeLessThan(1000);
    await listening.close();
  });

  async function seed(status: string, metadata: Record<string, unknown>): Promise<string> {
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, workflow_name, user_message, status, metadata)
       VALUES ($1, $2, 'test', '', $3, $4::jsonb)`,
      [id, conversationId, status, JSON.stringify(metadata)]
    );
    return id;
  }

  async function storedMetadata(id: string): Promise<Record<string, unknown>> {
    const { rows } = await db.query<{ metadata: Record<string, unknown> }>(
      'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [id]
    );
    return rows[0].metadata;
  }

  test('a stale metadata patch leaves the legacy value alone and a matching patch warns', async () => {
    const id = await seed('pending', {});
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      '[1]',
      id,
    ]);

    expect(await workflows.updateWorkflowRunMetadataIfRunning(id, { stale: true })).toBe(false);
    expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect((await storedMetadata(id)) as unknown).toEqual([1]);
    await workflows.updateWorkflowRun(id, { status: 'running' });

    expect(await workflows.updateWorkflowRunMetadataIfRunning(id, { a: 1 })).toBe(true);
    expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(await storedMetadata(id)).toEqual({ a: 1 });

    const warnings = workflowWarnings.mock.calls.length;
    await workflows.updateWorkflowRun(id, { metadata: { b: 2 } });
    expect(workflowWarnings.mock.calls.length).toBe(warnings);
    expect(await storedMetadata(id)).toEqual({ a: 1, b: 2 });
  });

  test('two overlapping merges on one run keep both keys, and only the first replaces the old value', async () => {
    const id = await seed('running', {});
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      '[1]',
      id,
    ]);
    workflowWarnings.mockClear();

    let second: Promise<void> | undefined;
    await db.withTransaction(async query => {
      await mergePatch(query, id, { a: 1 });
      second = workflows.updateWorkflowRun(id, { metadata: { b: 2 } });
      // Awaited below; this keeps a failed wait for the lock from leaving it unhandled.
      second.catch(() => undefined);
      await lockWaiters(db, 1);
    });
    await second;

    expect(await storedMetadata(id)).toEqual({ a: 1, b: 2 });
    // The UPDATE alone keeps both keys. The lock taken by the read before it is what makes the
    // second merge see the first one's object, not the array that one replaced.
    expect(
      workflowWarnings.mock.calls.filter(([, message]) => message === 'db.metadata_not_object')
    ).toEqual([[replaced(id), 'db.metadata_not_object']]);
  });

  test('a merge on its own holds its row lock until it writes', async () => {
    const { mergeMetadata } = await import('./metadata-merge');
    const id = await seed('running', {});
    // The lock writes its transaction's id to the row's xmax, so the UPDATE finds its own id
    // there only when the read and the write share a transaction.
    await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id },
      `UPDATE remote_agent_workflow_runs
          SET metadata = jsonb_build_object('locked', xmax::text = pg_current_xact_id()::text)
        WHERE id = $1`,
      [id]
    );
    expect(await storedMetadata(id)).toEqual({ locked: true });
  });

  test("a merge inside a caller's transaction is undone with it", async () => {
    const id = await seed('running', { kept: true });
    const undone = new Error('the caller failed');
    await expect(
      db.withTransaction(async query => {
        await mergePatch(query, id, { a: 1 });
        const { rows } = await query<{ metadata: unknown }>(
          'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
          [id]
        );
        expect(rows).toEqual([{ metadata: { kept: true, a: 1 } }]);
        throw undone;
      })
    ).rejects.toBe(undone);
    expect(await storedMetadata(id)).toEqual({ kept: true });
  });

  test('resuming an interrupted run removes its stop reason and error keys', async () => {
    const id = await seed('failed', {
      error: 'Process terminated (SIGINT)',
      stop_reason: { reason: 'process_terminated', signal: 'SIGINT' },
      unrelated: 'keep me',
    });

    expect((await workflows.resumeWorkflowRun(id)).status).toBe('running');

    const metadata = await storedMetadata(id);
    expect(Object.keys(metadata)).not.toContain('stop_reason');
    expect(Object.keys(metadata)).not.toContain('error');
    expect(Object.keys(metadata)).not.toContain('continuation_retry_at');
    expect(metadata.unrelated).toBe('keep me');
  });

  test.each(['null', '[1]', '[]', '7', '"hello"', 'true', null])(
    'merging metadata into non-object stored JSONB %p stores the patch object',
    async stored => {
      const id = await seed('running', {});
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
        stored,
        id,
      ]);

      await workflows.updateWorkflowRun(id, { metadata: { a: 1, cleared: null } });

      // SQL NULL and JSONB null both read as an absent value, so replacing either is quiet.
      if (stored === null || stored === 'null') {
        expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
      } else {
        expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
      }
      expect(await storedMetadata(id)).toEqual({ a: 1 });
      expect((await workflows.getWorkflowRun(id))?.metadata).toEqual({ a: 1 });
    }
  );

  test.each(['7', '"hello"', '[1]', 'null', null])(
    'failing a run whose stored JSONB is %p records the status and the failure',
    async stored => {
      const id = await seed('running', {});
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
        stored,
        id,
      ]);

      await workflows.failWorkflowRun(id, 'node exploded', {
        exitReason: 'process_terminated',
        signal: 'SIGINT',
      });

      expect((await workflows.getWorkflowRun(id))?.status).toBe('failed');
      expect(await storedMetadata(id)).toEqual({
        error: 'node exploded',
        run_failed: true,
        stop_reason: { reason: 'process_terminated', signal: 'SIGINT' },
      });
    }
  );

  test.each(['7', '\"hello\"', '[1]', 'null', null])(
    'claiming a pending run with stored JSONB %p persists its execution owner',
    async stored => {
      const id = await seed('pending', {});
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
        stored,
        id,
      ]);

      const claimed = await workflows.claimPendingWorkflowRun(id);

      expect(claimed?.status).toBe('running');
      expect(await storedMetadata(id)).toEqual({
        execution_owner: currentExecutionOwner(),
        archon_builds: [expect.objectContaining({ on: 'start' })],
      });
      if (stored !== null && stored !== 'null') {
        expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
      } else {
        expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
      }
      expect((await workflows.getWorkflowRun(id))?.status).toBe('running');
    }
  );

  test('claiming a waiting run clears its start wait and preserves unrelated keys', async () => {
    const id = await seed('pending', {
      start_wait: { kind: 'resource', since: '2026-10-01T00:00:00.000Z' },
      unrelated: { keep: null },
    });

    await workflows.claimPendingWorkflowRun(id);

    expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(await storedMetadata(id)).toEqual({
      execution_owner: currentExecutionOwner(),
      archon_builds: [expect.objectContaining({ on: 'start' })],
      unrelated: { keep: null },
    });
  });

  test.each([
    [
      'claimWriteback',
      (id: string) => workflows.claimWriteback(id),
      { writeback_apply_claimed: true },
    ],
    [
      'completeWorkflowRun',
      (id: string) => workflows.completeWorkflowRun(id, { duration_ms: 1 }, { a: 1 }),
      { a: 1 },
    ],
  ])(
    '%s warns before it replaces a non-object value stored by an older writer',
    async (_name, write, expected) => {
      const id = await seed('running', {});
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
        '[1]',
        id,
      ]);
      workflowWarnings.mockClear();

      await write(id);

      expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
      expect(await storedMetadata(id)).toMatchObject(expected);
    }
  );

  test('releasing a write-back claim warns before it replaces a non-object value', async () => {
    const id = await seed('running', {});
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
      '"x"',
      id,
    ]);
    workflowWarnings.mockClear();

    await workflows.releaseWritebackClaim(id);

    expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(Object.keys(await storedMetadata(id))).not.toContain('writeback_apply_claimed');
  });

  test('releasing a write-back claim removes the key and lets it be claimed again', async () => {
    const id = await seed('running', {});

    expect(await workflows.claimWriteback(id)).toEqual({ claimed: true });
    await workflows.releaseWritebackClaim(id);

    expect(Object.keys(await storedMetadata(id))).not.toContain('writeback_apply_claimed');
    expect(await workflows.claimWriteback(id)).toEqual({ claimed: true });
  });

  test('unknown continuation prefixes produce typed refusals for both modes', async () => {
    const { resolveRunContinuation, WorkflowContinuationError } = await import(
      '../operations/workflow-continuation'
    );
    const codebaseId = crypto.randomUUID();
    for (const reference of ['deadbeef', 'unknown', '   ']) {
      for (const declaration of [{ adoptRunId: reference }, { supersedesRunId: reference }]) {
        const result = resolveRunContinuation({ store: workflows, codebaseId, ...declaration });
        await expect(result).rejects.toBeInstanceOf(WorkflowContinuationError);
        await expect(result).rejects.toThrow(`'${reference}'`);
      }
    }
  });

  test('a run is found by the short id shown in listings', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO remote_agent_codebases (name, default_cwd) VALUES ('prefix', '/tmp') RETURNING id`
    );
    const id = await seed('paused', {});
    await db.query('UPDATE remote_agent_workflow_runs SET codebase_id = $1 WHERE id = $2', [
      rows[0].id,
      id,
    ]);

    const runs = await workflows.findWorkflowRunsByIdPrefix(id.slice(0, 8), rows[0].id);

    expect(runs.map(r => r.id)).toEqual([id]);
  });
  test('a run id that is no uuid names no run, so a run target refuses it as unknown_run', async () => {
    expect(await workflows.getWorkflowRun('no-such-run')).toBeNull();
    const { resolveRunTarget } = await import('../operations/run-target');
    const target = await resolveRunTarget(
      {
        runTargets: {
          store: {
            getWorkflowRun: workflows.getWorkflowRun,
            getItemRuns: () => Promise.reject(new Error('a run id reads no item')),
            getResourceStartRequest: () => Promise.reject(new Error('no uuid, so no start')),
            getStartReceipt: () => Promise.reject(new Error('no uuid, so no start')),
            findStart: () => Promise.reject(new Error('no uuid, so no start')),
          },
          codebases: {
            listCodebaseClaims: () => Promise.reject(new Error('a run id names no project')),
          },
        },
      },
      { run: 'abc12345' },
      { applies: () => true, statePhrase: 'any', takesAll: true }
    );
    expect(target).toMatchObject({ ok: false, refusal: { code: 'unknown_run' } });
  });

  test('reset refusal rolls back the locked snapshot without events', async () => {
    const { RunActionForbiddenError } = await import('../operations/run-authorization');
    const paused = await seed('paused', {});
    const failed = await seed('failed', {});
    const error = new RunActionForbiddenError('abandon', 'starter');
    await expect(
      workflows.cancelResumableRunsForConversation(conversationId, runs => {
        expect(runs.some(run => run.id === paused)).toBe(true);
        expect(runs.some(run => run.id === failed)).toBe(true);
        throw error;
      })
    ).rejects.toBe(error);
    expect((await workflows.getWorkflowRun(paused))?.status).toBe('paused');
    expect((await workflows.getWorkflowRun(failed))?.status).toBe('failed');
    const events = await db.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM remote_agent_workflow_events WHERE workflow_run_id IN ($1, $2)',
      [paused, failed]
    );
    expect(Number(events.rows[0].count)).toBe(0);
  });
});
