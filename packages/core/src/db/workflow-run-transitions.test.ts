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
    // The pre-transaction artifact read finds no run, so no artifacts are walked.
    query: () => Promise.resolve(createQueryResult([])),
    withTransaction: <T>(fn: (query: typeof mockQuery) => Promise<T>): Promise<T> => fn(mockQuery),
  }),
  getDialect: () => postgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import { createWorkflowRun, cancelResumableRunsForConversation } from './workflow-run-transitions';

// Terminal transitions, cancellation and run creation are covered against a real database in
// workflows.resume-cas.integration.test.ts. What stays here needs a fake: a failure before any
// query, and a race the single-connection SQLite adapter cannot interleave.
describe('workflow run transitions', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(() => Promise.resolve(createQueryResult([])));
  });

  describe('metadata serialization', () => {
    test.each(['github_context', 'ai_configuration', 'parent_node_id'])(
      'throws when critical %s metadata fails to serialize',
      async key => {
        const circularObj: Record<string, unknown> = { [key]: 'required' };
        circularObj.self = circularObj;

        await expect(
          createWorkflowRun({
            workflow_name: 'test',
            origin: { conversationId: 'conv' },
            user_message: 'test',
            parent_run_id: key === 'parent_node_id' ? 'parent-run' : undefined,
            metadata: circularObj,
          })
        ).rejects.toThrow('Failed to serialize workflow metadata');
        expect(mockQuery).not.toHaveBeenCalled();
      }
    );

    test.each(
      [undefined, null, 7, 'text', [1]].map(value => ({
        value,
        label: JSON.stringify(value) ?? 'undefined',
      }))
    )('refuses a root serializer returning $label before writing the run', async ({ value }) => {
      await expect(
        createWorkflowRun({
          workflow_name: 'test',
          origin: { conversationId: 'conv' },
          user_message: 'test',
          metadata: { toJSON: () => value },
        })
      ).rejects.toThrow('Workflow metadata must serialize to an object');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    test('falls back to empty object for non-critical metadata serialization failure', async () => {
      const circularObj: Record<string, unknown> = { someKey: 'value' };
      circularObj.self = circularObj;
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockQuery.mockResolvedValueOnce(createQueryResult([{ ...mockWorkflowRun, metadata: {} }]));

      await createWorkflowRun({
        workflow_name: 'test',
        origin: { conversationId: 'conv' },
        user_message: 'test',
        metadata: circularObj,
      });

      const [, params] = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(params[4]).toBe('{}');
    });
  });

  test('a conversation reset rolls back instead of reporting a stale snapshot count', async () => {
    mockQuery
      .mockResolvedValueOnce(createQueryResult([])) // the items whose turns it takes
      .mockResolvedValueOnce(createQueryResult([{ ...mockWorkflowRun, status: 'paused' as const }]))
      .mockResolvedValueOnce(createQueryResult([], 0));

    await expect(cancelResumableRunsForConversation('conv-1')).rejects.toThrow(
      'Resumable run snapshot changed during reset'
    );
  });
});
