// @archon-test-isolated
import { mock, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { createMockLogger } from '../test/mocks/logger';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';
import type { WorkflowEventRow } from './workflow-events';
import { mergeTokenUsage, type TokenUsage } from '@archon/providers/types';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { NODE_STATE_EVENT_TYPES, type NodeStateEventType } from '@archon/workflows/store';
import {
  startNodeExecution,
  finishNodeExecution,
  executionMetadata,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock logger to suppress noisy output during tests
const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  getArchonHome: mock(() => '/home/test/.archon'),
  getArchonConfigPath: mock(() => '/home/test/.archon/config.yaml'),
  getArchonWorkspacesPath: mock(() => '/home/test/.archon/workspaces'),
  getArchonWorktreesPath: mock(() => '/home/test/.archon/worktrees'),
  getBundledWorkflowsPath: mock(() => '/app/.archon/workflows'),
}));

const mockQuery = createMockQuery();

// Mock the connection module before importing the module under test
mock.module('./connection', () => ({
  pool: {
    query: mockQuery,
  },
  getDialect: () => mockPostgresDialect,
  getDatabaseType: () => 'postgresql',
  getDatabase: () => ({
    withTransaction: async <T>(fn: (query: typeof mockQuery) => Promise<T>): Promise<T> =>
      fn(mockQuery),
  }),
}));

import {
  createWorkflowEvent,
  persistWorkflowEvent,
  persistWorkflowEventIfRunning,
  listWorkflowEvents,
  listRunNodeActivity,
  listEventsForRuns,
  getDagResumeSnapshot,
} from './workflow-events';

