import { describe, expect, it } from 'bun:test';
import { EXECUTION_CLAIM_METADATA_KEY } from '../store/run-writes';
import { InMemoryStore } from './test-store';

// The fake fails a run through the real stores' decision, so it refuses what they refuse.
describe('InMemoryStore.failWorkflowRun', () => {
  it('refuses a run held under another execution claim', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({
      workflow_name: 'wf',
      user_message: 'go',
      metadata: { [EXECUTION_CLAIM_METADATA_KEY]: 'claim-a' },
    });
    await store.claimPendingWorkflowRun(run.id);

    const result = await store.failWorkflowRun(run.id, 'e', { expectedExecutionClaim: 'claim-b' });

    expect(result).toEqual({ failed: false });
    const after = await store.getWorkflowRun(run.id);
    expect(after?.status).toBe('running');
    expect(after?.metadata.error).toBeUndefined();
  });

  it('leaves a completed run completed', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({ workflow_name: 'wf', user_message: 'go' });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });

    const result = await store.failWorkflowRun(run.id, 'e');

    expect(result).toEqual({ failed: false });
    expect((await store.getWorkflowRun(run.id))?.status).toBe('completed');
  });
});
