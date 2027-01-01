// @archon-test-isolated
import { expect, mock, spyOn, test } from 'bun:test';
import { createMockDeps, createMockPlatform, makeWorkflowRun } from './dag/test-utils';
import * as executor from './executor';
import * as source from './run-source';
import * as resume from './run-resume';
import { WorkflowExecutionHandoffError } from './engine-port';
import { resolveWorkflow } from './graph-plan';
import { continueBlockedRun } from './parent-resume';
import { runAttention } from './schemas/run-attention';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';

test('auto-resume propagates a published-pause error without failing the successor', async () => {
  const deps = createMockDeps();
  const run = makeWorkflowRun('parent', { working_path: '/project' });
  const workflow = resolveWorkflow({
    name: run.workflow_name,
    description: 'Parent',
    nodes: [{ id: 'review', kind: 'wait', wait: { attention: 'Review', form: 'approval' } }],
  });
  const cause = new WorkflowExecutionHandoffError(
    run.id,
    new Error('post-publication read failed')
  );
  const resolve = spyOn(source, 'resolveContinuationWorkflow').mockResolvedValue({
    workflow,
    source: 'project',
    roots: liveSourceRoots('/project', DEFAULT_WORKFLOW_SOURCE_CONFIG),
    workflows: [],
    errors: [],
  });
  const hydrate = spyOn(resume, 'hydrateResumableRun').mockResolvedValue({
    preCreatedRun: run,
    priorCompletedNodes: new Map(),
    resumeCause: 'continue_after_wait',
    claimedByHand: false,
    priorFailedNodes: new Map(),
    priorUsage: {},
    priorNodeSessions: [],
  });
  const execute = spyOn(executor, 'executeWorkflow').mockRejectedValue(cause);
  try {
    await expect(
      continueBlockedRun(
        deps,
        createMockPlatform(),
        'conversation',
        run,
        mock(async () => {}),
        {}
      )
    ).rejects.toBe(cause);
    expect(deps.store.failWorkflowRun).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
    hydrate.mockRestore();
    resolve.mockRestore();
  }
});

test('auto-resume notifies the operator when parent hydration fails', async () => {
  const deps = createMockDeps();
  const run = makeWorkflowRun('parent', { status: 'paused', working_path: '/project' });
  const workflow = resolveWorkflow({
    name: run.workflow_name,
    description: 'Parent',
    nodes: [{ id: 'work', kind: 'agent', source: { kind: 'command', name: 'work' } }],
  });
  const resolve = spyOn(source, 'resolveContinuationWorkflow').mockResolvedValue({
    workflow,
    source: 'project',
    roots: liveSourceRoots('/project', DEFAULT_WORKFLOW_SOURCE_CONFIG),
    workflows: [],
    errors: [],
  });
  const hydrate = spyOn(resume, 'hydrateResumableRun').mockRejectedValue(
    new Error('database unavailable')
  );
  const execute = spyOn(executor, 'executeWorkflow');
  const notifyStuck = mock(async (_reason: string) => {});
  try {
    const result = await continueBlockedRun(
      deps,
      createMockPlatform(),
      'conversation',
      run,
      notifyStuck,
      { childRunId: 'child', childStatus: 'completed' }
    );
    expect(result).toBeUndefined();
    // A continuation by itself, so the claim can refuse a parent holding an unknown outcome.
    expect(hydrate).toHaveBeenCalledWith(
      deps,
      run,
      { kind: 'child', childRunId: 'child' },
      { mutatesCheckout: true }
    );
    expect(notifyStuck).toHaveBeenCalledTimes(1);
    expect(notifyStuck).toHaveBeenCalledWith('preparing the parent for resume failed');
    expect(execute).not.toHaveBeenCalled();
    expect(deps.store.failWorkflowRun).not.toHaveBeenCalled();
    expect(run.status).toBe('paused');
  } finally {
    execute.mockRestore();
    hydrate.mockRestore();
    resolve.mockRestore();
  }
});

test('a parent whose user lacks a required connection stays paused, with the reason in attention', async () => {
  const deps = createMockDeps();
  deps.isPerUserGitHubEnabled = () => true;
  deps.getUserGithubToken = async () => undefined;
  const run = makeWorkflowRun('parent', {
    status: 'paused',
    working_path: '/project',
    user_id: 'user-a',
    metadata: { execution_claim: 'claim-1' },
  });
  const workflow = resolveWorkflow({
    name: run.workflow_name,
    description: 'Parent',
    requires: ['github'],
    nodes: [{ id: 'work', kind: 'agent', source: { kind: 'command', name: 'work' } }],
  });
  const resolve = spyOn(source, 'resolveContinuationWorkflow').mockResolvedValue({
    workflow,
    source: 'project',
    roots: liveSourceRoots('/project', DEFAULT_WORKFLOW_SOURCE_CONFIG),
    workflows: [],
    errors: [],
  });
  const hydrate = spyOn(resume, 'hydrateResumableRun');
  const update = spyOn(deps.store, 'updateWorkflowRun');
  const notifyStuck = mock(async (_reason: string) => {});
  try {
    expect(
      await continueBlockedRun(deps, createMockPlatform(), 'conversation', run, notifyStuck, {})
    ).toBeUndefined();
    expect(hydrate).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const [id, write] = update.mock.calls[0] ?? [];
    expect(id).toBe(run.id);
    expect(write?.status).toBeUndefined();
    const attention = runAttention({
      ...run,
      metadata: { ...run.metadata, ...write?.metadata },
    });
    expect(attention).toMatchObject({ kind: 'unreadable', reason: 'requirement_unmet' });
    const reason = attention?.kind === 'unreadable' ? attention.detail : '';
    expect(reason).toContain("the user it runs as ('user-a')");
    expect(notifyStuck.mock.calls).toEqual([[reason]]);
  } finally {
    update.mockRestore();
    hydrate.mockRestore();
    resolve.mockRestore();
  }
});
