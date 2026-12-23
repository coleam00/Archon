// @archon-test-isolated
/**
 * Integration test: resumeWorkflowRun against a REAL bun:sqlite database.
 *
 * The mock-based workflow-run-resume.test.ts asserts SQL substrings but cannot catch a
 * mis-bound parameter or the dialect-specific date arithmetic — which is exactly
 * how the CAS `$2`-unbound bug (PR #1830 review C1) slipped through. This runs
 * the actual function against a real SqliteAdapter so the orphan-recovery arm and
 * the `datetime('now','-N days')` comparison are executed end-to-end.
 *
 * Runs in its own `bun test` invocation (declared by @archon-test-isolated) — it mock.module's
 * ./connection with a real adapter, conflicting with the fake in the mock-based workflow-run-*.test.ts suites.
 */
import { describe, test, expect, mock, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRunArtifactsDirForRoot } from '@archon/paths/archon-paths';
import { trackTempRoots, removeTempTree } from '@archon/paths/test-utils';
import {
  terminalRecordSchema,
  RUN_GRAPH_METADATA_KEY,
} from '@archon/workflows/schemas/terminal-record';
import { getTerminalRecord } from '@archon/workflows/terminal-record';
import { isWorkflowWaitContext, readRunStopReason } from '@archon/workflows/schemas/workflow-run';
import type { OwnerlessResumeCursor } from '@archon/workflows/store';
import { loggedText } from '../test/mocks/logger';

const workflowWarnings = mock((_context: unknown, _message: string) => {});
/** The warning a write that replaced unreadable metadata logs, apart from a read's. */
const replaced = (id: string) => ({ workflowRunId: id, action: 'replaced' });
// Every other level, so a test can check that nothing logged carries metadata contents.
const otherDiagnostics = mock((..._args: unknown[]) => {});

const actualPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...actualPaths,
  createLogger: () => ({
    info: otherDiagnostics,
    warn: workflowWarnings,
    error: otherDiagnostics,
    debug: otherDiagnostics,
    trace: otherDiagnostics,
    fatal: otherDiagnostics,
  }),
  // Consumed by workflow-operations (gate-staging tests below).
  // Terminal writers report telemetry; its behavior is covered by
  // workflow-terminal-telemetry.integration.test.ts.
  isTelemetryDisabled: () => true,
  captureWorkflowTerminal: () => undefined,
}));

