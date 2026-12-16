import { unusedOperatorDeps } from '../../test/operator-deps';
import { beforeEach, expect, test } from 'bun:test';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockCloseRunLiveOwner,
  mockLaunchRun,
  mockExecuteWorkflow,
  mockFailPreparedRun,
  mockListResumableRunsByParentConversation,
  mockDiscoverWorkflowsWithConfig,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockStartRunLiveOwner,
  mockValidateAndResolveIsolation,
  operator,
  resetDispatchMocks,
} from '../../test/orchestrator-agent-harness';
import { resumeOperatorDeps } from '../../test/resume-operator-deps';
import type { OperatorDeps } from '../../operations/operator-operations';
import { handleMessage } from '../orchestrator-agent';
import { handleWorkflowRunCommand } from '../workflow-dispatch';

export function setupRoutingTests() {
  function makeWorkflowResult(
    options: {
      force?: boolean;
      args?: string;
      /** Declared `inputs:` on the resolved workflow (#2554). */
      inputs?: Record<string, { required?: boolean; default?: string }>;
      worktreeEnabled?: boolean;
      /** The model of the workflow's one agent node. */
      model?: string;
    } = {}
  ) {
    return {
      success: true,
      message: 'ok',
      workflow: {
        kind: 'start' as const,
        definition: makeTestResolvedWorkflow({
          name: 'test-workflow',
          ...(options.inputs ? { inputs: options.inputs } : {}),
          ...(options.worktreeEnabled === undefined
            ? {}
            : { worktree: { enabled: options.worktreeEnabled } }),
          ...(options.model ? { nodes: [{ id: 'ask', prompt: 'hi', model: options.model }] } : {}),
        }),
        args: options.args ?? 'test message',
        force: options.force,
      },
    };
  }

  beforeEach(() => {
    resetDispatchMocks();
    for (const id of [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ])
      makeResumableRun({ id, status: 'completed' });
  });

  /**
   * A `test-workflow` start carrying `inputs`, as the chat agent's `invoke_workflow` launch
   * supplies them (a typed command carries none), from the conversation a thread start reads.
   */
  async function dispatchWithInputs(
    platform: ReturnType<typeof makePlatform>,
    inputs: Record<string, string>,
    result: ReturnType<typeof makeWorkflowResult> = makeWorkflowResult(),
    operatorDeps: OperatorDeps = unusedOperatorDeps
  ): Promise<void> {
    await handleWorkflowRunCommand(
      platform,
      'conv-1',
      makeDispatchConversation(),
      result.workflow,
      operator,
      undefined,
      { inputs, operatorDeps }
    );
  }

  /**
   * Drive a resume the table refuses (the run raced to running by default), with an optional
   * supplied-input map. The host's `continueRun` throws the refusal, as the engine's claim does.
   */
  async function dispatchRefusedResume(
    platform: ReturnType<typeof makePlatform>,
    workflowInputs?: Record<string, string>,
    refusal?: Error
  ): Promise<ReturnType<typeof resumeOperatorDeps>> {
    // `mock.module` MERGES, so `WorkflowNotResumableError` is the real class here.
    const { WorkflowNotResumableError } = await import('../../db/workflows');
    const result = makeWorkflowResult({ inputs: { diff: { required: true } } });
    const run = makeResumableRun({
      id: 'raced-run-1',
      working_path: '/repos/test-repo/worktrees/paused',
      status: 'paused',
    });
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(Promise.resolve([run]));
    // The run's own definition requires `diff`, so the gate defers that error for the refusal.
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [{ workflow: result.workflow.definition, source: 'project' }],
      errors: [],
    });
    const resume = resumeOperatorDeps(run);
    resume.continueRun.mockRejectedValueOnce(
      refusal ?? new WorkflowNotResumableError('raced-run-1', 'running')
    );
    if (workflowInputs) {
      await dispatchWithInputs(platform, workflowInputs, result, resume.deps);
      return resume;
    }
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(result));
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: resume.deps,
      actor: operator,
    });
    return resume;
  }
  return {
    makeWorkflowResult,
    dispatchRefusedResume,
    dispatchWithInputs,
  };
}

export function registerFreshStartTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('a terminal status write failure during worktree preparation is not retried', async () => {
    const { IsolationBlockedError } = await import('@archon/isolation');
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockValidateAndResolveIsolation.mockRejectedValueOnce(
      new IsolationBlockedError('setup failed', 'creation_failed')
    );
    mockFailPreparedRun.mockRejectedValueOnce(new Error('database write unavailable'));
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockFailPreparedRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
  });

  test("a chat start runs in the thread's conversation, under its own live owner", async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(
      Promise.resolve(makeCodebase({ default_branch: 'develop' }))
    );
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockLaunchRun).toHaveBeenCalledTimes(1);
    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('prepared-run-id');
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    const opts = callArgs[callArgs.length - 1] as {
      baseBranch?: string;
    };
    expect(callArgs[6]).toMatchObject({
      conversationId: 'conv-1-db',
      parentConversationId: 'conv-1-db',
    });
    // The codebase's stored default branch rides along as the $BASE_BRANCH fallback.
    expect(opts.baseBranch).toBe('develop');
  });
}
