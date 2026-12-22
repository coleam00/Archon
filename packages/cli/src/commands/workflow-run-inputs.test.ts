import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import { createTestWorkflowHost } from '../test-support/workflow-command-harness';

import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { tmpdir } from 'node:os';

import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { executeResumedRun } from './workflow-run-owned';
import { recordConversationLaunch, type ForegroundLaunch } from './workflow-run-launch';
import { getLog } from './workflow-shared';

describe('executeResumedRun — declared inputs (#2554)', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  /** Stub discovery with one workflow declaring a required + a defaulted input. */
  async function stubInputWorkflow(): Promise<void> {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'review-block',
            inputs: { diff: { required: true }, style: { default: 'strict' } },
          },
          'project'
        ),
      ],
      errors: [],
    });
  }

  it('does not re-gate a resume of a required-input workflow', async () => {
    // The gate is deliberately skipped on resume: the run row already carries inputs
    // validated at creation, and a resume supplies nothing. A refactor that hoists
    // `resolveTopLevelInputs` into the resume path would make every
    // CLI resume of a required-input workflow throw instead — this is what catches it.
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const { hydrateResumableRun } = await import('@archon/workflows/run-resume');
    const conversationDb = await import('@archon/core/db/conversations');
    const codebaseDb = await import('@archon/core/db/codebases');
    await stubInputWorkflow();

    (hydrateResumableRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      preCreatedRun: { id: 'run-prior', workflow_name: 'review-block' },
      priorCompletedNodes: new Map([['node-a', 'done']]),
    });
    (conversationDb.getOrCreateConversation as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'conv-resume',
    });
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-resume',
      default_cwd: '/repo/root',
      default_branch: 'develop',
    });
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-prior',
    });

    // No --input, and the workflow declares a required one: this must NOT throw.
    // working_path null keeps the resume on the caller cwd, skipping the existsSync probe.
    await executeResumedRun(createTestWorkflowHost(), '/repo/root', 'review-block', 'go', {
      continuationRun: makeContinuationRun({
        id: 'run-prior',
        working_path: tmpdir(),
        workflow_name: 'review-block',
        codebase_id: null,
      }),
    });

    expect(executeWorkflow).toHaveBeenCalledTimes(1);
    // The resume branch carries the row's own inputs; it never re-stamps from a flag.
    const opts = (executeWorkflow as ReturnType<typeof mock>).mock.calls[0][7] as {
      inputs?: Record<string, string>;
    };
    expect(opts.inputs).toBeUndefined();
  });
});

describe('recordConversationLaunch — project bind refusal', () => {
  it('warns the operator and still records the user message when bindConversationCheckout returns false', async () => {
    const baseHost = createTestWorkflowHost();
    const addMessage = mock(async () => ({
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'user',
      content: 'resume',
      metadata: '{}',
      user_id: null,
      created_at: new Date().toISOString(),
    }));
    const host = {
      ...baseHost,
      records: {
        ...baseHost.records,
        conversations: {
          ...baseHost.records.conversations,
          bindConversationCheckout: mock(async () => false),
        },
        messages: { addMessage },
      },
    };
    const consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
    const logWarn = spyOn(getLog(), 'warn').mockImplementation(() => {});
    // workflow-harness-home shares a single mockLogger across test files in the same worker.
    logWarn.mockClear();
    try {
      await recordConversationLaunch({
        request: { host, userMessage: 'resume' },
        conversation: { id: 'conv-1' },
        codebase: { id: 'cb-old' },
        workspace: { workingCwd: '/repo/old', isolationEnvId: undefined },
        admission: { cliUser: { kind: 'unidentified' } },
      } as unknown as ForegroundLaunch);

      expect(consoleWarn).toHaveBeenCalledTimes(1);
      expect(String(consoleWarn.mock.calls[0]?.[0])).toContain('conv-1');
      expect(String(consoleWarn.mock.calls[0]?.[0])).toContain("not on this run's project");
      expect(logWarn).toHaveBeenCalledTimes(1);
      expect(addMessage).toHaveBeenCalledTimes(1);
    } finally {
      consoleWarn.mockRestore();
      logWarn.mockRestore();
    }
  });
});
