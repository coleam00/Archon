// @archon-test-isolated
import { mock, describe, test, expect } from 'bun:test';
import { createMockQuery, createQueryResult } from '../test/mocks/database';
import { postgresDialect } from './adapters/postgres';
import { mockWorkflowRun } from '../test/mocks/workflow-run';

const mockQuery = createMockQuery();

mock.module('./connection', () => ({
  pool: { query: mockQuery },
  getDialect: () => postgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import { RESUMABLE_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { listResumableRunsByParentConversation } from './workflow-run-resume';

// resumeWorkflowRun's CAS, audit event, cursors and loser behaviour are proved on SQLite and
// PostgreSQL by the store conformance suite (resume-transition, runs-and-claims).
describe('listResumableRunsByParentConversation', () => {
  // Chat refuses to pick one of several open runs (#5787), so the list must not be capped.
  test('lists every failed or paused run of the workflow in the conversation and codebase', async () => {
    const olderRun = { ...mockWorkflowRun, id: 'older-run' };
    mockQuery.mockResolvedValueOnce(createQueryResult([mockWorkflowRun, olderRun]));

    const result = await listResumableRunsByParentConversation('piv', 'conv-1', 'codebase-789');

    expect(result).toEqual([mockWorkflowRun, olderRun]);
    const [query, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    // The resumable set is bound from the schema, so a status added to it needs no SQL edit.
    expect(query).toMatch(/status IN \(\$4(, \$\d+)*\)/);
    expect(query).not.toContain('LIMIT');
    // The paused-first sort value is bound after the set, apart from its order.
    expect(params).toEqual([
      'piv',
      'conv-1',
      'codebase-789',
      ...RESUMABLE_WORKFLOW_STATUSES,
      'paused',
    ]);
    expect(query).not.toContain("'paused'");
  });
});