describe('workflow-events', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockLogger.warn.mockClear();
  });

  const mockEvent: WorkflowEventRow = {
    id: 'evt-123',
    workflow_run_id: 'run-456',
    event_type: 'node_started',
    step_index: 0,
    step_name: 'plan',
    data: {},
    created_at: '2025-01-01T00:00:00.000Z',
  };

  describe('createWorkflowEvent', () => {
    test('calls pool.query with correct SQL and parameters', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await createWorkflowEvent({
        workflow_run_id: 'run-456',
        event_type: 'loop_iteration_started',
        step_index: 0,
        step_name: 'plan',
        data: { duration: 100 },
      });

      expect(mockQuery).toHaveBeenCalledWith(
        `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_index, step_name, data)
     VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          expect.any(String), // generated UUID
          'run-456',
          'loop_iteration_started',
          0,
          'plan',
          JSON.stringify({ duration: 100 }),
        ]
      );
    });

    test('defaults optional fields to null and empty data', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await createWorkflowEvent({
        workflow_run_id: 'run-456',
        event_type: 'workflow_started',
      });

      expect(mockQuery).toHaveBeenCalledWith(expect.any(String), [
        expect.any(String),
        'run-456',
        'workflow_started',
        null,
        null,
        '{}',
      ]);
    });

    test('does NOT throw when query fails (fire-and-forget)', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection refused'));

      // Should NOT throw — fire-and-forget logs error internally
      await createWorkflowEvent({
        workflow_run_id: 'run-456',
        event_type: 'loop_iteration_started',
      });
    });

    test('a lost provider event is logged with its node, attempt and seq', async () => {
      mockQuery.mockRejectedValueOnce(new Error('database is locked'));
      mockLogger.error.mockClear();

      await createWorkflowEvent({
        workflow_run_id: 'run-456',
        event_type: 'provider_event',
        step_name: 'implement',
        data: {
          attemptId: 'attempt-1',
          seq: 7,
          observedAt: '2026-10-02T10:00:00.000Z',
          event: { type: 'agent_message_chunk', text: 'hi' },
        },
      });

      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-456',
          stepName: 'implement',
          attemptId: 'attempt-1',
          seq: 7,
        }),
        'db.workflow_event_create_failed'
      );
    });
  });

  describe('persistWorkflowEventIfRunning', () => {
    test('atomically inserts the start from a locked running row', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{}]));

      await expect(
        persistWorkflowEventIfRunning({
          workflow_run_id: 'run-456',
          event_type: 'node_started',
          step_name: 'fan-instance',
        })
      ).resolves.toEqual({ persisted: true });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0]?.[0]).toContain('INSERT INTO remote_agent_workflow_events');
      expect(mockQuery.mock.calls[0]?.[0]).toContain("status = 'running' FOR UPDATE");
    });

    test('does not persist a start after cancellation won the conditional insert', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await expect(
        persistWorkflowEventIfRunning({
          workflow_run_id: 'run-456',
          event_type: 'node_started',
          step_name: 'fan-instance',
        })
      ).resolves.toEqual({ persisted: false });
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    test('allows already-claimed deterministic work to extend through a pause', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([{}]));

      await expect(
        persistWorkflowEventIfRunning(
          {
            workflow_run_id: 'run-456',
            event_type: 'node_started',
            step_name: 'nested-fan-instance',
          },
          { allowPaused: true }
        )
      ).resolves.toEqual({ persisted: true });

      expect(mockQuery.mock.calls[0]?.[0]).toContain("status IN ('running', 'paused') FOR UPDATE");
    });
  });

  describe('persistWorkflowEvent', () => {
    test('propagates a storage failure for correctness-critical events', async () => {
      mockQuery.mockRejectedValueOnce(new Error('disk full'));

      await expect(
        persistWorkflowEvent({
          workflow_run_id: 'run-456',
          event_type: 'fan_out_instances',
          step_name: 'fan',
          data: { instances: [] },
        })
      ).rejects.toThrow('disk full');
    });

    test("waits for the run's previous write, which may fail, but not for other runs", async () => {
      let failFirst: (error: Error) => void = () => {};
      mockQuery.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failFirst = reject;
          })
      );
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      const write = (runId: string, step: string): Promise<void> =>
        persistWorkflowEvent({
          workflow_run_id: runId,
          event_type: 'node_started',
          step_name: step,
        });
      const queriedSteps = (): unknown[] =>
        mockQuery.mock.calls.map(([, params]) => (Array.isArray(params) ? params[4] : undefined));

      const first = write('run-a', 'first');
      const later = write('run-a', 'later');
      const otherRun = write('run-b', 'other');
      await otherRun;
      expect(queriedSteps()).toEqual(['first', 'other']);

      failFirst(new Error('connection lost'));
      await expect(first).rejects.toThrow('connection lost');
      await later;
      expect(queriedSteps()).toEqual(['first', 'other', 'later']);
    });
  });

  describe('listWorkflowEvents', () => {
    test('returns rows from query result', async () => {
      const events: WorkflowEventRow[] = [
        mockEvent,
        { ...mockEvent, id: 'evt-124', event_type: 'step_completed', step_index: 1 },
      ];
      mockQuery.mockResolvedValueOnce(createQueryResult(events));

      const result = await listWorkflowEvents('run-456');

      expect(result).toEqual(events);
      expect(mockQuery).toHaveBeenCalledWith(
        `SELECT * FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1
       ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
        ['run-456']
      );
    });

    test('throws wrapped error when query fails', async () => {
      mockQuery.mockRejectedValueOnce(new Error('timeout'));

      await expect(listWorkflowEvents('run-456')).rejects.toThrow(
        'Failed to list workflow events: timeout'
      );
    });
  });

  describe('listRunNodeActivity', () => {
    const activeOf = (result: Map<string, { active: string[] }>) =>
      new Map([...result].map(([runId, { active }]) => [runId, active]));

    test('folds parallel, terminal, skipped, duplicate, and retry lifecycle rows in order', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { workflow_run_id: 'run-a', step_name: 'alpha', event_type: 'node_started' },
          { workflow_run_id: 'run-a', step_name: 'alpha', event_type: 'node_started' },
          { workflow_run_id: 'run-a', step_name: 'completed', event_type: 'node_started' },
          { workflow_run_id: 'run-a', step_name: 'completed', event_type: 'node_completed' },
          { workflow_run_id: 'run-a', step_name: 'alpha', event_type: 'node_failed' },
          { workflow_run_id: 'run-a', step_name: 'alpha', event_type: 'node_started' },
          { workflow_run_id: 'run-a', step_name: 'skipped', event_type: 'node_started' },
          { workflow_run_id: 'run-a', step_name: 'skipped', event_type: 'node_skipped' },
          { workflow_run_id: 'run-a', step_name: 'cached', event_type: 'node_started' },
          {
            workflow_run_id: 'run-a',
            step_name: 'cached',
            event_type: 'node_skipped_prior_success',
          },
          { workflow_run_id: 'run-b', step_name: 'parallel-a', event_type: 'node_started' },
          { workflow_run_id: 'run-b', step_name: 'parallel-b', event_type: 'node_started' },
          { workflow_run_id: 'run-b', step_name: null, event_type: 'node_started' },
        ])
      );

      const result = await listRunNodeActivity(['run-a', 'run-b', 'run-c']);

      expect(activeOf(result)).toEqual(
        new Map([
          ['run-a', ['alpha']],
          ['run-b', ['parallel-a', 'parallel-b']],
          ['run-c', []],
        ])
      );
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining(
          'ORDER BY workflow_run_id, COALESCE(event_order, 0) ASC, created_at ASC, id ASC'
        ),
        [
          'run-a',
          'run-b',
          'run-c',
          'node_started',
          'node_suspended',
          'node_completed',
          'node_failed',
          'node_skipped',
          'node_skipped_prior_success',
          'provider_slot_wait',
        ]
      );
    });

    test('preserves activation order when a terminal node retries', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { workflow_run_id: 'run-active', step_name: 'zeta', event_type: 'node_started' },
          { workflow_run_id: 'run-active', step_name: 'alpha', event_type: 'node_started' },
          { workflow_run_id: 'run-retry', step_name: 'zeta', event_type: 'node_started' },
          { workflow_run_id: 'run-retry', step_name: 'alpha', event_type: 'node_started' },
          { workflow_run_id: 'run-retry', step_name: 'zeta', event_type: 'node_failed' },
          { workflow_run_id: 'run-retry', step_name: 'zeta', event_type: 'node_started' },
        ])
      );

      const result = await listRunNodeActivity(['run-active', 'run-retry']);

      expect(activeOf(result)).toEqual(
        new Map([
          ['run-active', ['zeta', 'alpha']],
          ['run-retry', ['alpha', 'zeta']],
        ])
      );
    });

    test('queues an active node from its slot wait until admission or its terminal event', async () => {
      const wait = (state: 'waiting' | 'admitted', provider = 'claude'): string =>
        JSON.stringify({ state, nodeId: 'n', provider, attemptId: 'a', capacity: 1 });
      const row = (run: string, step: string, event_type: string, data = '{}') => ({
        id: `${run}-${step}-${event_type}`,
        workflow_run_id: run,
        step_name: step,
        event_type,
        data,
      });
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          row('run-q', 'queued', 'node_started'),
          row('run-q', 'queued', 'provider_slot_wait', wait('waiting', 'codex')),
          row('run-q', 'admitted', 'node_started'),
          row('run-q', 'admitted', 'provider_slot_wait', wait('waiting')),
          row('run-q', 'admitted', 'provider_slot_wait', wait('admitted')),
          row('run-q', 'ended', 'node_started'),
          row('run-q', 'ended', 'provider_slot_wait', wait('waiting')),
          row('run-q', 'ended', 'node_failed'),
          // A retry starts the node again; the earlier attempt's wait does not carry over.
          row('run-q', 'retried', 'node_started'),
          row('run-q', 'retried', 'provider_slot_wait', wait('waiting')),
          row('run-q', 'retried', 'node_failed'),
          row('run-q', 'retried', 'node_started'),
          // SQLite hands the JSON column back as text, PostgreSQL as a value.
          { ...row('run-q', 'parsed', 'node_started') },
          {
            ...row('run-q', 'parsed', 'provider_slot_wait'),
            data: JSON.parse(wait('waiting')) as unknown,
          },
        ])
      );

      const result = await listRunNodeActivity(['run-q']);

      expect(result.get('run-q')).toEqual({
        active: ['queued', 'admitted', 'retried', 'parsed'],
        queued: [
          { node_id: 'queued', provider: 'codex' },
          { node_id: 'parsed', provider: 'claude' },
        ],
      });
    });

    test('returns an empty map without querying for an empty run list', async () => {
      expect(await listRunNodeActivity([])).toEqual(new Map());
      expect(mockQuery).not.toHaveBeenCalled();
    });

    test('propagates query failures', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection refused'));

      await expect(listRunNodeActivity(['run-a'])).rejects.toThrow('connection refused');
    });
  });

  describe('listEventsForRuns', () => {
    test('groups the requested event types by run in one query, with an entry for every run', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { workflow_run_id: 'run-a', step_name: 'plan', event_type: 'node_started', data: '{}' },
          {
            workflow_run_id: 'run-a',
            step_name: 'plan',
            event_type: 'node_completed',
            data: '{"node_output":"done"}',
          },
          { workflow_run_id: 'run-b', step_name: 'build', event_type: 'node_failed', data: {} },
        ])
      );

      const result = await listEventsForRuns(
        ['run-a', 'run-b', 'run-c'],
        ['node_started', 'node_completed', 'node_failed']
      );

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining(
          'ORDER BY workflow_run_id, COALESCE(event_order, 0) ASC, created_at ASC, id ASC'
        ),
        ['run-a', 'run-b', 'run-c', 'node_started', 'node_completed', 'node_failed']
      );
      expect([...result.keys()]).toEqual(['run-a', 'run-b', 'run-c']);
      expect(result.get('run-a')?.map(row => [row.event_type, row.data])).toEqual([
        ['node_started', {}],
        ['node_completed', { node_output: 'done' }],
      ]);
      expect(result.get('run-b')).toHaveLength(1);
      expect(result.get('run-c')).toEqual([]);
    });

    test('throws wrapped error on query failure', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection lost'));

      await expect(listEventsForRuns(['run-a'], ['node_started'])).rejects.toThrow(
        'Failed to list events for runs'
      );
    });

    test('keeps a malformed row out of the log and the error it throws', async () => {
      const privateText = 'PRIVATE_EVENT_TEXT';
      const data = `{"broken":${privateText}}`;
      expect(() => JSON.parse(data)).toThrow(privateText);
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            id: 'event-private',
            workflow_run_id: 'run-a',
            step_name: 'plan',
            event_type: 'node_started',
            data,
          },
        ])
      );
      mockLogger.error.mockClear();

      const error = await listEventsForRuns(['run-a'], ['node_started'], {
        strict: true,
      }).then(
        () => null,
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'Event event-private of run run-a holds data that is not JSON'
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        { runId: 'run-a', eventId: 'event-private' },
        'db.workflow_event_data_unreadable'
      );
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      const capturedLogs = JSON.stringify(
        [mockLogger.warn.mock.calls, mockLogger.error.mock.calls],
        (_key, value: unknown) => (value instanceof Error ? value.message : value)
      );
      expect(`${(error as Error).message}\n${capturedLogs}`).not.toContain(privateText);
    });

    test('returns an empty map without querying for an empty run list', async () => {
      expect(await listEventsForRuns([], ['node_started'])).toEqual(new Map());
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  describe('getDagResumeSnapshot', () => {
    test('returns outputs and summed tokens from node_completed events', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: {
              node_output: 'output A',
              tokens: { input: 40, output: 4, cacheRead: 20, cacheWrite: 0 },
            },
          },
          {
            step_name: 'node-b',
            event_type: 'node_completed',
            data: {
              node_output: 'output B',
              tokens: { input: 60, output: 6, cacheRead: 30, cacheWrite: 5 },
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-123');

      expect(result.completedNodeOutputs).toEqual(
        new Map([
          ['node-a', { output: 'output A' }],
          ['node-b', { output: 'output B' }],
        ])
      );
      expect(result.tokens).toEqual({
        input: 100,
        output: 10,
        cacheRead: 50,
        cacheWrite: 5,
      });
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('event_type IN'),
        expect.arrayContaining(['run-123', 'node_completed'])
      );
    });

    test('carries structured_output back out; rows without it stay text-only (#2637)', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'typed',
            event_type: 'node_completed',
            data: { node_output: '{"green":true}', structured_output: { green: true } },
          },
          {
            step_name: 'legacy',
            event_type: 'node_completed',
            data: { node_output: 'plain text' },
          },
          {
            // A resume re-emit copies the value forward, so a SECOND resume sees it.
            step_name: 'replayed',
            event_type: 'node_skipped_prior_success',
            data: { node_output: '{"n":1}', structured_output: { n: 1 } },
          },
          {
            // `false` is a legitimate value — presence-keyed, never truthiness.
            step_name: 'falsy',
            event_type: 'node_completed',
            data: { node_output: 'false', structured_output: false },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-structured');

      expect(result.completedNodeOutputs.get('typed')).toEqual({
        output: '{"green":true}',
        structuredOutput: { green: true },
      });
      expect(result.completedNodeOutputs.get('legacy')).toEqual({ output: 'plain text' });
      expect(result.completedNodeOutputs.get('replayed')).toEqual({
        output: '{"n":1}',
        structuredOutput: { n: 1 },
      });
      expect(result.completedNodeOutputs.get('falsy')).toEqual({
        output: 'false',
        structuredOutput: false,
      });
    });

    test('carries the path contract back out, reading a legacy declared_fields row as depth-1 paths (#2453)', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            // A `workflow:` node completes under the CHILD's contract, which the parent's
            // own definition does not state — so resume has to read it back, not re-derive it.
            step_name: 'sub',
            event_type: 'node_completed',
            data: {
              node_output: '{"green":true}',
              structured_output: { green: true },
              declared_fields: ['green', 'note'],
              declared_output_paths: [['green'], ['note'], ['note', 'text']],
            },
          },
          {
            // Written by an older binary (or its resume re-emit): only the root fields.
            step_name: 'replayed-sub',
            event_type: 'node_skipped_prior_success',
            data: { node_output: '{"n":1}', declared_fields: ['n'] },
          },
          {
            // Pre-#2453 row: absent key, so the executor re-derives from the loaded schema.
            step_name: 'legacy-sub',
            event_type: 'node_completed',
            data: { node_output: '{"green":true}', structured_output: { green: true } },
          },
          {
            // Corrupt/foreign shape is not a contract: degrade to "none", never authorize
            // field access from something no writer of ours produced.
            step_name: 'corrupt-sub',
            event_type: 'node_completed',
            data: { node_output: '{}', declared_fields: ['ok', 7] },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-contracts');

      expect(result.completedNodeOutputs.get('sub')).toEqual({
        output: '{"green":true}',
        structuredOutput: { green: true },
        declaredOutputPaths: [['green'], ['note'], ['note', 'text']],
      });
      expect(result.completedNodeOutputs.get('replayed-sub')).toEqual({
        output: '{"n":1}',
        declaredOutputPaths: [['n']],
      });
      expect(result.completedNodeOutputs.get('legacy-sub')).toEqual({
        output: '{"green":true}',
        structuredOutput: { green: true },
      });
      expect(result.completedNodeOutputs.get('corrupt-sub')).toEqual({ output: '{}' });
    });

    test('rejects malformed persisted nested contracts instead of restoring schemaless output', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'sub',
            event_type: 'node_completed',
            data: { node_output: '{}', declared_output_paths: [[]] },
          },
        ])
      );
      await expect(getDagResumeSnapshot('bad-contract')).rejects.toThrow();
    });

    test('reports cache from a mixed run as a floor instead of withholding it', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'legacy',
            event_type: 'node_completed',
            data: { tokens: { input: 40, output: 4 } },
          },
          {
            step_name: 'current',
            event_type: 'node_completed',
            data: { tokens: { input: 60, output: 6, cacheRead: 30, cacheWrite: 0 } },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-mixed-cache');

      // The legacy row narrows the cache total rather than erasing it; input is unchanged.
      expect(result.tokens).toEqual({
        input: 100,
        output: 10,
        cacheRead: 30,
        cacheWrite: 0,
        cachePartial: true,
      });
    });

    test('leaves cache absent and unflagged when no event reported it', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'legacy-a',
            event_type: 'node_completed',
            data: { tokens: { input: 40, output: 4 } },
          },
          {
            step_name: 'legacy-b',
            event_type: 'node_completed',
            data: { tokens: { input: 60, output: 6 } },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-all-legacy');

      // A run written entirely by a pre-#2654 build resumes exactly as before.
      expect(result.tokens).toEqual({ input: 100, output: 10 });
    });

    test('propagates a persisted cachePartial flag into the resumed total', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'loop-total',
            event_type: 'node_completed',
            data: {
              tokens: { input: 500, output: 50, cacheRead: 300, cachePartial: true },
            },
          },
          {
            step_name: 'plain',
            event_type: 'node_completed',
            data: { tokens: { input: 100, output: 10, cacheRead: 40 } },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-partial-node');

      // Every row reports cacheRead, so the axis alone looks complete — the flag
      // survives only because it round-trips through the persisted event.
      expect(result.tokens).toEqual({
        input: 600,
        output: 60,
        cacheRead: 340,
        cachePartial: true,
      });
    });

    test('includes failed-node usage without treating the failed node as completed', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'done',
            event_type: 'node_completed',
            data: {
              node_output: 'kept',
              cost_usd: 0.01,
              tokens: { input: 10, output: 1, cacheRead: 5, cacheWrite: 0 },
            },
          },
          {
            step_name: 'retry-me',
            event_type: 'node_failed',
            data: {
              error: 'provider failed after reporting usage',
              cost_usd: 0.02,
              tokens: { input: 20, output: 2 },
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-failed-usage');

      expect(result.completedNodeOutputs).toEqual(new Map([['done', { output: 'kept' }]]));
      expect(result.costUsd).toBeCloseTo(0.03, 10);
      // The failed row reports no cache, so the completed row's cache survives as a floor.
      expect(result.tokens).toEqual({
        input: 30,
        output: 3,
        cacheRead: 5,
        cacheWrite: 0,
        cachePartial: true,
      });
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('event_type IN'),
        expect.arrayContaining(['run-failed-usage', 'node_failed'])
      );
    });

    test('a later node_failed row supersedes an earlier node_completed row for the same step (#2705 R2)', async () => {
      // Before #2705, a non-always_run node that once completed could never be
      // re-attempted, so a node_completed → node_failed sequence for the same
      // step_name was impossible. #2705's own invalidate-and-re-execute
      // mechanism is the first thing that can produce that sequence: a cached
      // node gets invalidated, re-executes, and the fresh attempt fails. If the
      // earlier node_completed entry survives in the map, the NEXT resume's
      // cache-eligibility check sees a stale success instead of the node's own
      // most recent (failed) outcome.
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'flaky',
            event_type: 'node_completed',
            data: { node_output: 'first attempt succeeded' },
          },
          {
            step_name: 'flaky',
            event_type: 'node_failed',
            data: { error: 'second attempt (re-executed via invalidation) crashed' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-completed-then-failed');

      // The failed row is the step's most recent real outcome; the stale
      // node_completed entry must not survive the chronological walk.
      expect(result.completedNodeOutputs.has('flaky')).toBe(false);
    });

    test('a node_completed row after a node_failed row for the same step re-adds it (chronological order wins)', async () => {
      // Symmetric check: if the node later succeeds (a subsequent resume re-runs
      // it and this time it completes), that success must be honoured — the
      // delete on node_failed must not leave a permanent tombstone.
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'flaky',
            event_type: 'node_failed',
            data: { error: 'first attempt crashed' },
          },
          {
            step_name: 'flaky',
            event_type: 'node_completed',
            data: { node_output: 'second attempt succeeded' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-failed-then-completed');

      expect(result.completedNodeOutputs.get('flaky')).toEqual({
        output: 'second attempt succeeded',
      });
    });

    test('sums cache axes reported by a failed node into the resumed total', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'done',
            event_type: 'node_completed',
            data: {
              node_output: 'kept',
              tokens: { input: 10, output: 1, cacheRead: 5, cacheWrite: 2 },
            },
          },
          {
            step_name: 'retry-me',
            event_type: 'node_failed',
            data: {
              error: 'provider failed after reporting usage',
              tokens: { input: 20, output: 2, cacheRead: 8, cacheWrite: 3 },
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-failed-cache');

      expect(result.tokens).toEqual({
        input: 30,
        output: 3,
        cacheRead: 13,
        cacheWrite: 5,
      });
    });

    test('returns outputs from node_skipped_prior_success events (multi-resume)', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'output A', tokens: { input: 40, output: 4 } },
          },
          {
            step_name: 'node-b',
            event_type: 'node_skipped_prior_success',
            data: {
              reason: 'prior_success',
              node_output: 'output B',
              tokens: { input: 999, output: 999 },
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-resume');

      expect(result.completedNodeOutputs.size).toBe(2);
      expect(result.completedNodeOutputs.get('node-a')).toEqual({ output: 'output A' });
      expect(result.completedNodeOutputs.get('node-b')).toEqual({ output: 'output B' });
      expect(result.tokens).toEqual({ input: 40, output: 4 });
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('event_type IN'),
        expect.arrayContaining(['run-resume', 'node_skipped_prior_success'])
      );
    });

    test('returns outputs when only node_skipped_prior_success rows exist (no node_completed)', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-x',
            event_type: 'node_skipped_prior_success',
            data: { reason: 'prior_success', node_output: 'skipped output X' },
          },
          {
            step_name: 'node-y',
            event_type: 'node_skipped_prior_success',
            data: { reason: 'prior_success', node_output: 'skipped output Y' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-all-skipped');

      expect(result.completedNodeOutputs.size).toBe(2);
      expect(result.completedNodeOutputs.get('node-x')).toEqual({ output: 'skipped output X' });
      expect(result.completedNodeOutputs.get('node-y')).toEqual({ output: 'skipped output Y' });
      expect(result.tokens).toBeUndefined();
    });

    test('parses JSON string data (SQLite path)', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: JSON.stringify({
              node_output: 'parsed output',
              tokens: { input: 8, output: 2 },
            }),
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-456');

      expect(result.completedNodeOutputs.get('node-a')).toEqual({ output: 'parsed output' });
      expect(result.tokens).toEqual({ input: 8, output: 2 });
    });

    test('skips rows with null step_name', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: null,
            event_type: 'node_completed',
            data: { node_output: 'should be skipped', tokens: { input: 99, output: 99 } },
          },
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'kept', tokens: { input: 1, output: 2 } },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-789');

      expect(result.completedNodeOutputs).toEqual(new Map([['node-a', { output: 'kept' }]]));
      expect(result.tokens).toEqual({ input: 1, output: 2 });
    });

    test('preserves valid outputs while marking malformed and non-finite token totals unknown', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 123, tokens: { input: 10, output: 1 } },
          },
          {
            step_name: 'node-b',
            event_type: 'node_completed',
            data: { duration_ms: 500, tokens: { input: 'bad', output: 2 } },
          },
          {
            step_name: 'node-c',
            event_type: 'node_completed',
            data: { node_output: 'valid', tokens: { input: Number.NaN, output: Infinity } },
          },
          {
            step_name: 'node-d',
            event_type: 'node_completed',
            data: { node_output: 'also valid' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-filter');

      expect(result.completedNodeOutputs).toEqual(
        new Map([
          ['node-c', { output: 'valid' }],
          ['node-d', { output: 'also valid' }],
        ])
      );
      expect(result.tokens).toBeUndefined();
      expect(result.tokensUnknown).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledTimes(2);
    });

    test('skips corrupt JSON rows without losing other rows', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'good first', tokens: { input: 3, output: 1 } },
          },
          { step_name: 'node-b', event_type: 'node_completed', data: '{bad json' },
          {
            step_name: 'node-c',
            event_type: 'node_completed',
            data: { node_output: 'good last', tokens: { input: 7, output: 2 } },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-corrupt');

      expect(result.completedNodeOutputs.size).toBe(2);
      expect(result.completedNodeOutputs.get('node-a')).toEqual({ output: 'good first' });
      expect(result.completedNodeOutputs.get('node-c')).toEqual({ output: 'good last' });
      expect(result.tokens).toEqual({ input: 10, output: 3 });
    });

    // #2469: cost is restored across resume passes exactly like tokens. Before this,
    // only tokens were summed, so a resumed run's cost silently reset to the current
    // pass — and once a FAILED run started persisting cost, the figure would have gone
    // down after a successful resume.
    test('sums cost_usd from node_completed events', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'output A', cost_usd: 0.02, tokens: { input: 40, output: 4 } },
          },
          {
            step_name: 'node-b',
            event_type: 'node_completed',
            data: { node_output: 'output B', cost_usd: 0.03 },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-cost');

      expect(result.costUsd).toBeCloseTo(0.05, 10);
      expect(result.tokens).toEqual({ input: 40, output: 4 });
    });

    test('excludes cost_usd on node_skipped_prior_success rows (multi-resume)', async () => {
      // A prior-success replay must not re-charge a node an earlier pass already
      // counted — otherwise every resume multiplies that node's cost.
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'output A', cost_usd: 0.02 },
          },
          {
            step_name: 'node-b',
            event_type: 'node_skipped_prior_success',
            data: { reason: 'prior_success', node_output: 'output B', cost_usd: 999 },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-cost-resume');

      expect(result.costUsd).toBeCloseTo(0.02, 10);
    });

    test('ignores malformed and non-finite cost_usd while keeping valid rows', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'node-a',
            event_type: 'node_completed',
            data: { node_output: 'valid', cost_usd: 0.01 },
          },
          {
            step_name: 'node-b',
            event_type: 'node_completed',
            data: { node_output: 'string cost', cost_usd: '0.5' },
          },
          {
            step_name: 'node-c',
            event_type: 'node_completed',
            data: { node_output: 'nan cost', cost_usd: Number.NaN },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-cost-malformed');

      expect(result.costUsd).toBeCloseTo(0.01, 10);
      expect(result.completedNodeOutputs.size).toBe(3);
      expect(mockLogger.warn).toHaveBeenCalledTimes(2);
    });

    // #2469: a loop_group writes a roll-up node_completed row whose cost_usd restates
    // what its own `<groupId>.<nodeId>` body rows already carry. Summing both counted
    // that group twice — the same silently-wrong number this work exists to remove,
    // pointing the other way. The roll-up is marked `aggregate: true` and skipped here.
    test('excludes usage on aggregate rows while keeping their output', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'group.body',
            event_type: 'node_completed',
            data: { node_output: 'iteration 1', cost_usd: 0.01, tokens: { input: 10, output: 1 } },
          },
          {
            step_name: 'group',
            event_type: 'node_completed',
            data: { node_output: 'last iteration', cost_usd: 0.01, aggregate: true },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-loop-group');

      // The leaves are authoritative: 0.01 total, not 0.02.
      expect(result.costUsd).toBeCloseTo(0.01, 10);
      expect(result.tokens).toEqual({ input: 10, output: 1 });
      // The roll-up still marks the group node completed, so resume skips it rather
      // than re-running the whole group.
      expect(result.completedNodeOutputs.get('group')).toEqual({ output: 'last iteration' });
      expect(result.completedNodeOutputs.get('group.body')).toEqual({ output: 'iteration 1' });
    });

    test('uses durable composed-instance summaries instead of their fallible inner rows', async () => {
      const first = '__archon_fan_out__fan__root__item-a';
      const second = '__archon_fan_out__fan__root__item-b';
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: `${first}__fan__item-a__work`,
            event_type: 'node_completed',
            data: { node_output: 'leaf', cost_usd: 0.01, tokens: { input: 10, output: 1 } },
          },
          {
            step_name: first,
            event_type: 'node_completed',
            data: {
              node_output: 'done-a',
              type: 'compose_fan_out_instance',
              aggregate: true,
              cost_usd: 0.01,
              tokens: { input: 10, output: 1 },
            },
          },
          // The second instance proves the durable summary remains sufficient when its
          // fire-and-forget leaf event never reached storage before the process died.
          {
            step_name: second,
            event_type: 'node_completed',
            data: {
              node_output: 'done-b',
              type: 'compose_fan_out_instance',
              aggregate: true,
              cost_usd: 0.02,
              tokens: { input: 20, output: 2 },
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-compose-accounting');

      expect(result.costUsd).toBeCloseTo(0.03, 10);
      expect(result.tokens).toEqual({ input: 30, output: 3 });
    });

    describe('node_output_spill_path preference (#2726)', () => {
      let spillDir: string;

      beforeEach(async () => {
        spillDir = await mkdtemp(join(tmpdir(), 'archon-resume-snapshot-spill-'));
      });

      afterEach(async () => {
        await removeTempTree(spillDir);
      });

      test('reads the full spilled content instead of the truncated preview', async () => {
        const fullOutput = 'x'.repeat(50_000);
        const spillPath = join(spillDir, 'big-node.nodeoutput');
        await writeFile(spillPath, fullOutput);

        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'big-node',
              event_type: 'node_completed',
              data: {
                node_output: 'x'.repeat(100) + '\n\n… [truncated; original output was 50000 bytes]',
                node_output_truncated: true,
                node_output_original_bytes: 50_000,
                node_output_spill_path: spillPath,
              },
            },
          ])
        );

        const result = await getDagResumeSnapshot('run-spill');

        expect(result.completedNodeOutputs.get('big-node')).toEqual({ output: fullOutput });
        expect(result.completedNodeOutputs.get('big-node')?.output.length).toBe(50_000);
      });

      test('falls back to the preview when the spill file is missing, without throwing', async () => {
        const missingPath = join(spillDir, 'does-not-exist.nodeoutput');

        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'orphaned-node',
              event_type: 'node_completed',
              data: {
                node_output: 'preview text' + '\n\n… [truncated; original output was 99999 bytes]',
                node_output_truncated: true,
                node_output_original_bytes: 99_999,
                node_output_spill_path: missingPath,
              },
            },
          ])
        );

        const snapshot = await getDagResumeSnapshot('run-spill-missing');

        expect(snapshot.completedNodeOutputs.get('orphaned-node')?.output).toBe(
          'preview text' + '\n\n… [truncated; original output was 99999 bytes]'
        );
        expect(snapshot.completedNodeOutputs.get('orphaned-node')).toMatchObject({
          outputTruncation: { originalBytes: 99_999, spillPath: missingPath },
        });
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ spillPath: missingPath }),
          'db.workflow_dag_node_output_spill_read_failed'
        );
      });

      test('falls back to the preview when the spill file no longer matches the recorded byte length (#2726)', async () => {
        // Simulates the crash-window race: the spill file at this path was overwritten by
        // a LATER execution of the same node (a resume re-execution via always_run or
        // stale-dependency invalidation), but this row's own event insert is the one that
        // ended up durable. The spill no longer describes what this row actually recorded.
        const spillPath = join(spillDir, 'racy-node.nodeoutput');
        await writeFile(spillPath, 'z'.repeat(12_345)); // a DIFFERENT execution's content

        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'racy-node',
              event_type: 'node_completed',
              data: {
                node_output: 'preview text' + '\n\n… [truncated; original output was 50000 bytes]',
                node_output_truncated: true,
                node_output_original_bytes: 50_000,
                node_output_spill_path: spillPath,
              },
            },
          ])
        );

        const snapshot = await getDagResumeSnapshot('run-spill-stale');

        expect(snapshot.completedNodeOutputs.get('racy-node')?.output).toBe(
          'preview text' + '\n\n… [truncated; original output was 50000 bytes]'
        );
        expect(snapshot.completedNodeOutputs.get('racy-node')).toMatchObject({
          outputTruncation: { originalBytes: 50_000, spillPath },
        });
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            spillPath,
            expectedBytes: 50_000,
            actualBytes: 12_345,
          }),
          'db.workflow_dag_node_output_spill_stale'
        );
      });

      test('retains truncated provenance when the spill cannot be read and keeps the logical value', async () => {
        // A directory is deterministically unreadable as file content on supported runtimes.
        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'structured-node',
              event_type: 'node_skipped_prior_success',
              data: {
                node_output: 'preview',
                structured_output: { findings: ['durable'] },
                node_output_truncated: true,
                node_output_original_bytes: 40_000,
                node_output_spill_path: spillDir,
              },
            },
          ])
        );
        const snapshot = await getDagResumeSnapshot('run-unreadable-spill');
        expect(snapshot.completedNodeOutputs.get('structured-node')).toEqual({
          output: 'preview',
          structuredOutput: { findings: ['durable'] },
          outputTruncation: { originalBytes: 40_000, spillPath: spillDir },
        });
      });

      test('keeps explicit truncation even when no original spill provenance was persisted', async () => {
        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'preview-node',
              event_type: 'node_completed',
              data: { node_output: 'preview', node_output_truncated: true },
            },
          ])
        );
        const snapshot = await getDagResumeSnapshot('run-preview-only');
        expect(snapshot.completedNodeOutputs.get('preview-node')).toEqual({
          output: 'preview',
          outputTruncation: { originalBytes: null, spillPath: null },
        });
      });

      test('does not attempt a spill read when no spill path is recorded', async () => {
        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            {
              step_name: 'small-node',
              event_type: 'node_completed',
              data: { node_output: 'small output' },
            },
          ])
        );

        const result = await getDagResumeSnapshot('run-no-spill');

        expect(result.completedNodeOutputs.get('small-node')).toEqual({ output: 'small output' });
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });
    });

    test.each([...NODE_STATE_EVENT_TYPES])(
      'honors latest %s when hydrating earlier success',
      async eventType => {
        const expected = {
          node_started: { cached: false, active: true },
          node_suspended: { cached: false, active: true },
          node_completed: { cached: true, active: false },
          node_failed: { cached: false, active: false },
          node_skipped: { cached: false, active: false },
          node_skipped_prior_success: { cached: true, active: false },
          node_prior_cache_invalidated: { cached: false, active: false },
          node_always_run_reset: { cached: false, active: false },
        } satisfies Record<NodeStateEventType, { cached: boolean; active: boolean }>;
        const rows = [
          {
            step_name: 'consumer',
            event_type: 'node_completed',
            data: { node_output: 'old', tokens: { input: 10, output: 1 }, cost_usd: 2 },
          },
          { step_name: 'consumer', event_type: 'node_started', data: {} },
          { step_name: 'consumer', event_type: eventType, data: { node_output: 'latest' } },
        ];
        // Model the real SQL selection: returning every mocked row would miss an omitted kind.
        mockQuery.mockImplementationOnce(async (_sql, params) =>
          createQueryResult(
            rows.filter(row => Array.isArray(params) && params.includes(row.event_type))
          )
        );
        const snapshot = await getDagResumeSnapshot('run-node-state-fold');
        expect(snapshot.completedNodeOutputs.get('consumer')).toEqual(
          expected[eventType].cached ? { output: 'latest' } : undefined
        );
        expect(snapshot.unresolvedNodeStarts.has('consumer')).toBe(expected[eventType].active);
        expect(snapshot.tokens).toEqual({ input: 10, output: 1 });
        expect(snapshot.costUsd).toBe(2);
      }
    );

    test('selects reusable text outputs, unfinished invocations, and own usage', async () => {
      // Typed rows carry the scope in `accounting`, not the legacy `aggregate` marker.
      const typedUsage = (accounting: 'node' | 'aggregate', input: number, cost_usd: number) => ({
        node: { id: 'worker', kind: 'exec', runtime: 'sh' },
        invocation: {
          id: `${accounting}-invocation`,
          startedAt: '2026-09-22T10:00:00Z',
          loopPath: [],
        },
        attempt: { id: `${accounting}-attempt`, startedAt: '2026-09-22T10:00:00Z' },
        binding: {},
        timing: { startedAt: '2026-09-22T10:00:00Z' },
        spend: {
          tokens: { source: 'unavailable', reason: 'not_applicable' },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting,
        tokens: { input, output: 1 },
        cost_usd,
      });
      const failedFanOut = finishNodeExecution(
        startNodeExecution({
          runId: 'run-double',
          path: 'work',
          node: {
            id: 'work',
            kind: 'workflow',
            workflow: 'child',
            fan_out: { items: '[1,2,3]', join: 'all_done', max_parallel: 1 },
          },
          invocation: {
            id: 'fan-out-invocation',
            startedAt: '2026-09-22T10:00:00Z',
            loopPath: [],
          },
        }),
        {
          status: 'failed',
          failureKind: 'child_failed',
          error: "fan_out node 'work' refused all 3 children at spawn: refused",
        }
      );
      const rows = [
        serializeNodeStateRecord(failedFanOut),
        { step_name: 'text', event_type: 'node_completed', data: { node_output: 'kept' } },
        { step_name: 'number', event_type: 'node_completed', data: { node_output: 42 } },
        { step_name: 'object', event_type: 'node_completed', data: { node_output: { a: 1 } } },
        { step_name: 'null', event_type: 'node_completed', data: { node_output: null } },
        { step_name: 'missing', event_type: 'node_completed', data: {} },
        { step_name: 'superseded', event_type: 'node_completed', data: { node_output: 'old' } },
        { step_name: 'superseded', event_type: 'node_completed', data: { node_output: 7 } },
        { step_name: 'restarted', event_type: 'node_completed', data: { node_output: 'old' } },
        { step_name: 'restarted', event_type: 'node_started', data: {} },
        { step_name: 'failed', event_type: 'node_completed', data: { node_output: 'old' } },
        { step_name: 'failed', event_type: 'node_failed', data: { error: 'boom' } },
        { step_name: 'own', event_type: 'node_completed', data: typedUsage('node', 3, 0.5) },
        {
          step_name: 'text',
          event_type: 'node_deferred_usage',
          data: {
            cost_usd: 0.25,
            tokens: { input: 2, output: 1, cacheRead: 4, cacheWrite: 2, cachePartial: true },
          },
        },
        {
          step_name: 'rollup',
          event_type: 'node_completed',
          data: typedUsage('aggregate', 30, 5),
        },
      ];
      mockQuery.mockResolvedValueOnce(createQueryResult(rows));

      const production = await getDagResumeSnapshot('run-double');

      expect(production.completedNodeOutputs).toEqual(new Map([['text', { output: 'kept' }]]));
      expect([...production.unfinishedInvocations!.values()]).toEqual([
        executionMetadata(failedFanOut),
      ]);
      expect(production.tokens).toEqual({
        input: 5,
        output: 2,
        cacheRead: 4,
        cacheWrite: 2,
        cachePartial: true,
      });
      expect(production.costUsd).toBe(0.75);
    });

    test('deferred segments add usage without changing unfinished invocation or reusable output', async () => {
      const execution = startNodeExecution({
        runId: 'run-deferred',
        path: 'group.review',
        node: {
          id: 'review',
          kind: 'loop',
          loop: { prompt: 'Review', until: 'DONE', max_iterations: 3, fresh_context: false },
        },
        invocation: { id: 'inv', startedAt: '2026-09-22T10:00:00Z', loopPath: [] },
      });
      const started = serializeNodeStateRecord(execution);
      const suspendedExecution = finishNodeExecution(
        execution,
        { status: 'suspended', point: 'interactive_loop' },
        { tokens: { input: 10, output: 5 }, costUsd: 0.25 }
      );
      const suspended = serializeNodeStateRecord(suspendedExecution);
      const deferred = {
        step_name: 'group.review',
        event_type: 'node_deferred_usage',
        data: {
          accounting: 'node',
          cost_usd: 0.5,
          tokens: {
            input: 20,
            output: 10,
            cacheRead: 4,
            cacheWrite: 2,
            cachePartial: true as const,
          },
        },
      };
      mockQuery.mockResolvedValueOnce(createQueryResult([started, suspended, deferred]));
      const running = await getDagResumeSnapshot('run-deferred');
      expect(running.completedNodeOutputs.size).toBe(0);
      expect(running.unresolvedNodeStarts.has('group.review')).toBe(true);
      expect([...running.unfinishedInvocations!.values()]).toEqual([
        executionMetadata(suspendedExecution),
      ]);
      expect(running.costUsd).toBe(0.5);
      expect(running.tokens).toEqual(deferred.data.tokens);
      const rows = [
        started,
        suspended,
        deferred,
        {
          ...deferred,
          data: { cost_usd: 0.25, tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 } },
        },
        {
          step_name: 'group.review',
          event_type: 'node_failed',
          data: {
            cost_usd: 0.25,
            tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
            error: 'failed',
          },
        },
        {
          step_name: 'group.review',
          event_type: 'node_completed',
          data: {
            cost_usd: 0.25,
            tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
            node_output: 'done',
          },
        },
        {
          step_name: 'group',
          event_type: 'node_deferred_usage',
          data: { accounting: 'aggregate', cost_usd: 99 },
        },
        {
          step_name: 'group',
          event_type: 'node_completed',
          data: { aggregate: true, cost_usd: 99 },
        },
      ];
      mockQuery.mockResolvedValueOnce(createQueryResult(rows));
      const completed = await getDagResumeSnapshot('run-deferred');
      expect(completed.costUsd).toBe(1.25);
      expect(completed.tokens).toEqual({
        input: 50,
        output: 25,
        cacheRead: 10,
        cacheWrite: 5,
        cachePartial: true,
      });
      expect(completed.completedNodeOutputs.get('group.review')?.output).toBe('done');
      expect(completed.unresolvedNodeStarts.has('group.review')).toBe(false);
    });

    test('authoritative composed instance totals suppress deferred leaf usage', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'fan__item__review',
            event_type: 'node_deferred_usage',
            data: { cost_usd: 0.25, tokens: { input: 10, output: 5 } },
          },
          {
            step_name: 'fan__item',
            event_type: 'node_completed',
            data: {
              type: 'compose_fan_out_instance',
              aggregate: true,
              cost_usd: 0.75,
              tokens: { input: 30, output: 15 },
            },
          },
        ])
      );
      const snapshot = await getDagResumeSnapshot('run-scope');
      expect(snapshot.costUsd).toBe(0.75);
      expect(snapshot.tokens).toEqual({ input: 30, output: 15 });
    });

    test('deferred usage preserves reusable success and marks malformed tokens unknown', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'review', event_type: 'node_completed', data: { node_output: 'kept' } },
          {
            step_name: 'review',
            event_type: 'node_deferred_usage',
            data: { cost_usd: Infinity, tokens: { input: NaN, output: 5 } },
          },
        ])
      );
      const snapshot = await getDagResumeSnapshot('run-invalid-deferred');
      expect(snapshot.completedNodeOutputs.get('review')?.output).toBe('kept');
      expect(snapshot.costUsd).toBeUndefined();
      expect(snapshot.tokens).toBeUndefined();
      expect(snapshot.tokensUnknown).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.anything(),
        'db.workflow_dag_node_tokens_invalid_ignored'
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.anything(),
        'db.workflow_dag_node_cost_invalid_ignored'
      );
    });

    test('an unreadable persisted calls list keeps the totals and marks the breakdown partial', async () => {
      const tokens = { input: 10, output: 5, calls: [{ input: 'x' }] };
      const current = {
        node: { id: 'review', kind: 'exec', runtime: 'sh' },
        invocation: { id: 'inv', startedAt: '2026-09-22T10:00:00Z', loopPath: [] },
        attempt: { id: 'att', startedAt: '2026-09-22T10:00:00Z' },
        binding: {},
        timing: { startedAt: '2026-09-22T10:00:00Z' },
        spend: {
          tokens: { source: 'provider', value: tokens },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting: 'node',
      };
      // A legacy flat row and a row carrying current execution metadata.
      for (const data of [
        { node_output: 'kept', tokens },
        { ...current, node_output: 'kept', tokens },
      ]) {
        mockLogger.warn.mockClear();
        mockQuery.mockResolvedValueOnce(
          createQueryResult([{ step_name: 'review', event_type: 'node_completed', data }])
        );
        const snapshot = await getDagResumeSnapshot('run-invalid-calls');
        expect(snapshot.completedNodeOutputs.get('review')?.output).toBe('kept');
        expect(snapshot.tokens).toEqual({ input: 10, output: 5, callsPartial: true });
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.anything(),
          'workflow.node_record_calls_invalid_ignored'
        );
      }
    });

    test('returns an empty snapshot when no events exist', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      const result = await getDagResumeSnapshot('run-empty');

      expect(result.completedNodeOutputs.size).toBe(0);
      expect(result.tokens).toBeUndefined();
      expect(result.costUsd).toBeUndefined();
      expect(result.fanOutSnapshots.size).toBe(0);
      expect(result.unresolvedNodeStarts.size).toBe(0);
    });

    test('refuses to resume through a corrupt typed completion instead of replaying its effects', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'publish',
            event_type: 'node_completed',
            data: { node_output: 'published', invocation: { id: 'incomplete' } },
          },
        ])
      );
      await expect(getDagResumeSnapshot('run-corrupt')).rejects.toThrow(
        "Invalid node execution record for 'publish'"
      );
    });

    test('names the step and run when a deferred usage record is corrupt', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'review', event_type: 'node_deferred_usage', data: '{not json' },
        ])
      );
      await expect(getDagResumeSnapshot('run-corrupt-deferred')).rejects.toThrow(
        "Invalid deferred usage record for 'review' in run run-corrupt-deferred"
      );
    });

    test('retains unfinished typed invocations by path and loop lineage', async () => {
      const typed = (invocationId: string, iteration: number) => ({
        node: { id: 'worker', kind: 'exec', runtime: 'sh' },
        invocation: {
          id: invocationId,
          startedAt: '2026-09-22T10:00:00Z',
          loopPath: [{ groupId: 'group', iteration }],
        },
        attempt: { id: `${invocationId}-attempt`, startedAt: '2026-09-22T10:00:00Z' },
        binding: {},
        timing: { startedAt: '2026-09-22T10:00:00Z' },
        spend: {
          tokens: { source: 'unavailable', reason: 'not_applicable' },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting: 'node',
      });
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'group.worker', event_type: 'node_started', data: typed('first', 0) },
          {
            step_name: 'group.worker',
            event_type: 'node_completed',
            data: { ...typed('first', 0), node_output: 'done' },
          },
          { step_name: 'group.worker', event_type: 'node_started', data: typed('second', 1) },
          {
            step_name: 'group.worker',
            event_type: 'node_suspended',
            data: { ...typed('second', 1), suspend_point: 'wait' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-invocations');

      expect(result.unfinishedInvocations?.size).toBe(1);
      expect([...result.unfinishedInvocations!.values()][0]).toMatchObject({
        runId: 'run-invocations',
        path: 'group.worker',
        invocation: { id: 'second', loopPath: [{ groupId: 'group', iteration: 1 }] },
        lifecycle: { status: 'suspended', point: 'wait' },
      });
    });

    test('a reusable output keeps its completion facts across prior-success replays', async () => {
      const checkoutStart = {
        kind: 'git',
        sampledAt: '2026-09-22T10:00:00Z',
        commit: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        worktree: { status: 'clean' },
      };
      const completed = {
        node: { id: 'implement', kind: 'loop' },
        invocation: {
          id: 'impl-1',
          startedAt: '2026-09-22T10:00:00Z',
          loopPath: [],
          checkoutStart,
        },
        attempt: { id: 'impl-1-attempt', startedAt: '2026-09-22T10:00:00Z', checkoutStart },
        binding: {},
        timing: { startedAt: '2026-09-22T10:00:00Z' },
        spend: {
          tokens: { source: 'unavailable', reason: 'not_applicable' },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting: 'node',
        node_output: 'done',
      };
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'implement', event_type: 'node_completed', data: completed },
          // A first resume replayed it; the replay row carries no execution facts itself.
          {
            step_name: 'implement',
            event_type: 'node_skipped_prior_success',
            data: { node: { id: 'implement', kind: 'loop' }, node_output: 'done' },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-replayed');

      expect(result.completedNodeOutputs.get('implement')?.execution).toMatchObject({
        path: 'implement',
        invocation: { id: 'impl-1', checkoutStart },
      });
    });

    test('keeps the first valid fan-out instance snapshot authoritative', async () => {
      const first = [
        { ordinal: 0, identity: 'a-0', item: { id: 'a' }, inputs: { item: { id: 'a' } } },
        { ordinal: 1, identity: 'b-0', item: { id: 'b' }, inputs: { item: { id: 'b' } } },
      ];
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'fan', event_type: 'fan_out_instances', data: { instances: first } },
          {
            step_name: 'fan',
            event_type: 'fan_out_instances',
            data: {
              instances: [
                {
                  ordinal: 0,
                  identity: 'changed-0',
                  item: 'changed',
                  inputs: { item: 'changed' },
                },
              ],
            },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-fan');

      expect(result.fanOutSnapshots.get('fan')).toEqual(first);
    });

    test('ignores a fan-out snapshot that does not carry its resolved input map', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          {
            step_name: 'fan',
            event_type: 'fan_out_instances',
            data: { instances: [{ ordinal: 0, identity: 'incomplete', item: 'a' }] },
          },
        ])
      );

      const result = await getDagResumeSnapshot('run-incomplete-fan-plan');

      expect(result.fanOutSnapshots.has('fan')).toBe(false);
    });

    test('tracks a durable start until the same step reaches a terminal event', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { step_name: 'fan__a', event_type: 'node_started', data: {} },
          { step_name: 'fan__b', event_type: 'node_started', data: {} },
          { step_name: 'fan__b', event_type: 'node_completed', data: { node_output: 'done' } },
        ])
      );

      const result = await getDagResumeSnapshot('run-starts');

      expect(result.unresolvedNodeStarts).toEqual(new Set(['fan__a']));
    });

    test('throws on DB query error', async () => {
      mockQuery.mockRejectedValueOnce(new Error('connection refused'));

      await expect(getDagResumeSnapshot('run-error')).rejects.toThrow('connection refused');
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// TokenUsage axis seam guard (#2674) — the reader half
//
// `getDagResumeSnapshot` rebuilds a persisted `data.tokens` field by field, so
// an axis it does not know about is dropped from every resumed run's total.
// Its writer is in @archon/workflows, and that half is guarded there under the
// same block name. The two cannot share a test: the writer is only reachable by
// driving `executeDagWorkflow` through that file's own mock harness, which is
// not importable. So this side cannot be a round trip.
//
// It is pinned to `mergeTokenUsage` instead, which is the decoder's actual
// downstream contract: `getDagResumeSnapshot` folds what it decodes through
// that same function (`workflow-events.ts:335`). Any axis the fold keeps, the
// decoder must keep; any axis the fold drops is absent from both sides. That is
// strictly stronger than a hand-written key map here would be, because a map
// could be dispositioned `null` — truthfully, since the decoder really does
// drop the axis — while the writer next door carries it, and both packages
// would stay green. Pinning to the fold makes that disagreement a failure.
//
// The `Required<TokenUsage>` specimen below is the type anchor: adding an axis
// fails core's normal type-check before this runtime proof can run.
// ───────────────────────────────────────────────────────────────────────────
const AXIS_SPECIMEN: Required<TokenUsage> = {
  calls: [{ input: 5000, output: 1200, cacheRead: 4000, cacheWrite: 250 }],
  callsPartial: true,
  input: 5000,
  output: 1200,
  cacheRead: 4000,
  cacheWrite: 250,
  cachePartial: true,
  total: 6400,
  cost: 0.25,
};

describe('TokenUsage axis seam guard', () => {
  test('getDagResumeSnapshot carries every axis the fold keeps', async () => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValueOnce(
      createQueryResult([
        {
          step_name: 'node-a',
          event_type: 'node_completed',
          data: { tokens: AXIS_SPECIMEN },
        },
      ])
    );

    const { tokens } = await getDagResumeSnapshot('run-axis-seam');

    // A single contributing row keeps the fold an identity, so a lossless
    // decoder must return exactly what the fold makes of the specimen.
    expect(tokens).toEqual(mergeTokenUsage([AXIS_SPECIMEN]));
    // ...and that must be a real object, not two matching `undefined`s.
    expect(tokens).toBeDefined();
  });
});
