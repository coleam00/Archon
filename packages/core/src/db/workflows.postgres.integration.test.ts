// @archon-test-isolated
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
 *   Postgres has no LIKE operator for uuid.
 *
 * Opt-in via ARCHON_TEST_PG_URL (postgres://user:pass@host:port/db). The test creates
 * and drops its own scratch database; the database named in the URL is only used to
 * reach the server.
 */
import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import type { Pool as PgPool } from 'pg';

const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  BUNDLED_IS_BINARY: false,
  createLogger: () => ({
    info() {},
    warn() {},
    error() {},
    debug() {},
    trace() {},
    fatal() {},
  }),
  // Named imports of ./workflows; unused by the paths under test.
  captureApprovalResolved: () => undefined,
  isTelemetryDisabled: () => true,
  captureWorkflowTerminal: () => undefined,
}));

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const SCRATCH_DB = 'archon_pg_workflows_test';

describe.skipIf(!baseUrl)('workflow runs — real Postgres behavior', () => {
  let admin: PgPool;
  let db: import('./adapters/postgres').PostgresAdapter;
  let workflows: typeof import('./workflows');
  let conversationId: string;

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
      getDbNotificationListener: () => db,
    }));

    workflows = await import('./workflows');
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

  test('a durable attention notification wakes an attached waiter before its poll', async () => {
    const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
    mock.module('../services/run-live-owner', () => ({
      ...realRunLiveOwner,
      isRunOwnedByThisProcess: () => false,
      watchRunLiveOwner: async () => ({ kind: 'attached', handle: { unsubscribe() {} } }),
    }));
    const { waitForRunAttention } = await import('../services/run-attention-watch');
    const { WORKFLOW_EVENT_NOTIFY_CHANNEL } = await import('./adapters/types');
    const id = await seed('running', {});
    let attached: (() => void) | undefined;
    const ready = new Promise<void>(resolve => {
      attached = resolve;
    });
    const waiting = waitForRunAttention(workflows, id, {
      doorbell: (runId, onDoorbell) =>
        db.listen(
          WORKFLOW_EVENT_NOTIFY_CHANNEL,
          payload => {
            if (payload === runId) onDoorbell();
          },
          () => undefined
        ),
      deadlineMs: 3000,
      pollIntervalMs: 60000,
      onAttached: () => {
        attached?.();
      },
    });
    await ready;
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

  test.each(['resolve', 'cancel'] as const)(
    '%s checks the expected occurrence atomically',
    async mode => {
      const approval = { nodeId: 'later', pauseId: 'current', message: 'Choose', type: 'approval' };
      const id = await seed('paused', { approval });
      const resolve = (expectedNodeId: string | { nodeId: string; pauseId: string }) =>
        mode === 'resolve'
          ? workflows.resolveApprovalGate(
              id,
              { approval: { ...approval, resolved: 'approved' } },
              [],
              expectedNodeId
            )
          : workflows.resolveAndCancelApprovalGate(id, [], { step_name: 'later' }, expectedNodeId);
      expect(await resolve('earlier')).toEqual({ resolved: false });
      expect((await workflows.getWorkflowRun(id))?.metadata.approval).toEqual(approval);
      expect((await workflows.getWorkflowRun(id))?.status).toBe('paused');
      expect(await resolve('later')).toEqual({ resolved: false });
      expect(await resolve({ nodeId: 'later', pauseId: 'old' })).toEqual({ resolved: false });
      expect(await resolve({ nodeId: 'later', pauseId: 'current' })).toEqual({ resolved: true });
      expect((await workflows.getWorkflowRun(id))?.status).toBe(
        mode === 'resolve' ? 'paused' : 'cancelled'
      );
    }
  );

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
    'claiming a pending run whose stored JSONB is %p starts it and clears the start wait',
    async stored => {
      const id = await seed('pending', {});
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1::jsonb WHERE id = $2', [
        stored,
        id,
      ]);

      const claimed = await workflows.claimPendingWorkflowRun(id);

      expect(claimed?.status).toBe('running');
      expect(await storedMetadata(id)).not.toHaveProperty('start_wait');
      expect((await workflows.getWorkflowRun(id))?.status).toBe('running');
    }
  );

  test('releasing a write-back claim removes the key and lets it be claimed again', async () => {
    const id = await seed('running', {});

    expect(await workflows.claimWriteback(id)).toEqual({ claimed: true });
    await workflows.releaseWritebackClaim(id);

    expect(Object.keys(await storedMetadata(id))).not.toContain('writeback_apply_claimed');
    expect(await workflows.claimWriteback(id)).toEqual({ claimed: true });
  });

  test('concurrent gate pauses keep one owner', async () => {
    const id = await seed('running', { unrelated: 'keep' });
    const first = { nodeId: 'first', type: 'approval' as const, message: 'Review first' };
    const second = { ...first, nodeId: 'second', message: 'Review second' };
    const results = await Promise.allSettled([
      ...[first, second].map(context =>
        workflows.pauseWorkflowRun(id, context, undefined, {
          workflow_run_id: id,
          step_name: context.nodeId,
          event_type: 'node_suspended',
          data: { suspend_point: 'approval' },
        })
      ),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const active = results[0].status === 'fulfilled' ? first : second;
    expect((await workflows.getWorkflowRun(id))!.metadata.approval).toEqual(active);
    const suspended = await db.query<{ step_name: string }>(
      "SELECT step_name FROM remote_agent_workflow_events WHERE workflow_run_id = $1 AND event_type = 'node_suspended'",
      [id]
    );
    expect(suspended.rows.map(row => row.step_name)).toEqual([active.nodeId]);
    expect((await storedMetadata(id)).unrelated).toBe('keep');
    expect(
      await workflows.resolveApprovalGate(id, { approval: { ...active, resolved: 'approved' } }, [])
    ).toEqual({ resolved: true });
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
