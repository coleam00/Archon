// @archon-test-isolated
import { createEscalationStore } from './pause-test-utils';
import { removeTempTree } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, it, mock, type Mock } from 'bun:test';
import { mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { executeDagWorkflow } from '../dag-executor';
import { getWorkflowEventEmitter, type WorkflowEmitterEvent } from '../event-emitter';
import type { DagNode } from '../schemas';
import { dagNodeSchema } from '../schemas';
import type { IWorkflowStore } from '../store';
import { WorkflowRunPauseConflictError } from '../store';
import {
  createMockDeps,
  createMockPlatform,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockSendQueryDag,
  persistedEvents,
} from './test-utils';

/**
 * A store whose wait pause has the production running-to-paused CAS: a second pause on a
 * run a sibling already paused loses, as it does against the real store.
 */
function createSingleSlotStore(runId: string, afterPause?: (nodeId: string) => void) {
  const store = createEscalationStore(runId);
  const pause = store.pauseWorkflowRunForWait;
  store.pauseWorkflowRunForWait = mock(async (id, wait, event) => {
    if (store.getState().status !== 'running') throw new WorkflowRunPauseConflictError(id);
    await pause(id, wait, event);
    afterPause?.(wait.nodeId);
  });
  return store;
}

const unfinished = (events: { event_type: string }[]): boolean =>
  events.some(event => event.event_type === 'node_started') &&
  !events.some(event =>
    ['node_completed', 'node_failed', 'node_suspended'].includes(event.event_type)
  );

describe('executeDagWorkflow -- pause vs external transition (#1123)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-pause-race-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it('defers a same-layer attention wait that loses the paused slot, and pauses it on resume', async () => {
    const runId = 'concurrent-waits';
    const workflow = {
      name: 'concurrent-waits',
      nodes: ['first', 'second'].map(id =>
        dagNodeSchema.parse({ id, wait: { attention: 'Review' } })
      ),
    };
    const store = createSingleSlotStore(runId);
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        cwd: testDir,
        workflow,
        workflowRun: makeWorkflowRun(runId),
      })
    );
    const admitted = store.getState().metadata.wait as { nodeId: string };
    const deferredId = admitted.nodeId === 'first' ? 'second' : 'first';
    expect(unfinished(persistedEvents(store).filter(event => event.step_name === deferredId))).toBe(
      true
    );
    expect(store.failWorkflowRun).not.toHaveBeenCalled();

    const resumedStore = createSingleSlotStore(runId);
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(resumedStore),
        platform: createMockPlatform(),
        cwd: testDir,
        workflow,
        workflowRun: makeWorkflowRun(runId),
        priorCompletedNodes: new Map([[admitted.nodeId, { output: '{}' }]]),
      })
    );
    expect(resumedStore.getState().metadata.wait).toMatchObject({ nodeId: deferredId });
  });

  it('defers a loop-group terminal wait that loses the paused slot to a sibling wait', async () => {
    const runId = 'deferred-body-wait';
    let siblingPaused = () => {};
    const paused = new Promise<void>(resolve => {
      siblingPaused = resolve;
    });
    const store = createSingleSlotStore(runId, nodeId => {
      if (nodeId === 'review') siblingPaused();
    });
    mockSendQueryDag.mockImplementation(async function* () {
      await paused;
      yield { type: 'agent_message_chunk', text: 'not yet' };
      yield { type: 'result', sessionId: 'body-session' };
    });
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        cwd: testDir,
        workflowRun: makeWorkflowRun(runId),
        workflow: {
          name: 'deferred-body-wait',
          nodes: [
            dagNodeSchema.parse({ id: 'review', wait: { attention: 'Review' } }),
            dagNodeSchema.parse({
              id: 'group',
              loop_group: {
                until_bash: 'false',
                max_iterations: 3,
                nodes: [
                  { id: 'work', prompt: 'Work' },
                  { id: 'hold', depends_on: ['work'], wait: { duration_ms: 60_000 } },
                ],
              },
            }),
          ],
        },
      })
    );
    // The group stops at its deferred wait instead of re-running the paid body.
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(store.getState().metadata.wait).toMatchObject({ nodeId: 'review' });
    expect(unfinished(persistedEvents(store).filter(event => event.step_name === 'group'))).toBe(
      true
    );
  });

  it('workflow: a parent whose children-wait pause loses to an external stop halts cleanly (#2489)', async () => {
    // findChildRuns already reports an existing PAUSED child, so executeWorkflowNode
    // re-pauses the parent on a `children` wait without calling ctx.runChildWorkflow. The
    // pause lands through pauseWaitRespectingExternalTransition: a run already stopped
    // from outside keeps that stop, and the node is not failed.
    const store = createMockStore();
    let pauseAttempted = false;
    store.pauseWorkflowRunForWait = mock(() => {
      pauseAttempted = true;
      return Promise.reject(new Error('the run is no longer running'));
    });
    store.getWorkflowRunStatus = mock(() =>
      Promise.resolve(pauseAttempted ? ('failed' as const) : ('running' as const))
    );
    store.findChildRuns = mock(() =>
      Promise.resolve([
        makeWorkflowRun('child-run-id', {
          workflow_name: 'child-wf',
          status: 'paused',
          metadata: { parent_node_id: 'sub' },
        }),
      ])
    );
    const mockDeps = createMockDeps(store);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();

    const emitted: string[] = [];
    const unsubscribe = getWorkflowEventEmitter().subscribe((event: WorkflowEmitterEvent) => {
      if ('runId' in event && event.runId === workflowRun.id) emitted.push(event.type);
    });

    try {
      await executeDagWorkflow(
        dagOptions({
          deps: mockDeps,
          platform,
          conversationId: 'conv-pause-race-child',
          cwd: testDir,
          workflow: {
            name: 'pause-race-child',
            nodes: [{ id: 'sub', kind: 'workflow', workflow: 'child-wf' } as DagNode],
          },
          workflowRun,
          runChildWorkflow: async () => {
            throw new Error(
              'runChildWorkflow should not be called — an existing paused child was found'
            );
          },
        })
      );
    } finally {
      unsubscribe();
    }

    // The re-pause never landed, so no stale "Blocked on sub-run" chat notice (gated on
    // the pause having succeeded) — unlike the run-stopped notice below, which fires
    // generically whenever the between-layer status check observes the run already left
    // 'running'.
    const sentMessages = platform.sendMessage.mock.calls.map(([, message]) => message);
    expect(sentMessages.some(message => message.includes('Blocked on sub-run'))).toBe(false);
    const events = (
      store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>
    ).mock.calls.map((c: unknown[]) => (c[0] as { event_type: string }).event_type);
    expect(events).not.toContain('node_failed');
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('a wait pause failure with the run still running stays a genuine node failure', async () => {
    const store = createMockStore();
    // The run is still 'running' (default mock): a real store failure, not an external
    // transition, so the node fails and the run is marked failed.
    store.pauseWorkflowRunForWait = mock(() =>
      Promise.reject(new Error('database connection lost'))
    );
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        conversationId: 'conv-pause-genuine-failure',
        cwd: testDir,
        workflow: {
          name: 'pause-genuine-failure',
          nodes: [dagNodeSchema.parse({ id: 'review', wait: { attention: 'Approve this plan?' } })],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    const events = (
      store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>
    ).mock.calls.map((c: unknown[]) => (c[0] as { event_type: string }).event_type);
    expect(events).toContain('node_failed');
    expect(store.failWorkflowRun).toHaveBeenCalled();
  });
});