const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');
const trackTempRoot = trackTempRoots();
const initialArchonHome = process.env.ARCHON_HOME;
afterEach(() => {
  if (initialArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = initialArchonHome;
});

mock.module('./connection', () => ({
  pool: db,
  // The CAS writers run their UPDATE + audit-event INSERT inside one withTransaction
  // (#2146): hand them the real adapter so the transaction is exercised end-to-end.
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const {
  resumeWorkflowRun,
  cancelWorkflowRun,
  cancelFanOutRun,
  pauseWorkflowRunForWait,
  clearWorkflowWaitContext,
  listWorkflowEventSignalCandidates,
  getWorkflowRun,
  cancelResumableRunsForConversation,
  completeWorkflowRun,
  failWorkflowRun,
  releaseRunForUnreadableSource,
  WorkflowNotResumableError,
} = await import('./workflows');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { signalWorkflowWait, deferWorkflowContinuation, listDueWorkflowContinuations } =
  createWorkflowStore();
const workflowDb = await import('./workflows');

// workflow_runs.conversation_id is NOT NULL with an enforced FK — seed a parent.
await db.query(
  `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
   VALUES ('conv-1', 'web', 'conv-1-platform')`,
  []
);

/** Insert a run with an explicit status and a SQL expression for last_activity_at. */
async function seed(
  id: string,
  status: string,
  lastActivityExpr: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, workflow_name, conversation_id, user_message, status, started_at, last_activity_at, metadata)
     VALUES ($1, 'wf', 'conv-1', 'msg', $2, datetime('now'), ${lastActivityExpr}, $3)`,
    [id, status, JSON.stringify(metadata)]
  );
}

describe('resumeWorkflowRun — real SQLite (CAS + orphan recovery)', () => {
  test('clears the stop reason when resuming, so a completed run stops claiming an interrupt', async () => {
    // Left behind, the reason would outlive the stop it describes: the run resumes,
    // completes, and still reports that the operator interrupted it — the #2329 defect
    // that metadata.error already had, through the same key. Real SQLite matters here:
    // the null in the patch must REMOVE the key rather than store a JSON null, and only
    // an actual database proves which one happened.
    await seed('failed-interrupted', 'failed', "datetime('now')", {
      error: 'Process terminated (SIGINT)',
      stop_reason: { reason: 'process_terminated', signal: 'SIGINT' },
      unrelated: 'keep me',
    });

    expect((await resumeWorkflowRun('failed-interrupted')).status).toBe('running');

    const after = await getWorkflowRun('failed-interrupted');
    expect(readRunStopReason(after?.metadata)).toBeUndefined();
    // Merge, not replace: the clear takes the stop reason and nothing else.
    expect(after?.metadata.unrelated).toBe('keep me');
  });

  test('rolls back the clear when the audit-event write fails', async () => {
    // The preservation is only worth anything if it cannot be skipped: a failed
    // event INSERT must roll the clear back, leaving the run resumable with its
    // error intact rather than erasing it with no record.
    await seed('resume-atomic', 'failed', "datetime('now')", { error: 'boom' });

    // Break the event INSERT by removing the table for the duration of the call.
    await db.query('ALTER TABLE remote_agent_workflow_events RENAME TO events_stash', []);
    try {
      await expect(resumeWorkflowRun('resume-atomic')).rejects.toThrow(
        /Failed to resume workflow run/
      );
    } finally {
      await db.query('ALTER TABLE events_stash RENAME TO remote_agent_workflow_events', []);
    }

    const after = await getWorkflowRun('resume-atomic');
    expect(after?.status).toBe('failed');
    expect(after?.metadata.error).toBe('boom');
  });

  test('throws not-found for a missing run', async () => {
    await expect(resumeWorkflowRun('ghost')).rejects.toThrow('Workflow run not found (id: ghost)');
  });

  describe('an ownerless resume of a running run with malformed metadata', () => {
    const ownerless = (id: string, executionClaim: string | null): OwnerlessResumeCursor => ({
      kind: 'ownerless',
      executionClaim,
      // Stands in for the lease `startRunLiveOwner` mints; the store only reads these two members.
      lease: { runId: id, isHeld: () => true } as unknown as OwnerlessResumeCursor['lease'],
    });
    const seedMalformed = async (id: string): Promise<void> => {
      await seed(id, 'running', "datetime('now')");
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        'not json{',
        id,
      ]);
    };

    test('reads the text as no execution claim and records a fresh one', async () => {
      await seedMalformed('resume-malformed-unclaimed');

      const resumed = await resumeWorkflowRun(
        'resume-malformed-unclaimed',
        ownerless('resume-malformed-unclaimed', null)
      );

      expect(resumed.status).toBe('running');
      expect(typeof resumed.metadata.execution_claim).toBe('string');
    });

    test('still refuses when the caller expects a specific non-null claim', async () => {
      await seedMalformed('resume-malformed-claimed');

      await expect(
        resumeWorkflowRun(
          'resume-malformed-claimed',
          ownerless('resume-malformed-claimed', 'claim-of-the-pass')
        )
      ).rejects.toBeInstanceOf(WorkflowNotResumableError);
      const stored = await db.query<{ metadata: string }>(
        'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
        ['resume-malformed-claimed']
      );
      expect(stored.rows[0]?.metadata).toBe('not json{');
    });
  });
});

describe('cancelResumableRunsForConversation — real SQLite', () => {
  test('cancels paused and failed runs once across a running status gap (#2731 R4)', async () => {
    await db.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ('conv-reset-gap', 'web', 'conv-reset-gap-platform')`,
      []
    );
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status, started_at, metadata)
       VALUES
         ('reset-a', 'wf', 'conv-reset-gap', 'msg', 'paused', datetime('now', '-3 seconds'), '{}')`,
      []
    );
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status, started_at, metadata, parent_run_id)
       VALUES
         ('reset-b', 'wf', 'conv-reset-gap', 'msg', 'running', datetime('now', '-2 seconds'), '{}', 'reset-a'),
         ('reset-c', 'wf', 'conv-reset-gap', 'msg', 'failed', datetime('now', '-1 second'), '{}', 'reset-b')`,
      []
    );

    const cancelled = await cancelResumableRunsForConversation('conv-reset-gap');

    expect(cancelled.map(run => run.id).sort()).toEqual(['reset-a', 'reset-c']);
    const final = await db.query<{ id: string; status: string; completed_at: string | null }>(
      `SELECT id, status, completed_at FROM remote_agent_workflow_runs
       WHERE conversation_id = $1 ORDER BY id`,
      ['conv-reset-gap']
    );
    expect(final.rows).toEqual([
      { id: 'reset-a', status: 'cancelled', completed_at: expect.any(String) },
      { id: 'reset-b', status: 'running', completed_at: null },
      { id: 'reset-c', status: 'cancelled', completed_at: expect.any(String) },
    ]);
    const events = await db.query<{ workflow_run_id: string }>(
      `SELECT workflow_run_id FROM remote_agent_workflow_events
       WHERE workflow_run_id IN ('reset-a', 'reset-b', 'reset-c')
         AND event_type = 'workflow_cancelled'
       ORDER BY workflow_run_id`,
      []
    );
    expect(events.rows).toEqual([{ workflow_run_id: 'reset-a' }, { workflow_run_id: 'reset-c' }]);
    expect((await terminalRecord('reset-a')).status).toBe('cancelled');
    expect((await terminalRecord('reset-c')).status).toBe('cancelled');
  });

  test('rolls back every cancellation when an event cannot be stored', async () => {
    await seed('reset-atomic-a', 'paused', "datetime('now')");
    await seed('reset-atomic-b', 'failed', "datetime('now')");

    await db.query('ALTER TABLE remote_agent_workflow_events RENAME TO events_stash', []);
    try {
      await expect(cancelResumableRunsForConversation('conv-1')).rejects.toThrow(
        'Failed to cancel resumable runs for conversation'
      );
    } finally {
      await db.query('ALTER TABLE events_stash RENAME TO remote_agent_workflow_events', []);
    }

    const runs = await db.query<{ id: string; status: string; completed_at: string | null }>(
      `SELECT id, status, completed_at FROM remote_agent_workflow_runs
       WHERE id IN ('reset-atomic-a', 'reset-atomic-b') ORDER BY id`,
      []
    );
    expect(runs.rows).toEqual([
      { id: 'reset-atomic-a', status: 'paused', completed_at: null },
      { id: 'reset-atomic-b', status: 'failed', completed_at: null },
    ]);
  });
});

