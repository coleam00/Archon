import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import {
  recordCapturedSourceCalls,
  CAPTURED_SOURCE_ROOTS,
  mockResolveContinuationWorkflow,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';

import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { tmpdir } from 'node:os';

import { makeTestResolvedWorkflow, makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { executeResumedRun } from './workflow-run-owned';

describe('executeResumedRun — continuation and capture ownership (#2646)', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    mockResolveContinuationWorkflow.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('keeps delayed ownership calls in their originating recorder', async () => {
    const { withCapturedSource } = await import('@archon/workflows/run-source');
    const resume = Promise.withResolvers<void>();
    const previous = await recordCapturedSourceCalls(async calls => ({
      calls,
      pending: withCapturedSource(async owner => {
        await resume.promise;
        owner.adopt();
      }),
    }));

    await withCapturedSource(async owner => owner.adopt());
    expect(previous.calls).toEqual([]);
    await recordCapturedSourceCalls(async calls => {
      await withCapturedSource(async owner => owner.adopt());
      resume.resolve();
      await previous.pending;
      expect(calls).not.toBe(previous.calls);
      expect(calls).toEqual(['adopt']);
      expect(previous.calls).toEqual(['adopt']);
    });
  });

  it('executes the graph the continued run froze, not the one in the checkout', () =>
    recordCapturedSourceCalls(async capturedSourceOwnerCalls => {
      // Choosing the graph from live discovery while the executor feeds it the frozen
      // commands and scripts would run two vintages in one run.
      const { executeWorkflow } = await import('@archon/workflows/executor');
      const { hydrateResumableRun } = await import('@archon/workflows/run-resume');
      const conversationDb = await import('@archon/core/db/conversations');
      const codebaseDb = await import('@archon/core/db/codebases');
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');

      const frozen = makeTestResolvedWorkflow({ name: 'review-block', description: 'frozen' });
      // What the checkout holds NOW: same name, edited since the run paused. Set as the
      // standing answer rather than a queued one — a continuation must never consume it, and
      // a queued value nothing consumes leaks into the next test.
      const discoverMock = discoverWorkflowsWithConfig as ReturnType<typeof mock>;
      discoverMock.mockClear();
      discoverMock.mockResolvedValue({
        workflows: [makeTestWorkflowWithSource({ name: 'review-block', description: 'edited' })],
        errors: [],
      });
      const frozenContinuation = {
        workflow: frozen,
        roots: CAPTURED_SOURCE_ROOTS,
        workflows: [{ workflow: frozen, source: 'project' as const }],
        errors: [],
      };
      mockResolveContinuationWorkflow
        .mockResolvedValueOnce(frozenContinuation)
        .mockResolvedValueOnce(frozenContinuation);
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

      try {
        await executeResumedRun(createTestWorkflowHost(), '/repo/root', 'review-block', 'go', {
          continuationRun: makeContinuationRun({
            id: 'run-prior',
            working_path: tmpdir(),
            workflow_name: 'review-block',
            codebase_id: null,
          }),
        });
      } finally {
        discoverMock.mockResolvedValue({ workflows: [], errors: [] });
      }

      // Live discovery never even runs: the continuation carries the discovery it paid for.
      expect(discoverMock).not.toHaveBeenCalled();
      // Host preparation and engine admission both resolve this run's recorded source.
      expect(mockResolveContinuationWorkflow).toHaveBeenCalledTimes(2);
      const continuedRun = mockResolveContinuationWorkflow.mock.calls[0]?.[1] as unknown as {
        id: string;
      };
      expect(continuedRun.id).toBe('run-prior');
      // ...and its answer, not the edited checkout, is what runs.
      const executed = (executeWorkflow as ReturnType<typeof mock>).mock.calls[0][4] as {
        description?: string;
      };
      expect(executed.description).toBe('frozen');
      // A continuation captures nothing: there is nothing new to freeze.
      expect(capturedSourceOwnerCalls).toEqual([]);
    }));
});
