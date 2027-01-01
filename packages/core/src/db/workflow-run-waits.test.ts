// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { createMockQuery, createQueryResult } from '../test/mocks/database';
import { postgresDialect } from './adapters/postgres';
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
  getDialect: () => postgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import {
  pauseWorkflowRunForWait,
  listDueWorkflowContinuations,
  listWorkflowEventSignalCandidates,
} from './workflow-run-waits';

describe('durable workflow waits', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(() => Promise.resolve(createQueryResult([])));
  });

  const wait = {
    owner: 'node' as const,
    nodeId: 'await-ci',
    kind: 'event' as const,
    event: 'checks.complete',
    waitingSince: '2026-08-24T10:00:00.000Z',
    resumeAt: '2026-08-25T10:00:00.000Z',
  };

  test('pauses a running run with a distinct wait envelope', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
    mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
    await pauseWorkflowRunForWait('workflow-run-123', wait, {
      kind: 'started',
      stepName: 'await-ci',
    });
    const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(query).toContain("SET status = 'paused'");
    expect(query).toContain("jsonb_set(jsonb_set(metadata, '{wait}'");
    expect(JSON.parse(params[1] as string)).toEqual(wait);
    expect(mockQuery.mock.calls[1]?.[0]).toContain('INSERT INTO remote_agent_workflow_events');
  });

  test('records an attention pause without inventing a deadline', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
    mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
    const attentionWait = {
      owner: 'node' as const,
      nodeId: 'rerun-ci',
      kind: 'attention' as const,
      waitingSince: '2026-08-24T10:00:00.000Z',
      message: 'Re-run the failing check, then resume.',
    };

    await pauseWorkflowRunForWait('workflow-run-123', attentionWait, {
      kind: 'started',
      stepName: 'rerun-ci',
    });

    const [, pauseParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    const [, eventParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(JSON.parse(pauseParams[1] as string)).toEqual(attentionWait);
    const eventData = JSON.parse(eventParams[5] as string) as Record<string, unknown>;
    expect(eventData).toEqual({ kind: 'attention', labels: {} });
    expect(eventData).not.toHaveProperty('resume_at');
  });

  test('fails the pause transaction when the wait-start audit cannot be recorded', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
    mockQuery.mockRejectedValueOnce(new Error('event insert failed'));

    await expect(
      pauseWorkflowRunForWait('workflow-run-123', wait, {
        kind: 'started',
        stepName: 'await-ci',
      })
    ).rejects.toThrow('Failed to pause workflow run for wait: event insert failed');

    expect(mockQuery.mock.calls).toHaveLength(2);
  });

  test('rejects widened mixed wait fields before persistence', async () => {
    const mixed = {
      owner: 'node' as const,
      nodeId: 'later',
      kind: 'time' as const,
      event: 'checks.complete',
      waitingSince: '2026-08-24T10:00:00.000Z',
      resumeAt: '2026-08-25T10:00:00.000Z',
    };

    await expect(
      pauseWorkflowRunForWait('workflow-run-123', mixed, { kind: 'continued' })
    ).rejects.toThrow();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('lists due paused waits, quota-failed continuations and answered attention waits', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([mockWorkflowRun]));
    const result = await listDueWorkflowContinuations(new Date('2026-08-25T10:00:00.000Z'), 25);
    expect(result).toHaveLength(1);
    const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(query).toContain("status = 'paused'");
    expect(query).toContain("status = 'failed'");
    expect(query).toContain("IN ('time', 'event', 'quota')");
    expect(query).toContain("metadata->>'continuation_retry_at' IS NULL");
    expect(query).not.toContain("metadata->'approval'");
    expect(query.match(/COALESCE\(metadata->>'isolation', ''\) <> 'container'/g)).toHaveLength(2);
    expect(query).toContain("ORDER BY CASE WHEN COALESCE(metadata->>'continuation_retry_at'");
    expect(params).toEqual(['2026-08-25T10:00:00.000Z', 25, 0]);
  });

  test('lists typed outputs for exact open event waits and skips malformed rows', async () => {
    const structuredOutput = {
      repo: { host: 'github.com', path: 'example/repo' },
      number: 42,
    };
    mockQuery.mockResolvedValueOnce(
      createQueryResult([
        {
          run_id: 'run-object-json',
          run_metadata: { wait },
          event_data: { output_type: 'pull-request', structured_output: structuredOutput },
        },
        {
          run_id: 'run-string-json',
          run_metadata: JSON.stringify({ wait }),
          event_data: JSON.stringify({
            output_type: 'pull-request',
            structured_output: structuredOutput,
          }),
        },
        {
          run_id: 'malformed-metadata',
          run_metadata: '{',
          event_data: { output_type: 'pull-request', structured_output: structuredOutput },
        },
        {
          run_id: 'malformed-event',
          run_metadata: { wait },
          event_data: '{',
        },
        {
          run_id: 'wrong-event',
          run_metadata: { wait: { ...wait, event: 'deploy.complete' } },
          event_data: { output_type: 'pull-request', structured_output: structuredOutput },
        },
        {
          run_id: 'already-signaled',
          run_metadata: {
            wait: { ...wait, signaledAt: '2026-08-24T10:01:00.000Z' },
          },
          event_data: { output_type: 'pull-request', structured_output: structuredOutput },
        },
      ])
    );

    const now = new Date('2026-08-24T10:02:00.000Z');
    await expect(listWorkflowEventSignalCandidates('checks.complete', now)).resolves.toEqual([
      { runId: 'run-object-json', wait, outputType: 'pull-request', structuredOutput },
      { runId: 'run-string-json', wait, outputType: 'pull-request', structuredOutput },
    ]);

    const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(query).toContain('JOIN remote_agent_workflow_events e ON e.workflow_run_id = r.id');
    expect(query).toContain("r.status = 'paused'");
    expect(query).toContain("r.metadata->'wait'->>'kind' = 'event'");
    expect(query).toContain("r.metadata->'wait'->>'event' = $1");
    expect(query).toContain("r.metadata->'wait'->>'signaledAt' IS NULL");
    expect(query).toContain("r.metadata->'wait'->>'resumeAt' > $2");
    expect(query).toContain("e.event_type = 'node_completed'");
    expect(query).toContain("e.data->>'output_type' <> ''");
    expect(query).toContain("jsonb_typeof(e.data->'structured_output')");
    expect(params).toEqual(['checks.complete', now.toISOString()]);
  });
});