/** Count workflow_events rows of a given type for a run (atomicity assertions). */
async function countEvents(runId: string, eventType: string): Promise<number> {
  const result = await db.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM remote_agent_workflow_events
     WHERE workflow_run_id = $1 AND event_type = $2`,
    [runId, eventType]
  );
  return Number(result.rows[0]?.cnt ?? 0);
}

describe('terminal workflow transitions — real SQLite', () => {
  test.each(['completed', 'cancelled'] as const)(
    'malformed metadata does not prevent %s without a metadata merge',
    async status => {
      const runId = `terminal-malformed-${status}`;
      // Bun's parse error quotes the unexpected token, so a logged SyntaxError would carry it.
      const rawMetadata = '{"private": leakmarker}';
      await seed(runId, 'running', "datetime('now')");
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        rawMetadata,
        runId,
      ]);
      expect((await getWorkflowRun(runId))?.metadata).toEqual({});
      if (status === 'completed') await completeWorkflowRun(runId, { duration_ms: 5 });
      else await expect(cancelWorkflowRun(runId)).resolves.toEqual({ cancelled: true });
      expect((await getWorkflowRun(runId))?.status).toBe(status);
      const record = await terminalRecord(runId);
      expect(record.status).toBe(status);
      expect(record.returns).toEqual({
        availability: 'unavailable',
        node_id: null,
        reason: 'graph_unavailable',
      });
      const stored = await db.query<{ metadata: string }>(
        'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
        [runId]
      );
      expect(stored.rows[0]?.metadata).toBe(rawMetadata);
      expect(workflowWarnings).toHaveBeenCalledWith(
        { workflowRunId: runId },
        'db.metadata_not_object'
      );
      expect(loggedText(workflowWarnings, otherDiagnostics)).not.toContain('leakmarker');
    }
  );

  test.each([
    { label: 'object', raw: '{"kept":true}', expected: { kept: true } },
    // A stored null is not rewritten, but reads as the empty object WorkflowRun promises.
    { label: 'JSON null', raw: 'null', expected: {} },
    { label: 'SQL null', raw: null, expected: {} },
  ])('preserves $label metadata when reading and terminating', async ({ label, raw, expected }) => {
    const runId = `terminal-valid-${label}`;
    await seed(runId, 'running', "datetime('now')");
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      raw,
      runId,
    ]);
    expect((await getWorkflowRun(runId))?.metadata).toEqual(expected);
    await cancelWorkflowRun(runId);
    expect((await getWorkflowRun(runId))?.metadata).toEqual(expected);
    expect((await terminalRecord(runId)).status).toBe('cancelled');
    const stored = await db.query<{ metadata: string | null }>(
      'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [runId]
    );
    expect(stored.rows[0]?.metadata).toBe(raw);
  });

  test('commits completion and its matching event together', async () => {
    await seed('terminal-complete', 'running', "datetime('now')", { kept: true });
    const nodeCounts = { completed: 3, failed: 1, skipped: 0, total: 4 };

    await completeWorkflowRun(
      'terminal-complete',
      { duration_ms: 321 },
      { node_counts: nodeCounts }
    );

    const run = await getWorkflowRun('terminal-complete');
    expect(run?.status).toBe('completed');
    expect(run?.metadata).toEqual({ kept: true, node_counts: nodeCounts });
    expect((await terminalRecord('terminal-complete')).status).toBe('completed');
    expect(await countEvents('terminal-complete', 'workflow_completed')).toBe(1);
    const event = await db.query<{ data: string }>(
      `SELECT data FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type = 'workflow_completed'`,
      ['terminal-complete']
    );
    expect(JSON.parse(event.rows[0]?.data ?? '{}')).toMatchObject({ duration_ms: 321 });
  });

  test('commits failure and its matching event together', async () => {
    await seed('terminal-fail', 'pending', "datetime('now')");

    await failWorkflowRun('terminal-fail', 'node exploded');

    const run = await getWorkflowRun('terminal-fail');
    expect(run?.status).toBe('failed');
    // No exit reason given, so no stop reason is recorded.
    expect(readRunStopReason(run?.metadata)).toBeUndefined();
    expect(await terminalRecord('terminal-fail')).toMatchObject({
      status: 'failed',
      error: 'node exploded',
      nodes: [],
    });
    expect(await countEvents('terminal-fail', 'workflow_failed')).toBe(1);
    const event = await db.query<{ data: string }>(
      `SELECT data FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type = 'workflow_failed'`,
      ['terminal-fail']
    );
    expect(JSON.parse(event.rows[0]?.data ?? '{}')).toMatchObject({ error: 'node exploded' });
  });

  test('a stale metadata patch leaves the legacy value alone and a matching patch warns', async () => {
    const id = 'merge-legacy';
    await seed(id, 'pending', "datetime('now')");
    const stored = async (): Promise<unknown> => {
      const { rows } = await db.query<{ metadata: string }>(
        'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
        [id]
      );
      return JSON.parse(rows[0].metadata) as unknown;
    };
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      '[1]',
      id,
    ]);

    expect(await workflowDb.updateWorkflowRunMetadataIfRunning(id, { stale: true })).toBe(false);
    expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect((await stored()) as unknown).toEqual([1]);
    await workflowDb.updateWorkflowRun(id, { status: 'running' });

    expect(await workflowDb.updateWorkflowRunMetadataIfRunning(id, { a: 1 })).toBe(true);
    expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(await stored()).toEqual({ a: 1 });

    const warnings = workflowWarnings.mock.calls.length;
    await workflowDb.updateWorkflowRun(id, { metadata: { b: 2 } });
    expect(workflowWarnings.mock.calls.length).toBe(warnings);
    expect(await stored()).toEqual({ a: 1, b: 2 });
  });

  test('warns before replacing malformed metadata on a pending claim', async () => {
    const id = 'claim-malformed';
    await seed(id, 'pending', "datetime('now')");
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      'invalid-leakmarker',
      id,
    ]);

    const run = await workflowDb.claimPendingWorkflowRun(id);

    expect(run?.status).toBe('running');
    expect(run?.metadata).toHaveProperty('execution_owner');
    expect(workflowWarnings).toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(loggedText(workflowWarnings, otherDiagnostics)).not.toContain('invalid-leakmarker');
  });

  test('refuses fan-out recovery without a readable cancellation reason', async () => {
    const id = 'cancelled-malformed';
    await seed(id, 'cancelled', "datetime('now')");
    const raw = '{"cancelled_reason": leakmarker}';
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [raw, id]);

    await expect(workflowDb.recoverCancelledFanOutRun(id)).rejects.toThrow(
      'not an engine-cancelled fan-out child'
    );

    const stored = await db.query<{ status: string; metadata: string }>(
      'SELECT status, metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [id]
    );
    expect(stored.rows).toEqual([{ status: 'cancelled', metadata: raw }]);
    expect(await countEvents(id, 'workflow_resumed')).toBe(0);
    // The refusal reads the value and writes nothing, so it is a read warning, never a replacement.
    expect(workflowWarnings).toHaveBeenCalledWith({ workflowRunId: id }, 'db.metadata_not_object');
    expect(workflowWarnings).not.toHaveBeenCalledWith(replaced(id), 'db.metadata_not_object');
    expect(loggedText(workflowWarnings, otherDiagnostics)).not.toContain('leakmarker');
  });

  test('records the failure when stored metadata is malformed text', async () => {
    // A key removal before the merge would throw `malformed JSON` on this text and leave
    // the run unfailed. The merge treats it as {} and records the terminal status.
    await seed('terminal-malformed', 'running', "datetime('now')");
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      'not json{',
      'terminal-malformed',
    ]);

    await failWorkflowRun('terminal-malformed', 'node exploded');

    expect(workflowWarnings).toHaveBeenCalledWith(
      replaced('terminal-malformed'),
      'db.metadata_not_object'
    );
    const run = await getWorkflowRun('terminal-malformed');
    expect(run?.status).toBe('failed');
    expect(run?.metadata).toEqual({ error: 'node exploded', run_failed: true });
  });

  test('malformed metadata reads as no execution claim for an expected-null failure', async () => {
    await seed('terminal-malformed-unclaimed', 'running', "datetime('now')");
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      'not json{',
      'terminal-malformed-unclaimed',
    ]);

    expect(
      await failWorkflowRun('terminal-malformed-unclaimed', 'node exploded', {
        expectedExecutionClaim: null,
      })
    ).toEqual({ failed: true });
    expect((await getWorkflowRun('terminal-malformed-unclaimed'))?.status).toBe('failed');
  });

  test('a pending-launch failure reads malformed metadata as a launch token that does not match', async () => {
    await seed('terminal-malformed-launch', 'pending', "datetime('now')");
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      'not json{',
      'terminal-malformed-launch',
    ]);

    expect(
      await failWorkflowRun('terminal-malformed-launch', 'startup failed', {
        pendingLaunchToken: 'launch-token',
      })
    ).toEqual({ failed: false });
    expect((await getWorkflowRun('terminal-malformed-launch'))?.status).toBe('pending');
  });

  describe('releaseRunForUnreadableSource with malformed metadata', () => {
    const release = (claimId: string | null) => ({
      claimId,
      nodeId: 'source',
      error: 'EACCES',
      retryAt: '2026-01-01T00:00:00.000Z',
    });
    const seedMalformed = async (id: string): Promise<void> => {
      await seed(id, 'running', "datetime('now')");
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        'not json{',
        id,
      ]);
    };

    test('reads the text as no execution claim and records the pause and release', async () => {
      await seedMalformed('release-malformed');

      expect(await releaseRunForUnreadableSource('release-malformed', release(null))).toEqual({
        released: true,
      });

      const run = await getWorkflowRun('release-malformed');
      expect(run?.status).toBe('paused');
      expect(run?.metadata).toMatchObject({
        pause_cause: 'source_release',
        continuation_retry_at: '2026-01-01T00:00:00.000Z',
        source_release: { nodeId: 'source' },
      });
    });

    test('still refuses a release that expects a specific claim', async () => {
      await seedMalformed('release-malformed-claimed');

      expect(
        await releaseRunForUnreadableSource(
          'release-malformed-claimed',
          release('claim-of-the-pass')
        )
      ).toEqual({ released: false });
      expect((await getWorkflowRun('release-malformed-claimed'))?.status).toBe('running');
    });
  });

  test.each(['not json{', JSON.stringify({ execution_claim: 'other-pass' })])(
    'a non-null expected claim that does not match refuses the failure on metadata %p',
    async stored => {
      const id = `terminal-claim-mismatch-${stored.length}`;
      await seed(id, 'running', "datetime('now')");
      await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        stored,
        id,
      ]);

      expect(
        await failWorkflowRun(id, 'node exploded', {
          expectedExecutionClaim: 'claim-of-the-pass',
        })
      ).toEqual({ failed: false });
      expect((await getWorkflowRun(id))?.status).toBe('running');
    }
  );

  test('a new failure clears the prior failure keys and keeps unrelated ones', async () => {
    await seed('terminal-restale', 'running', "datetime('now')", {
      scheduled_resume: { resumeAt: '2025-06-01T00:00:00.000Z' },
      stop_reason: { reason: 'process_terminated', signal: 'SIGINT' },
      pause_cause: { kind: 'x' },
      change_size: { files: 1 },
      unrelated: 'keep me',
    });

    await failWorkflowRun('terminal-restale', 'Bash node failed');

    expect((await getWorkflowRun('terminal-restale'))?.metadata).toEqual({
      error: 'Bash node failed',
      run_failed: true,
      unrelated: 'keep me',
    });
  });

  test('refuses to fail a run that does not exist', async () => {
    await expect(failWorkflowRun('ghost-fail', 'boom')).rejects.toThrow('not found');
  });

  test('a run created without an id gets a UUID, the shape resource admission requires', async () => {
    const run = await workflowDb.createWorkflowRun({
      workflow_name: 'wf',
      origin: { conversationId: 'conv-1' },
      user_message: 'msg',
    });
    expect(run.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  test('records a signal stop on the row while the event keeps its bare exit reason', async () => {
    // Real SQLite so the metadata merge actually runs: the row keeps `error` and gains
    // the structured stop reason the operator surfaces read, and the terminal event's
    // `exit_reason` stays the bare enum string the telemetry reader parses.
    await seed('terminal-interrupted', 'running', "datetime('now')", { unrelated: 'keep me' });

    await failWorkflowRun('terminal-interrupted', 'Process terminated (SIGINT)', {
      exitReason: 'process_terminated',
      signal: 'SIGINT',
    });

    const run = await getWorkflowRun('terminal-interrupted');
    expect(run?.status).toBe('failed');
    expect(run?.metadata.error).toBe('Process terminated (SIGINT)');
    expect(run?.metadata.unrelated).toBe('keep me');
    expect(readRunStopReason(run?.metadata)).toEqual({
      reason: 'process_terminated',
      signal: 'SIGINT',
    });
    const event = await db.query<{ data: string }>(
      `SELECT data FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type = 'workflow_failed'`,
      ['terminal-interrupted']
    );
    expect(JSON.parse(event.rows[0]?.data ?? '{}')).toMatchObject({
      exit_reason: 'process_terminated',
    });
  });

  test('a run that failed the retired evidence gate still reads and lists', async () => {
    // `evidence_policy` is gone (#5630) and nothing writes these values any more, but
    // rows written before the removal hold them: the stop reason on the run and the
    // `evidence_validation_failed` event.
    await seed('terminal-evidence', 'failed', "datetime('now')", {
      error: 'failed the evidence marker gate',
      stop_reason: { reason: 'evidence_missing' },
    });
    await db.query(
      `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, data)
       VALUES ('evidence-event', 'terminal-evidence', 'evidence_validation_failed', $1)`,
      [JSON.stringify({ policy: 'evidence_policy.required', expected_path: '/a/evidence.json' })]
    );

    const run = await getWorkflowRun('terminal-evidence');
    expect(run?.status).toBe('failed');
    expect(readRunStopReason(run?.metadata)).toEqual({ reason: 'evidence_missing' });

    const listed = await workflowDb.listDashboardRuns({ status: 'failed', limit: 200 });
    expect(listed.runs.map(r => r.id)).toContain('terminal-evidence');

    const events = await createWorkflowStore().listWorkflowEvents('terminal-evidence');
    expect(events.map(e => e.event_type)).toEqual(['evidence_validation_failed']);
  });

  test('a new failure replaces a prior stop reason instead of merging into it', async () => {
    // Merging a reason-only record into a signalled one would leave the old signal
    // attached to the new reason, the #2673 defect. A row can reach 'running'
    // again still carrying a stop reason: recoverCancelledFanOutRun puts a 'cancelled' run
    // back without touching metadata, and cancelWorkflowRun accepts a 'failed' run.
    await seed('terminal-restopped', 'running', "datetime('now')", {
      stop_reason: { reason: 'process_terminated', signal: 'SIGINT' },
    });

    await failWorkflowRun('terminal-restopped', 'Bash node failed', { exitReason: 'node_error' });

    const run = await getWorkflowRun('terminal-restopped');
    expect(readRunStopReason(run?.metadata)).toEqual({ reason: 'node_error' });
  });

  test('only the winning terminal transition inserts an event', async () => {
    await seed('terminal-race', 'running', "datetime('now')");

    const [completion, failure] = await Promise.allSettled([
      completeWorkflowRun('terminal-race', { duration_ms: 7 }),
      failWorkflowRun('terminal-race', 'lost race'),
    ]);

    const run = await getWorkflowRun('terminal-race');
    const completed = run?.status === 'completed';
    expect(completion.status).toBe(completed ? 'fulfilled' : 'rejected');
    expect(failure).toEqual({ status: 'fulfilled', value: { failed: !completed } });
    expect(
      (await countEvents('terminal-race', 'workflow_completed')) +
        (await countEvents('terminal-race', 'workflow_failed'))
    ).toBe(1);
    expect(run?.status).toBe(
      (await countEvents('terminal-race', 'workflow_completed')) === 1 ? 'completed' : 'failed'
    );
  });

  test.each([
    [
      'completion',
      (id: string) => completeWorkflowRun(id, { duration_ms: 9 }),
      'Failed to complete workflow run',
    ],
    ['failure', (id: string) => failWorkflowRun(id, 'boom'), 'Failed to fail workflow run'],
    ['cancellation', (id: string) => cancelWorkflowRun(id), 'Failed to cancel workflow run'],
    [
      'fan-out cancellation',
      (id: string) => cancelFanOutRun(id, 'fan_out_orphan'),
      'Failed to cancel fan-out run',
    ],
  ] as const)('rolls back %s when its event cannot be stored', async (label, write, refusal) => {
    const runId = `terminal-atomic-${label}`;
    await seed(runId, 'running', "datetime('now')", { existing: true });

    await db.query('ALTER TABLE remote_agent_workflow_events RENAME TO events_stash', []);
    try {
      await expect(write(runId)).rejects.toThrow(refusal);
    } finally {
      await db.query('ALTER TABLE events_stash RENAME TO remote_agent_workflow_events', []);
    }

    const run = await getWorkflowRun(runId);
    expect(run?.status).toBe('running');
    expect(run?.completed_at).toBeNull();
    expect(run?.metadata).toEqual({ existing: true });
  });
});

describe('workflow cancellation — real SQLite', () => {
  test('commits cancellation and its matching event together', async () => {
    await seed('cancelled-with-event', 'running', "datetime('now')");

    await expect(
      cancelWorkflowRun('cancelled-with-event', {
        step_name: 'stop',
        reason: 'requested by operator',
      })
    ).resolves.toEqual({ cancelled: true });

    expect((await getWorkflowRun('cancelled-with-event'))?.status).toBe('cancelled');
    expect((await terminalRecord('cancelled-with-event')).status).toBe('cancelled');
    expect(await countEvents('cancelled-with-event', 'workflow_cancelled')).toBe(1);
    const event = await db.query<{ step_name: string; data: string }>(
      `SELECT step_name, data FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type = 'workflow_cancelled'`,
      ['cancelled-with-event']
    );
    expect(event.rows[0]?.step_name).toBe('stop');
    expect(JSON.parse(event.rows[0]?.data ?? '{}')).toMatchObject({
      reason: 'requested by operator',
    });
  });

  test('a cancel node merges into the run metadata and its warnings reach the event whole', async () => {
    await seed('cancel-node', 'running', "datetime('now')", { kept: true });
    const warnings = [`${'Held output. '.repeat(30)}Use lsof on the checkout.`];

    await cancelWorkflowRun('cancel-node', {
      step_name: 'stop',
      reason: 'rejected on purpose',
      cancel_reason: 'halt_node',
      warnings,
    });

    expect((await getWorkflowRun('cancel-node'))?.metadata).toEqual({
      kept: true,
      cancelled_by_node: { node_id: 'stop', reason: 'rejected on purpose' },
    });
    const event = await db.query<{ data: string }>(
      `SELECT data FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type = 'workflow_cancelled'`,
      ['cancel-node']
    );
    expect(JSON.parse(event.rows[0]?.data ?? '{}')).toMatchObject({ warnings });
  });

  test('a fan-out cancel tags its reason, and neither cancel touches a terminal run', async () => {
    await seed('fan-out-tagged', 'running', "datetime('now')", { kept: true });
    expect(await cancelFanOutRun('fan-out-tagged', 'fan_out_orphan')).toEqual({ cancelled: true });
    expect((await getWorkflowRun('fan-out-tagged'))?.metadata).toEqual({
      kept: true,
      cancelled_reason: 'fan_out_orphan',
    });

    await seed('already-completed', 'completed', "datetime('now')");
    expect(await cancelWorkflowRun('already-completed')).toEqual({ cancelled: false });
    expect(await cancelFanOutRun('already-completed', 'fan_out_orphan')).toEqual({
      cancelled: false,
    });
    const run = await getWorkflowRun('already-completed');
    expect(run?.status).toBe('completed');
    expect(run?.metadata).toEqual({});
    expect(await countEvents('already-completed', 'workflow_cancelled')).toBe(0);
  });
});

describe('durable wait continuation races — real SQLite', () => {
  test('the store defaults an omitted due-scan limit to 25 and honors an explicit limit', async () => {
    const now = new Date('2020-01-02T00:00:00.000Z');
    for (let index = 0; index < 26; index++) {
      await seed(`default-scan-limit-${index}`, 'paused', "datetime('now')", {
        wait: {
          owner: 'node',
          nodeId: 'delay',
          kind: 'time',
          waitingSince: '2020-01-01T00:00:00.000Z',
          resumeAt: '2020-01-01T01:00:00.000Z',
        },
      });
    }
    try {
      expect(await listDueWorkflowContinuations(now)).toHaveLength(25);
      expect(await listDueWorkflowContinuations(now, 26)).toHaveLength(26);
    } finally {
      await db.query(
        "DELETE FROM remote_agent_workflow_runs WHERE id LIKE 'default-scan-limit-%'",
        []
      );
    }
  });

  const waitA = {
    owner: 'loop_group' as const,
    nodeId: 'release-loop',
    bodyWaitId: 'await-checks',
    iteration: 1,
    sessionId: null,
    sessionProvider: null,
    kind: 'event' as const,
    pauseId: 'checks-1',
    event: 'checks.complete',
    waitingSince: '2026-08-24T10:00:00.000Z',
    resumeAt: '2099-08-25T10:00:00.000Z',
  };

  test('finds typed outputs only for exact open waits and signals with their cursor', async () => {
    const pullRequest = {
      repo: { host: 'github.com', path: 'example/repo' },
      number: 42,
    };
    await seed('event-candidate', 'paused', "datetime('now')", {
      wait: { ...waitA, futureField: true },
    });
    await seed('other-event-candidate', 'paused', "datetime('now')", {
      wait: { ...waitA, event: 'deploy.complete' },
    });
    await seed('expired-event-candidate', 'paused', "datetime('now')", {
      wait: { ...waitA, resumeAt: '2026-08-24T09:00:00.000Z' },
    });

    for (const [runId, outputType, structuredOutput] of [
      ['event-candidate', 'pull-request', pullRequest],
      ['event-candidate', 'plan', { summary: 'not a PR identity' }],
      ['other-event-candidate', 'pull-request', pullRequest],
      ['expired-event-candidate', 'pull-request', pullRequest],
    ] as const) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (workflow_run_id, event_type, step_name, data)
         VALUES ($1, 'node_completed', 'producer', $2)`,
        [runId, JSON.stringify({ output_type: outputType, structured_output: structuredOutput })]
      );
    }

    const candidates = await listWorkflowEventSignalCandidates(
      'checks.complete',
      new Date('2026-08-24T10:00:00.000Z')
    );
    expect(
      candidates
        .map(candidate => ({ runId: candidate.runId, outputType: candidate.outputType }))
        .sort((left, right) => left.outputType.localeCompare(right.outputType))
    ).toEqual([
      { runId: 'event-candidate', outputType: 'plan' },
      { runId: 'event-candidate', outputType: 'pull-request' },
    ]);

    const candidate = candidates.find(item => item.outputType === 'pull-request');
    if (!candidate) throw new Error('Expected the pull-request signal candidate');
    expect(candidate.wait).toEqual(waitA);
    await expect(
      signalWorkflowWait(candidate.runId, candidate.wait, { conclusion: 'success' })
    ).resolves.toEqual({ signaled: true });

    const signaled = await getWorkflowRun('event-candidate');
    expect(signaled?.metadata.wait).toMatchObject({
      ...waitA,
      payload: { conclusion: 'success' },
    });
  });

  test('wakes a due quota schedule an older binary left untriggered, and no other', async () => {
    const scheduled = (resumeAt: string, triggeredAt?: string) => ({
      scheduled_resume: {
        reason: 'quota',
        resumeAt,
        deadlineAt: '2099-08-24T11:00:00.000Z',
        attempt: 1,
        maxAttempts: 2,
        ...(triggeredAt === undefined ? {} : { triggeredAt }),
      },
    });
    await seed('quota-due', 'failed', "datetime('now')", scheduled('2026-08-24T10:00:00.000Z'));
    await seed(
      'quota-triggered',
      'failed',
      "datetime('now')",
      scheduled('2026-08-24T10:00:00.000Z', '2026-08-24T10:00:01.000Z')
    );
    await seed('quota-later', 'failed', "datetime('now')", scheduled('2099-08-24T10:00:00.000Z'));

    const due = await listDueWorkflowContinuations(new Date('2026-08-24T10:02:00.000Z'), 25);
    const ids = due.map(run => run.id).filter(id => id.startsWith('quota-'));
    expect(ids).toEqual(['quota-due']);
  });

  test('never schedules an attention wait and consumes it only after explicit resume', async () => {
    const attentionA = {
      owner: 'node' as const,
      nodeId: 'rerun-ci',
      kind: 'attention' as const,
      waitingSince: '2026-08-24T10:00:00.000Z',
      message: 'Re-run the failing check, then resume.',
    };
    await seed('attention-explicit-resume', 'paused', "datetime('now')", { wait: attentionA });

    const due = await listDueWorkflowContinuations(new Date('2099-08-24T10:00:00.000Z'), 25);
    expect(due.map(run => run.id)).not.toContain('attention-explicit-resume');

    await expect(resumeWorkflowRun('attention-explicit-resume')).resolves.toMatchObject({
      id: 'attention-explicit-resume',
      status: 'running',
    });
    await expect(
      clearWorkflowWaitContext('attention-explicit-resume', attentionA, {
        stepName: 'rerun-ci',
        result: { status: 'satisfied', waited_ms: 1000 },
      })
    ).resolves.toMatchObject({ cleared: true });

    const attentionB = {
      ...attentionA,
      waitingSince: '2026-08-24T10:01:00.000Z',
      message: 'The check is still red. Re-run it, then resume.',
    };
    await pauseWorkflowRunForWait('attention-explicit-resume', attentionB, {
      kind: 'started',
      stepName: 'rerun-ci',
    });
    await resumeWorkflowRun('attention-explicit-resume');
    await expect(
      clearWorkflowWaitContext('attention-explicit-resume', attentionA, {
        stepName: 'rerun-ci',
        result: { status: 'satisfied', waited_ms: 1000 },
      })
    ).resolves.toEqual({ cleared: false });
    expect((await getWorkflowRun('attention-explicit-resume'))?.metadata.wait).toEqual(attentionB);
  });

  test('rejects a stale signal after the same event advances to a later occurrence', async () => {
    await seed('wait-signal-cursor', 'paused', "datetime('now')", { wait: waitA });
    await resumeWorkflowRun('wait-signal-cursor', {
      kind: 'wait',
      nodeId: waitA.nodeId,
      resumeAt: waitA.resumeAt,
      pauseId: waitA.pauseId,
    });
    await clearWorkflowWaitContext('wait-signal-cursor', waitA, {
      stepName: 'release-loop.await-checks',
      result: { status: 'satisfied', waited_ms: 1, event: waitA.event },
    });

    const waitB = {
      ...waitA,
      iteration: 2,
      pauseId: 'checks-2',
      waitingSince: '2026-08-24T10:01:00.000Z',
      resumeAt: '2099-08-25T10:01:00.000Z',
    };
    await pauseWorkflowRunForWait('wait-signal-cursor', waitB, {
      kind: 'started',
      stepName: 'release-loop.await-checks',
    });

    await expect(
      signalWorkflowWait('wait-signal-cursor', waitA, { conclusion: 'stale' })
    ).resolves.toEqual({ signaled: false });

    await deferWorkflowContinuation('wait-signal-cursor', '2099-08-25T10:02:00.000Z', {
      kind: 'wait',
      nodeId: waitA.nodeId,
      resumeAt: waitA.resumeAt,
      pauseId: waitA.pauseId,
    });
    const run = await getWorkflowRun('wait-signal-cursor');
    expect(run?.metadata.continuation_retry_at).toBeUndefined();
    expect(run?.status).toBe('paused');
    expect(run?.metadata.wait).toEqual(waitB);
    expect(await countEvents('wait-signal-cursor', 'wait_signaled')).toBe(0);
  });

  test('gives one resume competitor ownership and leaves every loser side effect free', async () => {
    await seed('wait-three-way-race', 'paused', "datetime('now')", {
      wait: waitA,
      error: 'prior attempt interrupted',
    });
    await expect(
      signalWorkflowWait('wait-three-way-race', waitA, { conclusion: 'success' })
    ).resolves.toEqual({ signaled: true });

    const due = await listDueWorkflowContinuations(new Date('2026-08-24T10:02:00.000Z'), 25);
    const dueRun = due.find(run => run.id === 'wait-three-way-race');
    if (
      !dueRun ||
      !isWorkflowWaitContext(dueRun.metadata.wait) ||
      !('resumeAt' in dueRun.metadata.wait)
    ) {
      throw new Error('Expected the signaled wait to be selected as a due continuation');
    }
    const cursor = {
      kind: 'wait' as const,
      nodeId: dueRun.metadata.wait.nodeId,
      resumeAt: dueRun.metadata.wait.resumeAt,
    };
    let dispatchCount = 0;
    const claimAndDispatch = async (expectedCursor?: typeof cursor): Promise<void> => {
      await resumeWorkflowRun('wait-three-way-race', expectedCursor);
      dispatchCount += 1;
    };

    const claims = await Promise.allSettled([claimAndDispatch(cursor), claimAndDispatch()]);
    expect(claims.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(dispatchCount).toBe(1);
    expect(await countEvents('wait-three-way-race', 'workflow_resumed')).toBe(1);
    expect(await countEvents('wait-three-way-race', 'wait_signaled')).toBe(1);

    await deferWorkflowContinuation('wait-three-way-race', '2026-08-24T10:03:00.000Z', cursor);
    expect((await getWorkflowRun('wait-three-way-race'))?.metadata.continuation_retry_at).toBe(
      undefined
    );

    await clearWorkflowWaitContext('wait-three-way-race', waitA, {
      stepName: 'release-loop.await-checks',
      result: {
        status: 'satisfied',
        waited_ms: 120_000,
        event: waitA.event,
        payload: { conclusion: 'success' },
      },
    });
    const consumed = await getWorkflowRun('wait-three-way-race');
    expect(consumed?.status).toBe('running');
    expect(consumed?.metadata.wait).toBeUndefined();
    expect(await countEvents('wait-three-way-race', 'wait_completed')).toBe(1);
    expect(await countEvents('wait-three-way-race', 'node_completed')).toBe(1);
  });
});

