// @archon-test-isolated
import { mock, describe, test, expect, beforeEach, spyOn } from 'bun:test';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';
import { WorkflowStatusReadError } from './workflow-run-status';
import { mockWorkflowRun } from '../test/mocks/workflow-run';

const mockQuery = createMockQuery();

// Mock the connection module before importing the module under test.
mock.module('./connection', () => ({
  pool: {
    query: mockQuery,
  },
  getDialect: () => mockPostgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import {
  listDashboardRuns,
  listWorkflowRuns,
  findOpenWorkRuns,
  findAdoptingRuns,
} from './workflow-run-lists';
import { getLog } from './workflow-run-shared';

describe('workflow run lists', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(() => Promise.resolve(createQueryResult([])));
  });

  test.each([
    ['dashboard', () => listDashboardRuns()],
    ['list', () => listWorkflowRuns()],
    ['adopters', () => findAdoptingRuns('source')],
  ] as const)('%s rejects the whole list on an unsupported row', async (_name, read) => {
    mockQuery.mockResolvedValueOnce(
      createQueryResult([mockWorkflowRun, { ...mockWorkflowRun, id: 'bad', status: 'unexpected' }])
    );
    const result = read();
    await expect(result).rejects.toBeInstanceOf(WorkflowStatusReadError);
    await expect(result).rejects.toMatchObject({
      workflowRunId: 'bad',
      storedStatus: 'unexpected',
    });
  });

  test.each([
    () => listDashboardRuns(),
    () => listWorkflowRuns(),
    () => findAdoptingRuns('source'),
  ])('preserves query failure diagnostics', async read => {
    mockQuery.mockRejectedValueOnce(new Error('offline'));
    await expect(read()).rejects.toThrow('offline');
  });

  describe('listDashboardRuns', () => {
    test('derives active nodes from canonical retries and skip terminals', async () => {
      mockQuery
        .mockResolvedValueOnce(
          createQueryResult([
            {
              ...mockWorkflowRun,
              codebase_name: 'Archon',
              platform_type: 'web',
              worker_platform_id: 'worker-1',
              parent_platform_id: null,
              agents_completed: 0,
              agents_failed: 0,
              agents_total: null,
            },
          ])
        )
        .mockResolvedValueOnce(createQueryResult([{ status: 'running', cnt: '1' }]))
        .mockResolvedValueOnce(
          createQueryResult([
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'implement',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'implement',
              event_type: 'node_failed',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'implement',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'conditional',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'conditional',
              event_type: 'node_skipped',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'cached',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'cached',
              event_type: 'node_skipped_prior_success',
            },
          ])
        );

      const result = await listDashboardRuns({ status: 'running' });

      expect(result.runs[0]).toMatchObject({
        active_nodes: ['implement'],
        current_step_name: 'implement',
        current_step_status: 'running',
        total_steps: null,
      });
      const listSql = String(mockQuery.mock.calls[0]?.[0]);
      expect(listSql).not.toContain('step_started');
      expect(listSql).not.toContain('step_completed');
      expect(listSql).not.toContain('step_failed');
    });

    test('reads PostgreSQL text counts as numbers', async () => {
      mockQuery
        .mockResolvedValueOnce(
          createQueryResult([
            {
              ...mockWorkflowRun,
              codebase_name: null,
              platform_type: null,
              worker_platform_id: null,
              parent_platform_id: null,
              agents_completed: '2',
              agents_failed: '1',
              agents_total: null,
            },
          ])
        )
        .mockResolvedValueOnce(createQueryResult([{ status: 'running', cnt: '1' }]))
        .mockResolvedValueOnce(createQueryResult([]));

      const result = await listDashboardRuns();

      expect(result.runs[0]).toMatchObject({
        agents_completed: 2,
        agents_failed: 1,
        agents_total: null,
      });
    });

    test('does not collapse parallel active nodes into the singular compatibility fields', async () => {
      mockQuery
        .mockResolvedValueOnce(
          createQueryResult([
            {
              ...mockWorkflowRun,
              codebase_name: 'Archon',
              platform_type: 'web',
              worker_platform_id: 'worker-1',
              parent_platform_id: null,
              agents_completed: 0,
              agents_failed: 0,
              agents_total: null,
            },
          ])
        )
        .mockResolvedValueOnce(createQueryResult([{ status: 'running', cnt: '1' }]))
        .mockResolvedValueOnce(
          createQueryResult([
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'parallel-a',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'parallel-b',
              event_type: 'node_started',
            },
          ])
        );

      const result = await listDashboardRuns();

      expect(result.runs[0]).toMatchObject({
        active_nodes: ['parallel-a', 'parallel-b'],
        current_step_name: null,
        current_step_status: null,
        total_steps: null,
      });
    });

    test('returns empty active state when all observed nodes are terminal', async () => {
      mockQuery
        .mockResolvedValueOnce(
          createQueryResult([
            {
              ...mockWorkflowRun,
              codebase_name: 'Archon',
              platform_type: 'web',
              worker_platform_id: 'worker-1',
              parent_platform_id: null,
              agents_completed: 0,
              agents_failed: 0,
              agents_total: null,
            },
          ])
        )
        .mockResolvedValueOnce(createQueryResult([{ status: 'running', cnt: '1' }]))
        .mockResolvedValueOnce(
          createQueryResult([
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'plan',
              event_type: 'node_started',
            },
            {
              workflow_run_id: mockWorkflowRun.id,
              step_name: 'plan',
              event_type: 'node_completed',
            },
          ])
        );

      const result = await listDashboardRuns();

      expect(result.runs[0]).toMatchObject({
        active_nodes: [],
        current_step_name: null,
        current_step_status: null,
        total_steps: null,
      });
    });

    test('binds the parent set once in both listing and counts, retaining other filters', async () => {
      const parentRunIds = ['00000000-0000-4000-8000-000000000001'];
      await listDashboardRuns({ parentRunIds, status: 'running', limit: 0 });
      const [listSql, listParams] = mockQuery.mock.calls[0]!;
      const [countSql, countParams] = mockQuery.mock.calls[1]!;
      expect(listSql).toContain(
        'r.parent_run_id IN (SELECT value::uuid FROM json_array_elements_text($2::json) AS parents(value))'
      );
      expect(countSql).toContain(
        'r.parent_run_id IN (SELECT value::uuid FROM json_array_elements_text($1::json) AS parents(value))'
      );
      expect(listSql).toContain('r.status IN ($1)');
      expect(countSql).not.toContain('r.status IN');
      expect(listParams).toEqual(['running', JSON.stringify(parentRunIds), 0, 0]);
      expect(countParams).toEqual([JSON.stringify(parentRunIds)]);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    test('excludes selected leaf statuses in both rows and counts', async () => {
      await listDashboardRuns({ excludeLeafStatuses: ['completed', 'cancelled'], limit: 0 });
      for (const [sql, params] of mockQuery.mock.calls) {
        expect(sql).toContain('r.status NOT IN ($1, $2)');
        expect(sql).toContain(
          'EXISTS (SELECT 1 FROM remote_agent_workflow_runs child WHERE child.parent_run_id = r.id)'
        );
        expect(params).toEqual(expect.arrayContaining(['completed', 'cancelled']));
      }
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    test('filters by multiple statuses and totals their counts', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([])).mockResolvedValueOnce(
        createQueryResult([
          { status: 'running', cnt: '2' },
          { status: 'paused', cnt: '3' },
          { status: 'completed', cnt: '4' },
        ])
      );

      const result = await listDashboardRuns({ status: ['running', 'paused'] });

      expect(result.total).toBe(5);
      expect(String(mockQuery.mock.calls[0]?.[0])).toContain('r.status IN ($1, $2)');
      expect(mockQuery.mock.calls[0]?.[1]).toEqual(['running', 'paused', 50, 0]);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    // The counts name no run, so an unsupported status pays one lookup to name one. A row
    // deleted between the count and the lookup must still reject with the status error.
    test('rejects an unsupported count status even when its run has vanished', async () => {
      mockQuery
        .mockResolvedValueOnce(createQueryResult([]))
        .mockResolvedValueOnce(createQueryResult([{ status: 'unexpected', cnt: '1' }]))
        .mockResolvedValueOnce(createQueryResult([]));

      const result = listDashboardRuns({ codebaseId: 'codebase-1' });

      await expect(result).rejects.toBeInstanceOf(WorkflowStatusReadError);
      await expect(result).rejects.toMatchObject({
        workflowRunId: null,
        storedStatus: 'unexpected',
      });
      expect(mockQuery.mock.calls[2]?.[1]).toEqual(['codebase-1', 'unexpected']);
    });
  });

  describe('listWorkflowRuns', () => {
    test('filters by single status string', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await listWorkflowRuns({ status: 'running' });

      const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(query).toContain('status IN ($1)');
      expect(params[0]).toBe('running');
    });

    test('filters by status array with IN clause', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await listWorkflowRuns({ status: ['running', 'failed'] as const });

      const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(query).toContain('status IN ($1, $2)');
      expect(params[0]).toBe('running');
      expect(params[1]).toBe('failed');
    });

    test('filters by the run-owned codebase', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await listWorkflowRuns({
        status: ['running', 'paused'],
        codebaseId: 'cb-project-a',
      });

      const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(query).toContain('status IN ($1, $2)');
      expect(query).toContain('remote_agent_workflow_runs.codebase_id = $3');
      expect(query).not.toContain('remote_agent_conversations');
      expect(params).toEqual(['running', 'paused', 'cb-project-a', 50]);
    });

    test('returns results from query', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([mockWorkflowRun]));

      const result = await listWorkflowRuns();

      expect(result).toEqual([mockWorkflowRun]);
    });
  });

  describe('open-work inbox', () => {
    test.each([new Date(NaN), 'not-a-date'])(
      'excludes an unreadable required start time without hiding healthy runs',
      async started_at => {
        const healthy = { ...mockWorkflowRun, id: 'healthy', status: 'failed' as const };
        mockQuery.mockResolvedValueOnce(
          createQueryResult([{ ...healthy, id: 'bad-time', started_at }, healthy])
        );
        const log = spyOn(getLog(), 'error').mockImplementation(() => {});
        try {
          expect(await findOpenWorkRuns({ limit: null })).toEqual([healthy]);
          expect(log.mock.calls).toEqual([
            [{ workflowRunId: 'bad-time' }, 'open_work_run_normalization_failed'],
          ]);
        } finally {
          log.mockRestore();
        }
      }
    );

    test.each([
      '{"private-origin-sentinel":',
      JSON.stringify({ conversationId: 7, private: 'private-origin-sentinel' }),
    ])('excludes an unreadable candidate while preserving healthy runs', async origin => {
      const healthyRoot = { ...mockWorkflowRun, id: 'healthy-root', status: 'failed' as const };
      const healthyChild = {
        ...healthyRoot,
        id: 'healthy-child',
        parent_run_id: healthyRoot.id,
      };
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          healthyRoot,
          { ...healthyRoot, id: 'unreadable-run', origin },
          healthyChild,
        ])
      );
      const log = spyOn(getLog(), 'error').mockImplementation(() => {});
      try {
        expect(await findOpenWorkRuns({ limit: null })).toEqual([healthyRoot, healthyChild]);
        expect(log.mock.calls).toEqual([
          [{ workflowRunId: 'unreadable-run' }, 'open_work_run_normalization_failed'],
        ]);
      } finally {
        log.mockRestore();
      }
    });

    test('findOpenWorkRuns still rejects a query failure', async () => {
      mockQuery.mockRejectedValueOnce(new Error('offline'));
      await expect(findOpenWorkRuns({ limit: null })).rejects.toThrow('offline');
    });

    test('findOpenWorkRuns filters to failed runs with no adopter', async () => {
      let capturedSql = '';
      mockQuery.mockImplementationOnce((...args: unknown[]) => {
        const sql = args[0];
        if (typeof sql !== 'string') throw new Error('Expected a SQL string');
        capturedSql = sql;
        return Promise.resolve(createQueryResult([]));
      });

      await findOpenWorkRuns({ codebaseId: 'cb-1', limit: 10 });
      expect(capturedSql).toContain("r.status = 'failed'");
      expect(capturedSql).toContain('NOT EXISTS');
      expect(capturedSql).toContain('a.adopted_from_run_id = r.id');
      expect(capturedSql).toContain('codebase_id = $1');
      expect(capturedSql).not.toContain("status IN ('paused')");
    });

    test('findAdoptingRuns reads the same column in reverse', async () => {
      let capturedSql = '';
      mockQuery.mockImplementationOnce((...args: unknown[]) => {
        const sql = args[0];
        if (typeof sql !== 'string') throw new Error('Expected a SQL string');
        capturedSql = sql;
        return Promise.resolve(createQueryResult([]));
      });

      await findAdoptingRuns('run-1');
      expect(capturedSql).toContain('adopted_from_run_id = $1');
    });
  });
});
