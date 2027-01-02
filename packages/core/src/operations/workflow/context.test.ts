// @archon-test-isolated
import {
  RUN_ACTIONS,
  RunActionForbiddenError,
  type RunAction,
  type RunActor,
} from '../run-authorization';
import { describe, test, expect, mock } from 'bun:test';
import {
  operator,
  mockReclaimContainerEnv,
  mockRequestDetachedRunStop,
  mockLogger,
  isolationStore,
  store,
  makePausedRun,
  createWorkflowOperations,
  isRunOwnedByThisProcess,
  probeRunOwner,
} from './test-harness';

describe('run action authorization precedes effects and state validation', () => {
  for (const action of RUN_ACTIONS) {
    for (const actor of [
      { kind: 'user', userId: 'other' },
      { kind: 'unidentified' },
    ] satisfies RunActor[]) {
      test(`${action} refuses ${actor.kind} before all effects`, async () => {
        const run = makePausedRun({
          user_id: 'starter',
          status: action === 'cancel' || action === 'pause' ? 'running' : 'paused',
        });
        const write = mock(async () => ({ resolved: true, cancelled: true, signaled: true }));
        const stop = mockRequestDetachedRunStop;
        stop.mockClear();
        const operations = createWorkflowOperations({
          getUserRole: async () => 'member',
          store: {
            ...store,
            getWorkflowRun: async () => run,
            cancelWorkflowRun: write,
            requestOperatorPause: async (_id, requested) => {
              await write();
              return { requested, alreadyRequested: false };
            },
          },
          hostStore: { isolation: isolationStore },
          requestDetachedRunStop: stop,
          isRunOwnedByThisProcess,
          probeRunOwner,
          reclaimRunWorktree: async () => ({ warnings: [] }),
          reclaimContainerEnv: mockReclaimContainerEnv,
        });
        const calls = {
          answer: () =>
            operations.answerWorkflow(
              run.id,
              { choose: ['approve'], text: 'secret comment' },
              actor,
              { via: 'cli' }
            ),
          resume: () => operations.resumeWorkflow(run.id, actor),
          cancel: () => operations.cancelWorkflow(run.id, actor),
          pause: () => operations.pauseWorkflow(run.id, actor, 'cli'),
          abandon: () => operations.abandonWorkflow(run.id, actor),
          // Signal is an operator operation; it asks this rule before it writes.
          signal: () => operations.assertRunActionAllowed(run, actor, 'signal'),
          // So is restart, before it writes the restart's start.
          restart: () => operations.assertRunActionAllowed(run, actor, 'restart'),
          // And end-turn and steer, before they write the request.
          end_turn: () => operations.assertRunActionAllowed(run, actor, 'end_turn'),
          steer: () => operations.assertRunActionAllowed(run, actor, 'steer'),
          release_container: () => operations.releaseRunContainer(run.id, actor),
          end_processes: () => operations.endRunProcesses(run.id, undefined, actor),
        } satisfies Record<RunAction, () => Promise<unknown>>;
        await expect(calls[action]()).rejects.toBeInstanceOf(RunActionForbiddenError);
        expect(write).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(JSON.stringify(mockLogger.warn.mock.calls.at(-1))).not.toContain('secret');
      });
    }
  }

  test('reset authorizes the locked snapshot before mutation or cleanup', async () => {
    const write = mock(async () => {});
    const cleanup = mock(async () => ({ warnings: [] }));
    const runs = [
      makePausedRun({ user_id: 'starter' }),
      makePausedRun({ id: 'other-run', user_id: 'other' }),
    ];
    const operations = createWorkflowOperations({
      getUserRole: async () => 'member',
      store: {
        ...store,
        cancelResumableRunsForConversation: async (_id, authorize) => {
          authorize?.(runs);
          await write();
          return runs;
        },
      },
      hostStore: { isolation: isolationStore },
      requestDetachedRunStop: mockRequestDetachedRunStop,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimRunWorktree: cleanup,
      reclaimContainerEnv: mockReclaimContainerEnv,
    });
    await expect(
      operations.abandonResumableRunsForConversation('conv-1', { kind: 'user', userId: 'starter' })
    ).rejects.toBeInstanceOf(RunActionForbiddenError);
    expect(write).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test('role changes apply on the next action; null starters admit only admin or operator', async () => {
    let role: 'member' | 'admin' = 'member';
    const run = makePausedRun({ status: 'failed', user_id: null });
    const operations = createWorkflowOperations({
      getUserRole: async () => role,
      store: { ...store, getWorkflowRun: async () => run },
      hostStore: { isolation: isolationStore },
      requestDetachedRunStop: mockRequestDetachedRunStop,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimRunWorktree: async () => ({ warnings: [] }),
      reclaimContainerEnv: mockReclaimContainerEnv,
    });
    const actor: RunActor = { kind: 'user', userId: 'starter' };
    await expect(operations.resumeWorkflow(run.id, actor)).rejects.toBeInstanceOf(
      RunActionForbiddenError
    );
    role = 'admin';
    expect(await operations.resumeWorkflow(run.id, actor)).toBe(run);
    role = 'member';
    expect(await operations.resumeWorkflow(run.id, operator)).toBe(run);
    run.user_id = actor.userId;
    expect(await operations.resumeWorkflow(run.id, actor)).toBe(run);
  });
});

describe('starter, admin and operator can act through core', () => {
  for (const actor of [
    operator,
    { kind: 'user', userId: 'starter' },
    { kind: 'user', userId: 'admin' },
  ] satisfies RunActor[]) {
    for (const action of RUN_ACTIONS) {
      test(`${action} allows ${JSON.stringify(actor)}`, async () => {
        const run = makePausedRun({
          user_id: 'starter',
          status: action === 'cancel' || action === 'pause' ? 'running' : 'paused',
          // Answering needs an attention wait; every other action reads an event wait.
          metadata:
            action === 'answer'
              ? makePausedRun().metadata
              : {
                  wait: {
                    owner: 'node',
                    waitingSince: '2026-10-05T00:00:00.000Z',
                    kind: 'event',
                    nodeId: 'wait',
                    event: 'ready',
                    pauseId: 'pause-wait',
                    futureField: true,
                    resumeAt: '2026-10-06T00:00:00.000Z',
                  },
                },
        });
        const write = mock(async (..._args: unknown[]) => ({
          resolved: true,
          cancelled: true,
          signaled: true,
        }));
        const operations = createWorkflowOperations({
          getUserRole: async id => (id === 'admin' ? 'admin' : 'member'),
          store: {
            ...store,
            getWorkflowRun: async () => run,
            cancelWorkflowRun: write,
            // Cancel only asks a run a live process executes to stop.
            requestRunStop: async (_id, requested) => {
              await write();
              return requested;
            },
            answerAttentionWait: async () => {
              await write();
              return { answered: true };
            },
            requestOperatorPause: async (_id, requested) => {
              await write();
              return { requested, alreadyRequested: false };
            },
          },
          hostStore: { isolation: isolationStore },
          requestDetachedRunStop: mockRequestDetachedRunStop,
          // This process owns the run, so its endpoint answers, as `probeRunOwner` does for it.
          // Abandon takes a run no process executes.
          isRunOwnedByThisProcess: () => action !== 'abandon',
          probeRunOwner: async () => (action === 'abandon' ? 'absent' : 'answers'),
          reclaimRunWorktree: async () => ({ warnings: [] }),
          reclaimContainerEnv: mockReclaimContainerEnv,
        });
        const calls = {
          answer: () =>
            operations.answerWorkflow(run.id, { choose: ['approve'] }, actor, { via: 'cli' }),
          cancel: () => operations.cancelWorkflow(run.id, actor),
          pause: () => operations.pauseWorkflow(run.id, actor, 'cli'),
          abandon: () => operations.abandonWorkflow(run.id, actor),
          resume: () => operations.resumeWorkflow(run.id, actor),
          signal: () => operations.assertRunActionAllowed(run, actor, 'signal'),
          restart: () => operations.assertRunActionAllowed(run, actor, 'restart'),
          end_turn: () => operations.assertRunActionAllowed(run, actor, 'end_turn'),
          steer: () => operations.assertRunActionAllowed(run, actor, 'steer'),
          // Its rules beyond who may act are `release-container.test.ts`'s.
          release_container: () =>
            operations.assertRunActionAllowed(run, actor, 'release_container'),
          // And `run-end-processes.conformance.ts`'s.
          end_processes: () => operations.assertRunActionAllowed(run, actor, 'end_processes'),
        } satisfies Record<RunAction, () => Promise<unknown>>;
        await calls[action]();
        if (
          action === 'resume' ||
          action === 'signal' ||
          action === 'restart' ||
          action === 'end_turn' ||
          action === 'steer' ||
          action === 'release_container' ||
          action === 'end_processes'
        )
          expect(write).not.toHaveBeenCalled();
        else expect(write).toHaveBeenCalledTimes(1);
      });
    }
  }
});