async function terminalRecord(runId: string) {
  const rows = await db.query<{ data: string }>(
    `SELECT data FROM remote_agent_workflow_events WHERE workflow_run_id = $1
     AND event_type IN ('workflow_completed', 'workflow_failed', 'workflow_cancelled')
     ORDER BY event_order DESC`,
    [runId]
  );
  const data: unknown = JSON.parse(rows.rows[0]?.data ?? '{}');
  expect(data).toHaveProperty('terminal_record');
  return terminalRecordSchema.parse(
    typeof data === 'object' && data !== null && 'terminal_record' in data
      ? data.terminal_record
      : undefined
  );
}

async function seedNodeEvent(
  runId: string,
  nodeId: string,
  eventType: string,
  data: Record<string, unknown>
): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name, data)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), runId, eventType, nodeId, JSON.stringify(data)]
  );
}

describe('terminal records retain durable run evidence', () => {
  test('failure before flip keeps discoveries, authored result and cascade provenance after files disappear', async () => {
    const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'terminal-record-'))));
    process.env.ARCHON_HOME = root;
    const runId = 'delivery-died-before-flip';
    await seed(runId, 'running', "datetime('now')", {
      [RUN_GRAPH_METADATA_KEY]: {
        node_ids: ['discover', 'pr', 'validate', 'deliver', 'flip', 'report'],
        returns: 'pr',
      },
    });
    await db.query(
      "UPDATE remote_agent_workflow_runs SET output_root = $2, outcome = 'succeeded' WHERE id = $1",
      [runId, root]
    );
    const artifactsDir = getRunArtifactsDirForRoot(root, runId);
    await mkdir(join(artifactsDir, 'discoveries'), { recursive: true });
    await writeFile(
      join(artifactsDir, 'discoveries', 'implement.json'),
      '{"title":"Found a defect"}'
    );
    await mkdir(join(artifactsDir, 'nodes'));
    await writeFile(join(artifactsDir, 'nodes', 'discover.md'), 'Discovery details');
    await writeFile(
      join(artifactsDir, 'nodes', 'discover.meta.json'),
      JSON.stringify({
        nodeId: 'discover',
        outputType: 'discovery',
        path: 'nodes/discover.md',
        runId,
        producedAt: '2026-09-09T10:00:00.000Z',
        size: 17,
      })
    );
    await seedNodeEvent(runId, 'discover', 'node_completed', { node_output: 'Discovery details' });
    const authoredValue = { pr: 123, ready: true };
    await seedNodeEvent(runId, 'pr', 'node_completed', {
      node_output: JSON.stringify(authoredValue),
      structured_output: authoredValue,
    });
    await seedNodeEvent(runId, 'validate', 'node_failed', { error: 'tests failed' });
    for (const nodeId of ['deliver', 'flip', 'report']) {
      await seedNodeEvent(runId, nodeId, 'node_skipped', {
        reason: 'trigger_rule',
        cause: { kind: 'upstream_failed', origin: 'validate' },
      });
    }

    await failWorkflowRun(runId, 'Delivery failed: tests failed');
    const record = await terminalRecord(runId);
    expect(record).toMatchObject({
      run_id: runId,
      status: 'failed',
      outcome: 'succeeded',
      error: 'Delivery failed: tests failed',
      first_failed_node: 'validate',
      returns: { availability: 'available', node_id: 'pr', value: authoredValue },
    });
    expect(record.nodes).toContainEqual(
      expect.objectContaining({
        node_id: 'report',
        state: 'skipped',
        cause: { kind: 'upstream_failed', origin: 'validate' },
      })
    );
    expect(record.artifacts.files).toContainEqual(
      expect.objectContaining({
        path: 'discoveries/implement.json',
      })
    );
    expect(record.artifacts.files).toContainEqual(
      expect.objectContaining({
        path: 'nodes/discover.md',
        metadata: expect.objectContaining({ outputType: 'discovery' }),
      })
    );
    await removeTempTree(root);
    expect(await terminalRecord(runId)).toEqual(record);
  });

  test('cancellation preserves an in-flight state instead of inventing a terminal node result', async () => {
    const runId = 'terminal-in-flight';
    await seed(runId, 'running', "datetime('now')", {
      [RUN_GRAPH_METADATA_KEY]: { node_ids: ['working', 'later'], returns: 'later' },
    });
    await seedNodeEvent(runId, 'working', 'node_started', {});
    await cancelWorkflowRun(runId);
    expect((await terminalRecord(runId)).nodes).toEqual([
      { node_id: 'working', state: 'running' },
      { node_id: 'later', state: 'pending' },
    ]);
  });

  test('event insertion rejection rolls status back even after projection reads succeed', async () => {
    const runId = 'terminal-insert-rejected';
    await seed(runId, 'running', "datetime('now')");
    await db.query(
      `CREATE TRIGGER reject_terminal_record BEFORE INSERT ON remote_agent_workflow_events
      WHEN NEW.workflow_run_id = '${runId}'
      BEGIN SELECT RAISE(ABORT, 'record insertion denied'); END`,
      []
    );
    try {
      await expect(failWorkflowRun(runId, 'original failure')).rejects.toThrow(
        'record insertion denied'
      );
    } finally {
      await db.query('DROP TRIGGER reject_terminal_record', []);
    }
    expect((await getWorkflowRun(runId))?.status).toBe('running');
    expect(await countEvents(runId, 'workflow_failed')).toBe(0);
  });

  test('a resumed run hides its old record, and a later cancellation records the new observation', async () => {
    const runId = 'terminal-record-resume';
    await seed(runId, 'running', "datetime('now')");
    await failWorkflowRun(runId, 'first attempt failed');
    const original = await terminalRecord(runId);
    await resumeWorkflowRun(runId);
    const events = await db.query<{ event_type: string; step_name: string | null; data: string }>(
      'SELECT event_type, step_name, data FROM remote_agent_workflow_events WHERE workflow_run_id = $1 ORDER BY event_order',
      [runId]
    );
    expect(
      getTerminalRecord(
        'running',
        events.rows.map(event => ({ ...event, data: JSON.parse(event.data) }))
      )
    ).toBeNull();
    await cancelWorkflowRun(runId);
    expect((await terminalRecord(runId)).status).toBe('cancelled');
    expect(original.status).toBe('failed');
    expect(await countEvents(runId, 'workflow_failed')).toBe(1);
    expect(await countEvents(runId, 'workflow_cancelled')).toBe(1);
  });
});

