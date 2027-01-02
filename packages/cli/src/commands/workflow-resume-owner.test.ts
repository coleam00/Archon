import {
  createTestWorkflowHost,
  mockDiscoverWorkflowsWithConfig,
} from '../test-support/workflow-command-harness';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';
import type { RunContinuation } from '@archon/core/operations/run-resume-refusal';
import { RunLiveOwnerAlreadyOwnedError } from '@archon/core/services/run-live-owner';
import { deadlineWaitCursor, WorkflowResourceBusyError } from '@archon/workflows/store';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { resumeOwned } from '../test-support/resume-owned';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';

/** What the launcher of a resume hears, and how the process that owns the run ends. */
describe('ownResumedRun', () => {
  const answers: RunContinuation[] = [];
  const answer = (outcome: RunContinuation): void => void answers.push(outcome);
  let output: ReturnType<typeof spyOn>;
  const run = { id: 'run-owned', workflow_name: 'plan' };

  beforeEach(() => {
    answers.length = 0;
    output = spyOn(console, 'log').mockImplementation(() => {});
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [makeTestWorkflowWithSource({ name: 'plan' })],
      errors: [],
    });
  });
  afterEach(() => {
    output.mockRestore();
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [], errors: [] });
  });

  /** The run once it paused on a time wait that is due. */
  const pausedOnDueWait = () => {
    const wait = {
      owner: 'node' as const,
      kind: 'time' as const,
      nodeId: 'delay',
      pauseId: 'pause-1',
      waitingSince: new Date(0).toISOString(),
      resumeAt: new Date(1).toISOString(),
    };
    const waiting = makeContinuationRun({
      ...run,
      status: 'paused',
      working_path: tmpdir(),
      conversation_id: null,
      codebase_id: null,
      metadata: { wait },
    });
    return { wait, waiting };
  };

  test('answers ok once the engine admitted the run, before the run settles', async () => {
    const host = createTestWorkflowHost();
    const execution =
      Promise.withResolvers<Awaited<Awaited<ReturnType<typeof host.engine.resume>>['settled']>>();
    host.engine.resume = mock(async () => ({ runId: run.id, settled: execution.promise }));
    const heard = Promise.withResolvers<void>();
    let finished = false;
    const owned = resumeOwned(host, run, outcome => {
      answer(outcome);
      heard.resolve();
    }).then(() => (finished = true));
    await heard.promise;
    expect(answers).toEqual([{ ok: true }]);
    expect(finished).toBe(false);
    execution.resolve({ success: true, workflowRunId: run.id });
    await owned;
  });

  test.each([
    [
      new WorkflowResourceBusyError(run.id, { kind: 'run', id: 'holder' }, 'paused'),
      { code: 'resource_busy', final: false, holderRunId: 'holder', state: 'paused' },
    ],
    // Nothing tells this process that the holder executes the run, so a first attempt fails (#7638).
    [new RunLiveOwnerAlreadyOwnedError(run.id, '/run.sock'), { code: 'live_owner', final: false }],
  ])('answers with the refusal and fails: %p', async (error, refusal) => {
    const host = createTestWorkflowHost();
    host.engine.resume = mock(async () => {
      throw error;
    });
    await expect(resumeOwned(host, run, answer)).rejects.toThrow();
    expect(answers).toMatchObject([{ ok: false, refusal }]);
  });

  test('answers that this CLI cannot continue a run whose conversation is gone', async () => {
    const host = createTestWorkflowHost();
    host.records.conversations.getConversationById = async () => null;
    const resume = spyOn(host.engine, 'resume');
    await expect(resumeOwned(host, { ...run, conversation_id: 'gone' }, answer)).rejects.toThrow();
    expect(answers).toMatchObject([
      {
        ok: false,
        refusal: {
          code: 'not_continuable_here',
          reason: 'origin conversation no longer exists',
        },
      },
    ]);
    expect(resume).not.toHaveBeenCalled();
  });

  test('a fault that is no refusal answers nothing', async () => {
    const host = createTestWorkflowHost();
    host.engine.resume = mock(async () => {
      throw new Error('database is locked');
    });
    await expect(resumeOwned(host, run, answer)).rejects.toThrow('database is locked');
    expect(answers).toEqual([]);
  });

  test('a login lost while the process waited is recorded on the run, as a wake pass records it', async () => {
    const host = createTestWorkflowHost();
    const { wait, waiting } = pausedOnDueWait();
    host.deps.store.getWorkflowRun = async () => waiting;
    const defer = mock<typeof host.deps.store.deferWorkflowContinuation>(async () => undefined);
    host.deps.store.deferWorkflowContinuation = defer;
    const provider = host.deps.getAgentProvider;
    const resume = mock<typeof host.engine.resume>(async () => {
      // The wait stays due, so a second admission would go round for ever.
      if (resume.mock.calls.length > 1) throw new Error('admitted again without a login');
      host.deps.getAgentProvider = id => ({
        ...provider(id),
        checkCredential: async () => ({ state: 'not_connected', source: 'native' }),
      });
      const waitCursor = deadlineWaitCursor(wait);
      return {
        runId: run.id,
        settled: Promise.resolve({
          success: true,
          paused: true,
          workflowRunId: run.id,
          waitCursor,
        }),
      };
    });
    host.engine.resume = resume;
    await expect(resumeOwned(host, run, answer)).rejects.toThrow('login cannot be used');
    expect(answers).toEqual([{ ok: true }]);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(defer.mock.calls[0]?.[3]).toMatchObject({ reason: 'ai_not_ready' });
  });

  test('the steps to do again go to the first resume only, never to a later wake', async () => {
    const host = createTestWorkflowHost();
    const { wait, waiting } = pausedOnDueWait();
    host.deps.store.getWorkflowRun = async () => waiting;
    const waitCursor = deadlineWaitCursor(wait);
    const settled = { success: true, workflowRunId: run.id } as const;
    const asked: unknown[] = [];
    host.engine.resume = async input => {
      asked.push(input.rerun);
      const first = asked.length === 1;
      return {
        runId: run.id,
        settled: Promise.resolve(first ? { ...settled, paused: true, waitCursor } : settled),
      };
    };
    const rerun = {
      steps: ['checks'],
      reason: null,
      requested: {
        at: '2026-01-01T00:00:00.000Z',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      },
    };
    await resumeOwned(host, run, answer, rerun);
    expect(asked).toEqual([rerun, undefined]);
  });
});
