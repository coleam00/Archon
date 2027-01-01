// @archon-test-isolated
import { expect, mock, test } from 'bun:test';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { WorkflowResourceBusyError } from '@archon/workflows/store';
import { HeadlessPlatform } from './headless-platform';

const run: WorkflowRun = {
  origin: { conversationId: 'conv' },
  id: 'run',
  workflow_name: 'deliver',
  conversation_id: 'conv',
  parent_conversation_id: null,
  codebase_id: null,
  status: 'paused',
  outcome: null,
  completed_outcome: null,
  user_message: 'deliver',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date(),
  completed_at: null,
  last_activity_at: null,
  working_path: import.meta.dir,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
};
const close = mock(async () => {});
const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
mock.module('../services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: async () => ({ close }),
  RunLiveOwnerAlreadyOwnedError: class extends Error {},
}));
mock.module('./resolve-run-workflow', () => ({
  resolveRunWorkflow: async () => ({ ok: true, workflow: { name: 'deliver', nodes: [] } }),
}));
const realResumeAi = { ...(await import('./resume-ai')) };
mock.module('./resume-ai', () => ({ ...realResumeAi, assertResumeAiReady: async () => {} }));
const { resumeWorkflowContinuation } = await import('./continuation-host');

test('a continuation refused for capacity waits for capacity instead of failing', async () => {
  const blocker = { kind: 'run' as const, id: 'holder' };
  const engine: IWorkflowEngine = {
    async submit() {
      throw new Error('not invoked');
    },
    async resume() {
      throw new WorkflowResourceBusyError(run.id, blocker, 'waiting');
    },
    async subscribe() {
      throw new Error('not invoked');
    },
    async watchAttention() {
      throw new Error('not invoked');
    },
  };
  const admission = await resumeWorkflowContinuation(
    {
      engine,
      deps: {
        store: { getWorkflowRun: async () => run, readCheckoutRefusal: async () => undefined },
      },
      records: {},
    } as unknown as import('./host-store').WorkflowHost,
    run.id,
    async () => ({ kind: 'ready', platform: new HeadlessPlatform(), conversationId: 'conv' })
  );
  expect(admission).toEqual({
    kind: 'refused',
    refusal: {
      kind: 'resource_busy',
      state: 'waiting',
      blocker,
      message: expect.stringContaining('keeps its place'),
    },
    error: expect.any(Error),
  });
  expect(close).toHaveBeenCalledTimes(1);
});
