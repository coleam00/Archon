import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { hostname } from 'node:os';
import { trackTempRoots } from '@archon/paths/test-utils';
import { withRunLiveOwner } from '@archon/core/services/run-live-owner';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import type { StallMessageEventData } from '@archon/workflows/schemas/workflow-event';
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

  const localOwner = (pid: number) => {
    const uid = process.getuid?.();
    return { host: hostname(), pid, ...(uid === undefined ? {} : { uid }) };
  };

  async function seedParentAndChildren(opts: {
    parentOwner: Record<string, unknown>;
    children: ReadonlyArray<{
      owner: Record<string, unknown>;
      seenMinutesAgo?: number | null;
      stalled?: boolean;
      stallMessage?: string;
      endAs?: 'cancelled' | 'completed';
    }>;
    waitChildIndexes?: readonly number[];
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
      metadata: { [EXECUTION_OWNER_METADATA_KEY]: opts.parentOwner },
    });
    await store.claimPendingWorkflowRun(parent.id, '/tmp/wt');

    const childIds: string[] = [];
    for (let index = 0; index < opts.children.length; index++) {
      const spec = opts.children[index];
      const childPath = `/tmp/wt-child-${String(index)}`;
      setSystemTime(oldStart);
      const child = await store.createWorkflowRun({
        workflow_name: 'child-wf',
        user_message: '',
        working_path: childPath,
        parent_run_id: parent.id,
      });
      await store.claimPendingWorkflowRun(child.id, childPath);
      await store.updateWorkflowRun(child.id, {
        metadata: {
          [EXECUTION_OWNER_METADATA_KEY]: spec.owner,
          ...(spec.stalled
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
      if (spec.stallMessage !== undefined) {
        await store.createWorkflowEvent({
          workflow_run_id: child.id,
          event_type: 'stall_message',
          step_name: 'work',
          data: {
            sent: true,
            sender: 'engine',
            provider: 'claude',
            count: 1,
            limit: 2,
            open: [],
            text: spec.stallMessage,
          } satisfies StallMessageEventData,
        });
      }
      if (spec.seenMinutesAgo !== undefined && spec.seenMinutesAgo !== null) {
        setSystemTime(new Date(now - spec.seenMinutesAgo * 60_000));
        await store.recordOwnerSeen(child.id);
      }
      childIds.push(child.id);
    }

    setSystemTime(new Date(now));
    const waitedIds = (opts.waitChildIndexes ?? opts.children.map((_, index) => index)).map(
      index => childIds[index]
    );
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
          childRunIds: waitedIds,
        },
      },
    });

    for (let i = 0; i < opts.children.length; i++) {
      const endAs = opts.children[i]?.endAs;
      if (endAs === 'cancelled') await store.cancelWorkflowRun(childIds[i]);
      else if (endAs === 'completed')
        await store.completeWorkflowRun(childIds[i], { duration_ms: 100 });
    }

    return { host, parentId: parent.id, childIds };
  }

  for (const stalled of [false, true]) {
    const label = stalled ? 'with an open tool call' : 'without an open tool call';

    it(`workflow get and status give owner_elsewhere text for a quiet remote sub-run ${label}`, async () => {
      const { host, parentId, childIds } = await seedParentAndChildren({
        parentOwner: localOwner(424242),
        children: [
          {
            owner: { host: 'other-host', pid: 7 },
            seenMinutesAgo: 60,
            stalled,
            stallMessage: stalled ? 'nudged stalled session' : undefined,
          },
        ],
      });
      const childId = childIds[0];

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
      expect(statusOut).not.toContain('Engine: ');
      expect(statusOut).not.toContain('continues by itself');
    });
  }

  it('keeps present stall text and compact parent entry when the remote sub-run was seen just now', async () => {
    const { host, childIds } = await seedParentAndChildren({
      parentOwner: localOwner(424242),
      children: [
        {
          owner: { host: 'other-host', pid: 7 },
          seenMinutesAgo: 1,
          stalled: true,
          stallMessage: 'nudged stalled session',
        },
      ],
    });
    const childId = childIds[0];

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
    expect(statusOut).toContain('Engine: ');
    expect(statusOut).toContain('continues by itself');
    expect(statusOut).not.toContain(`  ${childId}  child-wf`);
  });

  it('keeps healthy local fan-out parents compact in workflow status without listing sub-runs', async () => {
    const { host, parentId, childIds } = await seedParentAndChildren({
      parentOwner: localOwner(424242),
      children: [
        { owner: localOwner(process.pid) },
        { owner: localOwner(process.pid) },
        { owner: localOwner(process.pid) },
      ],
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parentId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain('continues by itself');
    expect(getOut).not.toContain('owner is gone');
    expect(getOut).not.toContain(`archon workflow resume --run ${parentId}`);

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain('continues by itself');
    expect(statusOut).not.toContain('owner is gone');
    for (const childId of childIds) {
      expect(getOut).toContain(`  ${childId}  child-wf`);
      expect(statusOut).not.toContain(`  ${childId}  child-wf`);
    }
  });

  it('keeps present stall text when a remote sub-run never recorded owner_seen_at', async () => {
    const { host, childIds } = await seedParentAndChildren({
      parentOwner: localOwner(424242),
      children: [{ owner: { host: 'other-host', pid: 7 }, seenMinutesAgo: null, stalled: true }],
    });
    const childId = childIds[0];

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
    const deadOwner = localOwner(424242);
    const { host, parentId, childIds } = await seedParentAndChildren({
      parentOwner: deadOwner,
      children: [{ owner: deadOwner, endAs: 'cancelled' }],
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parentId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain("Paused at 'next', but its owner is gone.");
    expect(getOut).not.toContain('continues by itself');
    expect(getOut).not.toContain(`attention ${childIds[0]}`);
    expect(getOut).toContain(`archon workflow resume --run ${parentId}`);
    expect(getOut).toContain(`archon workflow abandon --run ${parentId}`);

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain(
      `Owner:  unreachable — continue it: archon workflow resume --run ${parentId}`
    );
    expect(statusOut).not.toContain('continues by itself');
    expect(statusOut).toContain(`archon workflow abandon --run ${parentId}`);
    expect(statusOut.match(/archon workflow resume/g)).toHaveLength(1);
    expect(statusOut.match(/archon workflow abandon/g)).toHaveLength(1);
  });

  it('offers only abandon when a paused parent was asked to stop and lost its owner', async () => {
    const deadOwner = localOwner(424242);
    const { host, parentId } = await seedParentAndChildren({
      parentOwner: deadOwner,
      children: [{ owner: deadOwner, endAs: 'cancelled' }],
    });
    const at = new Date().toISOString();
    await host.deps.store.requestRunStop(parentId, { at, by: null });
    const abandon = `archon workflow abandon --run ${parentId}`;

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parentId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain(`Status: paused, stopping since ${at}`);
    expect(getOut).toContain('Paused, but its owner is gone.');
    expect(getOut).toContain(abandon);
    expect(getOut).not.toContain('archon workflow resume');

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain(
      `Owner:  unreachable — end it once its processes are gone: ${abandon}`
    );
    expect(statusOut.match(/archon workflow abandon/g)).toHaveLength(1);
    expect(statusOut).not.toContain('archon workflow resume');
  });

  it('reports owner lost when waited sub-run ended even if another child of the parent is still running', async () => {
    const deadOwner = localOwner(424242);
    const { host, parentId } = await seedParentAndChildren({
      parentOwner: deadOwner,
      children: [{ owner: deadOwner, endAs: 'cancelled' }, { owner: deadOwner }],
      waitChildIndexes: [0],
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parentId)).toBe(0);
    const getOut = printed();
    expect(getOut).toContain("Paused at 'next', but its owner is gone.");
    expect(getOut).not.toContain('continues by itself');
    expect(getOut).toContain(`archon workflow resume --run ${parentId}`);

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).toContain(
      `Owner:  unreachable — continue it: archon workflow resume --run ${parentId}`
    );
    expect(statusOut).not.toContain('continues by itself');
  });

  it('does not report owner lost when the parent owner is unknown (remote host)', async () => {
    const { host, parentId } = await seedParentAndChildren({
      parentOwner: { host: 'other-host', pid: 99 },
      children: [{ owner: { host: 'other-host', pid: 7 }, endAs: 'completed' }],
    });

    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, parentId)).toBe(0);
    const getOut = printed();
    expect(getOut).not.toContain('owner is gone');
    expect(getOut).not.toContain(`archon workflow resume --run ${parentId}`);

    consoleSpy.mockClear();
    await workflowStatusCommand(host, '/tmp/wt', { all: true });
    const statusOut = printed();
    expect(statusOut).not.toContain('owner is gone');
    expect(statusOut).not.toContain(`archon workflow resume --run ${parentId}`);
  });

  it('does not report a parent as stuck when its sub-run just ended while a live process is about to continue it', async () => {
    const liveOwner = localOwner(process.pid);
    const { host, parentId } = await seedParentAndChildren({
      parentOwner: liveOwner,
      children: [{ owner: liveOwner, endAs: 'completed' }],
    });

    await withRunLiveOwner(parentId, {}, async () => {
      consoleSpy.mockClear();
      expect(await workflowGetCommand(host, parentId)).toBe(0);
      const getOut = printed();
      expect(getOut).not.toContain('owner is gone');
      expect(getOut).not.toContain(`archon workflow resume --run ${parentId}`);

      consoleSpy.mockClear();
      await workflowStatusCommand(host, '/tmp/wt', { all: true });
      const statusOut = printed();
      expect(statusOut).not.toContain('owner is gone');
      expect(statusOut).not.toContain(`archon workflow resume --run ${parentId}`);
    });
  });

  it('fails visibly in workflow get and reports unavailable sub-run facts in workflow status when findChildRuns throws', async () => {
    const deadOwner = localOwner(424242);
    const { host, parentId } = await seedParentAndChildren({
      parentOwner: deadOwner,
      children: [{ owner: deadOwner, endAs: 'cancelled' }],
    });

    const spy = spyOn(host.deps.store, 'findChildRuns').mockRejectedValue(
      new Error('store unreadable')
    );
    try {
      await expect(workflowGetCommand(host, parentId)).rejects.toThrow('store unreadable');

      consoleSpy.mockClear();
      await workflowStatusCommand(host, '/tmp/wt', { all: true });
      const statusOut = printed();
      expect(statusOut).toContain(`ID:     ${parentId}`);
      expect(statusOut).toContain('Sub-run facts unavailable — see logs');
      expect(statusOut).not.toContain('continues by itself');
    } finally {
      spy.mockRestore();
    }
  });
});
