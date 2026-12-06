// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';
import { mockWorkflowRun } from '../test/mocks/workflow-run';

const mockQuery = createMockQuery();

// Mock the connection module before importing the module under test.
// `getDatabase().withTransaction` runs its callback against the SAME mockQuery,
// so a transactional function's statements land in mockQuery.mock.calls in
// order, exactly like the non-transactional ones.
mock.module('./connection', () => ({
  pool: {
    query: mockQuery,
  },
  getDatabase: () => ({
    withTransaction: <T>(fn: (query: typeof mockQuery) => Promise<T>): Promise<T> => fn(mockQuery),
  }),
  getDialect: () => mockPostgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import { currentExecutionOwner, WorkflowNotResumableError } from '@archon/workflows/store';
import { testRunOwnerLease } from '@archon/workflows/store-conformance';
import { listResumableRunsByParentConversation, resumeWorkflowRun } from './workflow-run-resume';

describe('workflow run resume', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(() => Promise.resolve(createQueryResult([])));
  });

  describe('listResumableRunsByParentConversation', () => {
    test('lists every failed or paused run of the workflow in the conversation and codebase', async () => {
      const olderRun = { ...mockWorkflowRun, id: 'older-run' };
      mockQuery.mockResolvedValueOnce(createQueryResult([mockWorkflowRun, olderRun]));

      const result = await listResumableRunsByParentConversation('piv', 'conv-1', 'codebase-789');

      expect(result).toEqual([mockWorkflowRun, olderRun]);
      const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(query).toContain('workflow_name = $1');
      expect(query).toContain('parent_conversation_id = $2');
      expect(query).toContain('codebase_id = $3');
      expect(query).toContain("status IN ('failed', 'paused')");
      expect(query).not.toContain('LIMIT');
      expect(params).toEqual(['piv', 'conv-1', 'codebase-789']);
    });

    test('throws on database error', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Connection refused'));

      await expect(listResumableRunsByParentConversation('piv', 'conv-1', 'cb')).rejects.toThrow(
        'Failed to list resumable runs by parent conversation: Connection refused'
      );
    });
  });

  describe('resumeWorkflowRun', () => {
    test('updates run to running, clears completed_at, and returns updated row', async () => {
      const updatedRun = { ...mockWorkflowRun, status: 'running' as const, completed_at: null };
      // Pre-CAS read of the metadata about to be cleared (no prior error here)
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      // UPDATE query returns rowCount 1
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      // SELECT query returns the updated row
      mockQuery.mockResolvedValueOnce(createQueryResult([updatedRun]));

      const result = await resumeWorkflowRun('workflow-run-123');

      expect(result.status).toBe('running');
      expect(result.completed_at).toBeNull();
      // First call: the row-pinning read of the error the CAS is about to clear.
      const [priorQuery, priorParams] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(priorQuery).toContain('SELECT w.status, w.metadata, q.resource_key');
      // Postgres row lock — without it the value read is not guaranteed to be the
      // value the CAS clears, so the preserved error could be stale (#2348).
      expect(priorQuery).toContain('FOR UPDATE');
      expect(priorParams).toEqual(['workflow-run-123']);
      // Then the checkout read, then the UPDATE
      const [updateQuery, updateParams] = mockQuery.mock.calls[3] as [string, unknown[]];
      expect(updateQuery).toContain("status = 'running'");
      expect(updateQuery).toContain('completed_at = NULL');
      expect(updateQuery).toContain('metadata = (metadata || $2::jsonb');
      expect(updateParams).toEqual(['workflow-run-123', expect.any(String)]);
      expect(JSON.parse(String(updateParams[1]))).toEqual({
        tool_call_attention: null,
        error: null,
        stop_reason: null,
        continuation_given_up: null,
        continuation_retry_at: null,
        capacity_wait: null,
        source_release: null,
        operator_pause: null,
        execution_claim: expect.any(String),
        execution_owner: currentExecutionOwner(),
      });
      // Then the SELECT
      const [selectQuery, selectParams] = mockQuery.mock.calls[4] as [string, unknown[]];
      expect(selectQuery).toContain('SELECT *');
      expect(selectParams).toEqual(['workflow-run-123']);
      // No prior error → no audit event (only five statements ran).
      expect(mockQuery.mock.calls).toHaveLength(5);
    });

    test('advances phase priority without overwriting creation time', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...mockWorkflowRun, status: 'running' as const }])
      );

      await resumeWorkflowRun('workflow-run-123');

      const [updateQuery] = mockQuery.mock.calls[3] as [string, unknown[]];
      expect(updateQuery).toContain('active_phase_started_at = NOW()');
      expect(updateQuery).not.toMatch(/(?:^|\s)started_at =/);
    });

    test('without a cursor, only a failed or paused row matches the CAS', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'failed', metadata: {} }]));
      // A failed run's checkout: its records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockQuery.mockResolvedValueOnce(createQueryResult([])); // workflow_resumed event
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...mockWorkflowRun, status: 'running' as const }])
      );

      await resumeWorkflowRun('workflow-run-123');

      const [updateQuery] = mockQuery.mock.calls[3] as [string, unknown[]];
      expect(updateQuery).toContain("AND status IN ('failed', 'paused')");
      expect(updateQuery).not.toContain("AND status = 'running'");
    });

    test('an ownerless cursor matches a running row only on the claim it read', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ status: 'running', metadata: { execution_claim: 'claim-1' } }])
      );
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...mockWorkflowRun, status: 'running' as const }])
      );

      await resumeWorkflowRun('workflow-run-123', {
        kind: 'ownerless',
        executionClaim: 'claim-1',
        lease: testRunOwnerLease('workflow-run-123'),
      });

      const [updateQuery, updateParams] = mockQuery.mock.calls[3] as [string, unknown[]];
      expect(updateQuery).toContain("AND status = 'running' AND");
      expect(updateQuery).toContain("->>'execution_claim' = $3");
      expect(updateQuery).not.toContain("status IN ('failed', 'paused')");
      expect(updateParams).toEqual(['workflow-run-123', expect.any(String), 'claim-1']);
    });

    test('preserves the cleared error as a workflow_resumed event (CAS winner only)', async () => {
      // The resume clears metadata.error, which for a SIGTERM-killed CLI run is
      // the only record that a legacy run ever failed — no workflow_failed/node_failed
      // event was written on that legacy path (#2348). The clear must not lose it.
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { status: 'running', metadata: { error: 'Process terminated (SIGTERM)' } },
        ])
      );
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1)); // CAS wins
      mockQuery.mockResolvedValueOnce(createQueryResult([])); // event INSERT
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...mockWorkflowRun, status: 'running' as const }])
      );

      await resumeWorkflowRun('workflow-run-123');

      const [eventQuery, eventParams] = mockQuery.mock.calls[4] as [string, unknown[]];
      expect(eventQuery).toContain('INSERT INTO remote_agent_workflow_events');
      // [id, workflow_run_id, event_type, step_index, step_name, data]
      expect(eventParams[1]).toBe('workflow-run-123');
      expect(eventParams[2]).toBe('workflow_resumed');
      expect(eventParams[5]).toBe(JSON.stringify({ error: 'Process terminated (SIGTERM)' }));
    });

    test('claims quota continuation and audits it in the winning resume transaction', async () => {
      const scheduled = {
        reason: 'quota' as const,
        resumeAt: '2026-08-25T10:00:00.000Z',
        deadlineAt: '2026-08-26T10:00:00.000Z',
        attempt: 1,
        maxAttempts: 2,
        error: 'usage limit reached',
      };
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ status: 'failed', metadata: { scheduled_resume: scheduled } }])
      );
      // The run's node records: none holds an unknown outcome.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...mockWorkflowRun, status: 'running' as const }])
      );

      await resumeWorkflowRun('workflow-run-123', {
        kind: 'quota',
        attempt: scheduled.attempt,
        resumeAt: scheduled.resumeAt,
      });

      const [, updateParams] = mockQuery.mock.calls[4] as [string, unknown[]];
      expect(JSON.parse(updateParams[1] as string)).toMatchObject({
        error: null,
        scheduled_resume: {
          ...scheduled,
          triggeredAt: expect.any(String),
        },
      });
      const [, resumedParams] = mockQuery.mock.calls[5] as [string, unknown[]];
      expect(resumedParams[2]).toBe('workflow_resumed');
      expect(resumedParams[5]).toBe('{}');
      const [eventQuery, eventParams] = mockQuery.mock.calls[6] as [string, unknown[]];
      expect(eventQuery).toContain('INSERT INTO remote_agent_workflow_events');
      expect(eventParams[2]).toBe('quota_resume_triggered');
      expect(eventParams[5]).toBe(
        JSON.stringify({ attempt: scheduled.attempt, resume_at: scheduled.resumeAt })
      );
    });

    test('refuses a stale quota cursor without claiming a newer scheduled attempt', async () => {
      const current = {
        reason: 'quota' as const,
        resumeAt: '2026-08-25T12:00:00.000Z',
        deadlineAt: '2026-08-26T10:00:00.000Z',
        attempt: 2,
        maxAttempts: 3,
      };
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ status: 'failed', metadata: { scheduled_resume: current } }])
      );
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'failed' }]));

      await expect(
        resumeWorkflowRun('workflow-run-123', {
          kind: 'quota',
          attempt: 1,
          resumeAt: '2026-08-25T10:00:00.000Z',
        })
      ).rejects.toThrow(WorkflowNotResumableError);

      expect(mockQuery.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false);
    });

    test('writes no event when the CAS loses, even though an error was read', async () => {
      // A concurrent resumer already flipped the row: this caller read the error
      // but its UPDATE matched nothing, so it must write NOTHING at all —
      // otherwise a lost race still emits an audit event for a clear it never did.
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { status: 'running', metadata: { error: 'Process terminated (SIGTERM)' } },
        ])
      );
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0)); // CAS loses
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running' }])); // probe

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        WorkflowNotResumableError
      );

      const inserts = mockQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('INSERT INTO remote_agent_workflow_events')
      );
      expect(inserts).toHaveLength(0);
    });

    test('throws when no row matched and the run is gone (not found)', async () => {
      // Pre-CAS read finds nothing (row already deleted)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Probe SELECT finds no row → deleted
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await expect(resumeWorkflowRun('nonexistent-id')).rejects.toThrow(
        'Workflow run not found (id: nonexistent-id)'
      );
    });

    test('throws "not resumable" when the run was concurrently activated (CAS miss)', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      // UPDATE matches nothing because the row is already 'running'
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0));
      // Probe SELECT reveals the current status
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running' }]));

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        'Workflow run is not resumable (id: workflow-run-123, status: running)'
      );
    });

    test('throws on database error during the disambiguation probe', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0)); // UPDATE matched nothing
      mockQuery.mockRejectedValueOnce(new Error('Connection lost')); // probe fails

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        'Failed to resume workflow run: Connection lost'
      );
    });

    test('throws on database error during UPDATE', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      mockQuery.mockRejectedValueOnce(new Error('Lock timeout'));

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        'Failed to resume workflow run: Lock timeout'
      );
    });

    test('throws on database error during the pre-CAS read', async () => {
      // The read shares the CAS's try/catch — a failure there must surface as the
      // same resume error, and the transaction rolls back with nothing written.
      mockQuery.mockRejectedValueOnce(new Error('Lock timeout'));

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        'Failed to resume workflow run: Lock timeout'
      );
    });

    test('throws when row vanishes between UPDATE and SELECT', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{ status: 'running', metadata: {} }]));
      // Its checkout: records locked, then not released.
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ released: false }]));
      // UPDATE succeeds (rowCount 1)
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      // SELECT returns nothing (row deleted between statements)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await expect(resumeWorkflowRun('workflow-run-123')).rejects.toThrow(
        'Workflow run vanished after update (id: workflow-run-123)'
      );
    });
  });
});
