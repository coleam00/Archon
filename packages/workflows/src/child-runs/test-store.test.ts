import { describe, expect, it } from 'bun:test';
import { WorkflowNotResumableError } from '../store';
import { EXECUTION_CLAIM_METADATA_KEY, executionClaim } from '../store/run-writes';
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

describe('InMemoryStore.completeWorkflowRun', () => {
  it('rejects a missing run and a run that is not running', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({ workflow_name: 'wf', user_message: 'go' });
    await store.failWorkflowRun(run.id, 'e');

    await expect(store.completeWorkflowRun('missing', { duration_ms: 1 })).rejects.toThrow(
      'not in running state'
    );
    await expect(store.completeWorkflowRun(run.id, { duration_ms: 1 })).rejects.toThrow(
      'not in running state'
    );
    expect((await store.getWorkflowRun(run.id))?.status).toBe('failed');
  });
});

describe('InMemoryStore.resumeWorkflowRun', () => {
  it('gives each resume its own claim and refuses a failure under an earlier one', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({ workflow_name: 'wf', user_message: 'go' });
    await store.failWorkflowRun(run.id, 'first');
    const resumed = await store.resumeWorkflowRun(run.id);
    const firstClaim = executionClaim(resumed.metadata);
    expect(resumed.metadata.error).toBeUndefined();
    await store.failWorkflowRun(run.id, 'second', { expectedExecutionClaim: firstClaim });
    const secondClaim = executionClaim((await store.resumeWorkflowRun(run.id)).metadata);

    expect(firstClaim).toBeString();
    expect(secondClaim).toBeString();
    expect(secondClaim).not.toBe(firstClaim);
    expect(
      await store.failWorkflowRun(run.id, 'stale', { expectedExecutionClaim: firstClaim })
    ).toEqual({ failed: false });
    expect((await store.getWorkflowRun(run.id))?.status).toBe('running');
  });

  it('refuses a completed run', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({ workflow_name: 'wf', user_message: 'go' });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });

    await expect(store.resumeWorkflowRun(run.id)).rejects.toBeInstanceOf(WorkflowNotResumableError);
    expect((await store.getWorkflowRun(run.id))?.status).toBe('completed');
  });
});

describe('InMemoryStore.recoverCancelledFanOutRun', () => {
  it('gives the recovered run a new claim', async () => {
    const store = new InMemoryStore();
    const run = await store.createWorkflowRun({
      workflow_name: 'wf',
      user_message: 'go',
      metadata: { [EXECUTION_CLAIM_METADATA_KEY]: 'claim-a' },
    });
    await store.cancelFanOutRun(run.id, 'fan_out_orphan');

    const claim = executionClaim((await store.recoverCancelledFanOutRun(run.id)).metadata);

    expect(claim).toBeString();
    expect(claim).not.toBe('claim-a');
  });
});
