import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { hostname } from 'node:os';
import { trackTempRoots } from '@archon/paths/test-utils';
import { withRunLiveOwner } from '@archon/core/services/run-live-owner';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { TOOL_CALL_ATTENTION_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { workflowGetCommand, workflowStatusCommand } from './workflow-query';

const trackStoreRoot = trackTempRoots();

describe('workflow get and status match attention for quiet remote sub-runs and abandoned children (#8777)', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    setSystemTime();
    consoleSpy.mockRestore();
  });

  const printed = (): string =>
    consoleSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

  async function seedParentAndRemoteSubRun(opts: {
    seenMinutesAgo: number | null;
    stalled: boolean;
  }) {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const store = host.deps.store;
    const now = Date.now();
    const oldStart = new Date(now - 120 * 60_000);
    setSystemTime(oldStart);

    const parent = await store.createWorkflowRun({
      workflow_name: 'parent-wf',
      user_message: '',
      working_path: '/tmp/wt',
      metadata: {
        [EXECUTION_OWNER_METADATA_KEY]: { host: hostname(), pid: 424242, uid: process.getuid?.() },
      },
    });
    await store.claimPendingWorkflowRun(parent.id, '/tmp/wt');

    const child = await store.createWorkflowRun({
      workflow_name: 'child-wf',
      user_message: '',
      working_path: '/tmp/wt',
      parent_run_id: parent.id,
    });
    await store.claimPendingWorkflowRun(child.id, '/tmp/wt');
    await store.updateWorkflowRun(child.id, {
      metadata: {
        [EXECUTION_OWNER_METADATA_KEY]: { host: 'other-host', pid: 7 },
        ...(opts.stalled
          ? {
              [TOOL_CALL_ATTENTION_METADATA_KEY]: [
                {
                  streamId: 'stream-1',
                  nodeId: 'work',
                  provider: 'claude',
                  toolCallId: 'call-1',
                  name: 'bash',
                  startedAt: new Date(now - 45 * 60_000).toISOString(),
                  lastProgressAt: new Date(now - 45 * 60_000).toISOString(),
                  raisedAt: new Date(now - 40 * 60_000).toISOString(),
                  thresholdMs: 30 * 60_000,
                },
              ],
            }
          : {}),
      },
    });
    if (opts.seenMinutesAgo !== null) {
      setSystemTime(new Date(now - opts.seenMinutesAgo * 60_000));
      await store.recordOwnerSeen(child.id);
    }
    setSystemTime(new Date(now));

    await store.updateWorkflowRun(parent.id, {
      status: 'paused',
      metadata: {
        ...parent.metadata,
        wait: {
          owner: 'node',
          nodeId: 'next',
          kind: 'children',
          pauseId: 'pause-1',
          waitingSince: oldStart.toISOString(),
          childRunIds: [child.id],
        },
      },
    });

    return { host, parentId: parent.id, childId: child.id };
  }

  for (const stalled of [false, true]) {
    const label = stalled ? 'with an open tool call' : 'without an open tool call';

    it(`workflow get and status give owner_elsewhere text for a quiet remote sub-run ${label}`, async () => {
      const { host, parentId, childId } = await seedParentAndRemoteSubRun({
        seenMinutesAgo: 60,
        stalled,
      });

      // workflow get <sub-run>
      consoleSpy.mockClear();
      expect(await workflowGetCommand(host, childId)).toBe(0);
      const getOut = printed();
      expect(getOut).toContain('host other-host (pid 7)');
      expect(getOut).toContain(`run ${parentId} waits for it`);
      expect(getOut).toContain(`on other-host: archon workflow resume --run ${childId}`);
      expect(getOut).toContain(`archon workflow abandon --run ${childId}`);
      expect(getOut).not.toContain('end-turn');
      expect(getOut).not.toContain('keep waiting');
      expect(getOut).not.toContain('Tool calls need attention');

      // workflow status --all
      consoleSpy.mockClear();
      await workflowStatusCommand(host, '/tmp/wt', { all: true });
      const statusOut = printed();
      expect(statusOut).toContain('host other-host (pid 7)');
      expect(statusOut).toContain(`run ${parentId} waits for it`);
      expect(statusOut).toContain(`on other-host: archon workflow resume --run ${childId}`);
      expect(statusOut).not.toContain('end-turn');
      expect(statusOut).not.toContain('keep waiting');
      expect(statusOut).not.toContain('Tool calls need attention');
      expect(statusOut).not.toContain('continues by itself');
    });
  }

  it('keeps present stall text and parent promise when the remote sub-run was seen just now', async () => {
    const { host, childId } = await seedParentAndRemoteSubRun({
      seenMinutesAgo: 1,
      stalled: true,
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, childId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain('Tool calls need attention');
    expect(getOut).toContain('end-turn');
    expect(getOut).toContain('keep waiting');

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain('Tool calls need attention');
    expect(statusOut).toContain('end-turn');
    expect(statusOut).toContain('keep waiting');
    expect(statusOut).toContain('continues by itself');
  });

  it('keeps present stall text when a remote sub-run never recorded owner_seen_at', async () => {
    const { host, childId } = await seedParentAndRemoteSubRun({
      seenMinutesAgo: null,
      stalled: true,
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, childId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain('Tool calls need attention');
    expect(getOut).toContain('end-turn');

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain('Tool calls need attention');
    expect(statusOut).toContain('end-turn');
  });

  it('workflow get and status agree with attention when a paused parent sub-run was abandoned and parent owner is gone', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const store = host.deps.store;
    const uid = process.getuid?.();
    const deadOwner = { host: hostname(), pid: 424242, ...(uid === undefined ? {} : { uid }) };

    const parent = await store.createWorkflowRun({
      workflow_name: 'parent-wf',
      user_message: '',
      working_path: '/tmp/wt',
      metadata: { [EXECUTION_OWNER_METADATA_KEY]: deadOwner },
    });
    await store.claimPendingWorkflowRun(parent.id, '/tmp/wt');

    const child = await store.createWorkflowRun({
      workflow_name: 'child-wf',
      user_message: '',
      working_path: '/tmp/wt',
      parent_run_id: parent.id,
      metadata: { [EXECUTION_OWNER_METADATA_KEY]: deadOwner },
    });
    await store.claimPendingWorkflowRun(child.id, '/tmp/wt');
    await store.updateWorkflowRun(parent.id, {
      status: 'paused',
      metadata: {
        ...parent.metadata,
        wait: {
          owner: 'node',
          nodeId: 'next',
          kind: 'children',
          pauseId: 'pause-1',
          waitingSince: new Date().toISOString(),
          childRunIds: [child.id],
        },
      },
    });
    await store.cancelWorkflowRun(child.id);

    // workflow get <parent>
    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parent.id)).toBe(0);
    const getOut = printed();
    expect(getOut).not.toContain('continues by itself');
    expect(getOut).not.toContain(`attention ${child.id}`);
    expect(getOut).toContain(`archon workflow resume --run ${parent.id}`);
    expect(getOut).toContain(`archon workflow abandon --run ${parent.id}`);

    // workflow status --all
    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).not.toContain('continues by itself');
    expect(statusOut).toContain(`archon workflow resume --run ${parent.id}`);
    expect(statusOut).toContain(`archon workflow abandon --run ${parent.id}`);
  });

  it('does not report a parent as stuck when its sub-run just ended while a live process is about to continue it', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const store = host.deps.store;
    const uid = process.getuid?.();
    const liveOwner = { host: hostname(), pid: process.pid, ...(uid === undefined ? {} : { uid }) };

    const parent = await store.createWorkflowRun({
      workflow_name: 'parent-wf',
      user_message: '',
      working_path: '/tmp/wt',
      metadata: { [EXECUTION_OWNER_METADATA_KEY]: liveOwner },
    });
    await store.claimPendingWorkflowRun(parent.id, '/tmp/wt');

    const child = await store.createWorkflowRun({
      workflow_name: 'child-wf',
      user_message: '',
      working_path: '/tmp/wt',
      parent_run_id: parent.id,
      metadata: { [EXECUTION_OWNER_METADATA_KEY]: liveOwner },
    });
    await store.claimPendingWorkflowRun(child.id, '/tmp/wt');
    await store.updateWorkflowRun(parent.id, {
      status: 'paused',
      metadata: {
        ...parent.metadata,
        wait: {
          owner: 'node',
          nodeId: 'next',
          kind: 'children',
          pauseId: 'pause-1',
          waitingSince: new Date().toISOString(),
          childRunIds: [child.id],
        },
      },
    });
    await store.completeWorkflowRun(child.id, { duration_ms: 100 });

    await withRunLiveOwner(parent.id, {}, async () => {
      consoleSpy.mockClear();
      expect(await workflowGetCommand(host, parent.id)).toBe(0);
      const getOut = printed();
      expect(getOut).not.toContain('owner is gone');

      consoleSpy.mockClear();
      await workflowStatusCommand(host, '/tmp/wt', { all: true });
      const statusOut = printed();
      expect(statusOut).not.toContain('owner is gone');
    });
  });
});
