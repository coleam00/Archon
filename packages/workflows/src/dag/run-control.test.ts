// @archon-test-isolated
import { describe, beforeEach, afterEach, it, expect } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { recordNodeProcessTrees } from '../subprocess';
import { executeDagWorkflow } from '../dag-executor';
import { dagNodeSchema } from '../schemas';
import {
  type MockWorkflowStore,
  createMockStore,
  dagOptions,
  createMockDeps,
  makeWorkflowRun,
} from './test-utils';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('executeDagWorkflow -- a run stopped while its subprocess runs', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-exec-stop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  // The subprocess writes `started` and the PID of a background job it waits on. The store
  // reports the run cancelled once `started` exists, so the job is gone only if the stop
  // ended the node's whole tree.
  async function runUntilCancelled(
    name: string,
    nodeInput: unknown
  ): Promise<{ store: MockWorkflowStore; jobEnded: boolean }> {
    const store = createMockStore();
    store.getWorkflowRunStatus.mockImplementation(async () =>
      existsSync(join(testDir, 'started')) ? 'cancelled' : 'running'
    );
    const trees = recordNodeProcessTrees();
    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflowRun: makeWorkflowRun(name),
          workflow: { name, nodes: [dagNodeSchema.parse(nodeInput)] },
        })
      );
    } finally {
      trees.release();
    }
    const job = Number(readFileSync(join(testDir, 'job'), 'utf8'));
    // A killed job may linger briefly before it is reaped.
    const deadline = Date.now() + 2000;
    while (alive(job) && Date.now() < deadline) await Bun.sleep(25);
    const jobEnded = !alive(job);
    if (!jobEnded) process.kill(job, 'SIGKILL');
    return { store, jobEnded };
  }

  // Each case starts a background job that outlives the test unless the cancel ends it.
  it.skipIf(process.platform === 'win32').each([
    [
      'bash',
      { id: 'hang', bash: 'sleep 30 & echo $! > job; touch started; wait' },
      "Bash node 'hang' cancelled",
    ],
    [
      'loop until_bash',
      {
        id: 'hang',
        loop: {
          prompt: 'work',
          fresh_context: false,
          max_iterations: 2,
          until_bash: 'sleep 30 & echo $! > job; touch started; wait',
        },
      },
      'Command cancelled',
    ],
  ] as const)(
    'ends the %s tree and records the node cancelled',
    async (kind, nodeInput, error) => {
      const { store, jobEnded } = await runUntilCancelled(`stop-${kind}`, nodeInput);
      const events = store.createWorkflowEvent.mock.calls.map(([event]) => event);
      expect(events).toContainEqual(
        expect.objectContaining({
          event_type: 'node_failed',
          step_name: 'hang',
          data: expect.objectContaining({ error, failure_kind: 'cancelled' }),
        })
      );
      expect(jobEnded).toBe(true);
    },
    testTimeout(15000)
  );
});

// ---------------------------------------------------------------------------
// Streaming cancel-check policy (during-streaming paused tolerance)
// ---------------------------------------------------------------------------

describe('shouldContinueStreamingForStatus', () => {
  it('continues when status is paused (sibling approval node in same layer)', async () => {
    // The key invariant: a concurrent approval node can pause the run while a
    // streaming AI node is mid-response. The streaming node must finish its
    // own output — workflow progression is gated by the approval node, not
    // by tearing down unrelated in-flight streams.
    const { shouldContinueStreamingForStatus } = await import('./run-control');
    expect(shouldContinueStreamingForStatus('paused')).toBe(true);
  });
});

describe('runAcceptsWork', () => {
  it.each([
    ['running', undefined, true],
    ['paused', 'finish_through_parent_pause', true],
    ['paused', undefined, false],
    ['cancelled', 'finish_through_parent_pause', false],
    ['failed', 'finish_through_parent_pause', false],
    ['completed', 'finish_through_parent_pause', false],
    [null, 'finish_through_parent_pause', false],
  ] as const)('%s with policy %s accepts work: %s', async (status, policy, accepts) => {
    const { runAcceptsWork } = await import('./run-control');
    expect(runAcceptsWork(status, policy)).toBe(accepts);
  });
});
