import type { WorkflowInputSpec } from '@archon/workflows/schemas/workflow';
import { unusedOperatorDeps } from '../../test/operator-deps';
import { beforeEach } from 'bun:test';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockListResumableRunsByParentConversation,
  mockDiscoverWorkflowsWithConfig,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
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
      inputs?: Record<string, WorkflowInputSpec>;
    } = {}
  ) {
    return {
      workflow: {
        kind: 'start' as const,
        definition: makeTestResolvedWorkflow({
          name: 'test-workflow',
          ...(options.inputs ? { inputs: options.inputs } : {}),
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
   * supplies them (a typed command carries none), in the dispatch conversation.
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
