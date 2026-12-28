// @archon-test-isolated
import { describe, expect, mock, test } from 'bun:test';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type * as WorkflowDb from '../../db/workflows';
import type { WorkflowRequest } from '../../types';
import type { DispatchScope } from './scope';

const listResumableRunsByParentConversation = mock<
  typeof WorkflowDb.listResumableRunsByParentConversation
>(() => Promise.resolve([]));
// Only the candidate read is replaced; the rest stays real and nothing here reaches it.
const realWorkflowDb = await import('../../db/workflows');
mock.module('../../db/workflows', () => ({
  ...realWorkflowDb,
  listResumableRunsByParentConversation,
}));

const { detectContinuation } = await import('./request');

function failedRun(id: string, stopReason: string): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id,
    workflow_name: 'build',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status: 'failed',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: { stop_reason: { reason: stopReason } },
    active_phase_started_at: null,
    started_at: new Date('2026-12-01T00:00:00.000Z'),
    completed_at: new Date('2026-12-01T01:00:00.000Z'),
    last_activity_at: null,
    working_path: `/w/${id}`,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    item_id: null,
    files_retired_at: null,
  };
}

// Only the fields the candidate read touches; nothing here sends a message.
const scope = {
  conversation: { id: 'conv-1' },
  codebase: { id: 'cb-1' },
} as unknown as DispatchScope;
const workflow = { name: 'build' } as unknown as ResolvedWorkflow;
const request = {} as WorkflowRequest;

describe('detectContinuation', () => {
  test('a run whose record refuses a resume is no candidate, so chat offers no resume of it', async () => {
    const gone = failedRun('run-gone', 'source_unavailable');
    const other = failedRun('run-other', 'unhandled_error');

    listResumableRunsByParentConversation.mockResolvedValueOnce([gone]);
    expect(await detectContinuation(scope, request, workflow)).toEqual({
      resumableRun: null,
      willContinueExistingRun: false,
    });

    // Beside it, another failed run is the one candidate, not one of two.
    listResumableRunsByParentConversation.mockResolvedValueOnce([gone, other]);
    expect((await detectContinuation(scope, request, workflow))?.resumableRun).toBe(other);
  });
});