test('reset authorization rolls back the whole SQLite snapshot and preserves the typed refusal', async () => {
  const { RunActionForbiddenError } = await import('../operations/run-authorization');
  await seed('reset-auth-a', 'paused', "datetime('now')");
  await seed('reset-auth-b', 'failed', "datetime('now')");
  const error = new RunActionForbiddenError('abandon', 'starter');
  await expect(
    cancelResumableRunsForConversation('conv-1', runs => {
      expect(runs.some(run => run.id === 'reset-auth-a')).toBe(true);
      expect(runs.some(run => run.id === 'reset-auth-b')).toBe(true);
      throw error;
    })
  ).rejects.toBe(error);
  expect((await getWorkflowRun('reset-auth-a'))?.status).toBe('paused');
  expect((await getWorkflowRun('reset-auth-b'))?.status).toBe('failed');
  const events = await db.query<{ count: number }>(
    "SELECT COUNT(*) AS count FROM remote_agent_workflow_events WHERE workflow_run_id IN ('reset-auth-a', 'reset-auth-b')",
    []
  );
  expect(events.rows[0].count).toBe(0);
});

for (const [kind, metadata] of Object.entries({
  attention: {
    wait: {
      owner: 'node',
      kind: 'attention',
      nodeId: 'attention',
      pauseId: 'pause',
      waitingSince: '2026-08-24T10:00:00.000Z',
      message: 'Continue?',
      answer: { text: 'yes' },
    },
  },
  source: { source_release: { nodeId: 'source', releasedAt: '2026-08-24T10:00:00.000Z' } },
})) {
  test(`due ${kind} continuations exclude persisted container runs`, async () => {
    const hostId = `marker-${kind}-host`;
    const containerId = `marker-${kind}-container`;
    await seed(hostId, 'paused', "datetime('now')", metadata);
    await seed(containerId, 'paused', "datetime('now')", { ...metadata, isolation: 'container' });
    const due = await listDueWorkflowContinuations(new Date('2026-08-24T10:02:00.000Z'), 10000);
    expect(due.map(run => run.id)).toContain(hostId);
    expect(due.map(run => run.id)).not.toContain(containerId);
  });
}
