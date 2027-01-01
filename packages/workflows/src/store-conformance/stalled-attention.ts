import { beforeEach, describe, expect, test } from 'bun:test';
import {
  isHeldByRun,
  listAttentionQueue,
  readAttentionQueueItem,
  readAttentionQueueItemByRef,
  type AttentionQueueSource,
} from '../attention-queue';
import { splitAttentionRead } from '../schemas/attention-degraded';
import { readSourceRelease } from '../schemas/run-metadata';
import { inheritedStopRequest } from '../schemas/run-stop-request';
import {
  executionClaim,
  WorkflowNotResumableError,
  type IWorkflowStore,
  type ResumeClaimCursor,
} from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  attentionAnswer,
  attentionWait,
  blockOnChildren,
  pauseAtAttention,
  rejection,
  running,
  stalledCall,
  wait,
} from './fixtures';

/**
 * How a run came to be paused before it was asked to stop, and the claim that continued it by
 * itself until then: read before the cancel, as a host that listed it just earlier holds it.
 */
const PAUSES: Record<
  string,
  (store: IWorkflowStore, id: string) => Promise<ResumeClaimCursor | undefined>
> = {
  'at an unanswered question': async (store, id) => {
    await pauseAtAttention(store, id);
    return undefined;
  },
  'at an answered question': async (store, id) => {
    await pauseAtAttention(store, id);
    expect((await store.answerAttentionWait(id, attentionAnswer('use-main'))).answered).toBe(true);
    return { kind: 'answered', nodeId: attentionWait.nodeId, pauseId: 'ask-1' };
  },
  'until a time that passed': async (store, id) => {
    await store.pauseWorkflowRunForWait(id, wait, { kind: 'started', stepName: 'wait' });
    return { kind: 'wait', nodeId: wait.nodeId, resumeAt: wait.resumeAt };
  },
  'at a usage limit that reset': async (store, id) => {
    const quota = {
      owner: 'node',
      nodeId: wait.nodeId,
      kind: 'quota',
      pauseId: 'quota-1',
      waitingSince: wait.waitingSince,
      resumeAt: wait.resumeAt,
    } as const;
    await store.pauseWorkflowRunForWait(id, quota, { kind: 'started', stepName: 'wait' });
    return { kind: 'wait', nodeId: wait.nodeId, resumeAt: wait.resumeAt, pauseId: 'quota-1' };
  },
  'on a sub-run': async (store, id) => {
    const child = await running(store, { parent_run_id: id });
    await blockOnChildren(store, id, [child.id]);
    return { kind: 'child', childRunId: child.id };
  },
  'for a source its host could not read': async (store, id) => {
    const claimId = executionClaim((await store.getWorkflowRun(id))?.metadata ?? {});
    const retryAt = new Date(0).toISOString();
    await store.releaseRunForUnreadableSource(id, {
      claimId,
      nodeId: 'check',
      error: 'EACCES',
      retryAt,
    });
    const release = readSourceRelease((await store.getWorkflowRun(id))?.metadata);
    if (release === undefined) throw new Error('The run was not released');
    return { kind: 'source', ...release };
  },
};

export function describeStalledAttentionConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('a stalled run', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const source = (ownerLost?: AttentionQueueSource['ownerLost']): AttentionQueueSource => ({
      store,
      branchOf: async () => null,
      ...(ownerLost === undefined ? {} : { ownerLost }),
    });
    const listed = async (ids: string[], from = source()) =>
      splitAttentionRead(await listAttentionQueue(from))
        .values.filter(isHeldByRun)
        .filter(item => ids.includes(item.run.id));

    test('is one item per stalled stream on every read, until the stream progresses or the run stops running', async () => {
      const run = await running(store);
      expect(await listed([run.id])).toEqual([]);
      await store.setToolCallAttention(run.id, 'late', [
        stalledCall('late', { nodeId: 'test', raisedAt: '2026-12-07T03:20:00.000Z' }),
      ]);
      await store.setToolCallAttention(run.id, 'early', [
        stalledCall('early', {
          toolCallId: 'second',
          title: undefined,
          lastProgressAt: '2026-12-07T02:40:00.000Z',
          raisedAt: '2026-12-07T03:10:00.000Z',
        }),
        stalledCall('early'),
      ]);

      const items = await listed([run.id]);
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({
        kind: 'stalled',
        pausedAt: '2026-12-07T03:06:00.000Z',
        quietSince: '2026-12-07T02:40:00.000Z',
        provider: 'codex',
        run: { id: run.id, workflow: 'conformance', parentRunId: null, node: 'inspect' },
      });
      // What the single-run read shows of a call, and no more of it.
      expect(items[0]?.kind === 'stalled' && items[0].calls[1]).toEqual({
        toolCallId: 'call-1',
        name: 'shell',
        title: 'find / -name zod',
        startedAt: '2026-12-07T02:30:00.000Z',
        lastProgressAt: '2026-12-07T02:36:00.000Z',
      });
      expect(items[1]).toMatchObject({ kind: 'stalled', run: { node: 'test' } });
      expect(await listed([run.id])).toEqual(items);
      expect(await readAttentionQueueItem(source(), run.id)).toEqual(items[0]);
      for (const item of items)
        expect(await readAttentionQueueItemByRef(source(), item.ref)).toEqual({
          kind: 'found',
          item,
          run: expect.objectContaining({ id: run.id }),
        });

      await store.setToolCallAttention(run.id, 'early', []);
      expect(await listed([run.id])).toEqual(items.slice(1));
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
      expect(await listed([run.id])).toEqual([]);
    });

    test('reads as stopping once an operator cancels it, until it ends or its owner is gone', async () => {
      const run = await running(store);
      await store.setToolCallAttention(run.id, 'stream', [stalledCall('stream')]);
      const quiet = await running(store);
      const request = { at: '2026-12-07T04:00:00.000Z', by: null };
      for (const { id } of [run, quiet]) await store.requestRunStop(id, request);
      const ids = [run.id, quiet.id];
      const owners = (...gone: string[]) =>
        source({
          runs: () => store.listUnfinishedRuns(),
          observe: async ({ id }) => (gone.includes(id) ? 'unreachable' : 'reachable'),
        });
      const stopping = (id: string) => ({
        kind: 'stopping',
        ref: id,
        run: { id },
        stopRequested: request,
      });

      // Runs of one second are listed in id order on SQLite, so the order says nothing here.
      const inOrder = (items: Awaited<ReturnType<typeof listed>>) =>
        items.sort((a, b) => ids.indexOf(a.ref) - ids.indexOf(b.ref));
      expect(inOrder(await listed(ids, owners()))).toMatchObject(ids.map(stopping));
      expect(await readAttentionQueueItem(owners(), quiet.id)).toMatchObject(stopping(quiet.id));
      expect(inOrder(await listed(ids, owners(...ids)))).toMatchObject(
        ids.map(id => ({ ...stopping(id), kind: 'owner_lost' }))
      );
      for (const id of ids) await store.cancelWorkflowRun(id);
      expect(await listed(ids, owners())).toEqual([]);
    });

    // A gate pauses the row while the nodes beside it still run, so its executor must be asked.
    test('a paused run takes a stop request, keeps the first, and an ended run takes none', async () => {
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
      const first = { at: '2026-12-07T04:00:00.000Z', by: 'first' };
      expect(await store.requestRunStop(run.id, first)).toEqual(first);
      expect(await store.requestRunStop(run.id, { ...first, by: 'second' })).toEqual(first);
      expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');
      await store.cancelWorkflowRun(run.id);
      expect(await store.requestRunStop(run.id, first)).toBeUndefined();
    });

    test('a stop request made for a run replaces an inherited one, and never the other way round', async () => {
      const run = await running(store);
      const own = { at: '2026-12-07T04:00:00.000Z', by: 'own' };
      const inherited = inheritedStopRequest({ at: '2026-12-07T03:00:00.000Z', by: 'above' });
      expect(await store.requestRunStop(run.id, inherited)).toEqual(inherited);
      for (const request of [own, inherited]) {
        expect(await store.requestRunStop(run.id, request)).toEqual(own);
        expect((await store.getWorkflowRun(run.id))?.metadata.stop_requested).toEqual(own);
      }
    });

    describe.each(Object.keys(PAUSES))('a run paused %s, then asked to stop,', how => {
      const request = { at: '2026-12-07T04:00:00.000Z', by: null };
      const stopped = async () => {
        const { id } = await running(store);
        const cursor = await PAUSES[how]?.(store, id);
        expect(await store.requestRunStop(id, request)).toEqual(request);
        return { id, cursor };
      };

      test('is one stop on every read, and a lost owner only once its process is gone', async () => {
        const { id } = await stopped();
        for (const [owner, kind] of [
          ['reachable', 'stopping'],
          ['unknown', 'stopping'],
          ['unreachable', 'owner_lost'],
        ] as const) {
          // Its sub-run, when it has one, is live: another run's process says nothing of this one.
          const from = source({
            runs: () => store.listUnfinishedRuns(),
            observe: async run => (run.id === id ? owner : 'reachable'),
          });
          const item = { kind, ref: id, run: { id }, stopRequested: request };
          expect(await listed([id], from)).toMatchObject([item]);
          expect(await readAttentionQueueItem(from, id)).toMatchObject(item);
          // The ref its question was handed out with reads the stop.
          expect(await readAttentionQueueItemByRef(from, `${id}:ask-1`)).toMatchObject({
            kind: 'found',
            item,
          });
        }
      });

      test('takes no answer and is not continued, until an explicit resume clears the request', async () => {
        const { id, cursor } = await stopped();
        expect(await store.answerAttentionWait(id, attentionAnswer('use-dev'))).toMatchObject({
          answered: false,
        });
        const due = await store.listDueWorkflowContinuations(new Date(), 100);
        expect(due.map(run => run.id)).not.toContain(id);
        if (cursor !== undefined)
          expect(await rejection(store.resumeWorkflowRun(id, cursor))).toBeInstanceOf(
            WorkflowNotResumableError
          );
        expect(await store.getWorkflowRun(id)).toMatchObject({
          status: 'paused',
          metadata: { stop_requested: request },
        });

        const resumed = await store.resumeWorkflowRun(id);
        expect(resumed.status).toBe('running');
        expect(resumed.metadata).not.toHaveProperty('stop_requested');
        // These two waits end at admission, so their nodes run again.
        if (how === 'at a usage limit that reset' || how === 'on a sub-run')
          expect(resumed.metadata).not.toHaveProperty('wait');
      });
    });

    test('a sub-run is listed under itself until its own owner is proven gone', async () => {
      const parent = await running(store);
      const child = await running(store, { parent_run_id: parent.id });
      await store.setToolCallAttention(child.id, 'stream', [stalledCall('stream')]);
      const ids = [parent.id, child.id];
      expect(await listed(ids)).toMatchObject([
        { kind: 'stalled', run: { id: child.id, parentRunId: parent.id } },
      ]);

      const owners = (...gone: string[]) =>
        source({
          runs: () => store.listUnfinishedRuns(),
          observe: async run => (gone.includes(run.id) ? 'unreachable' : 'unknown'),
        });
      const stalled = { kind: 'stalled', run: { id: child.id } };
      const ownerLost = (run: { id: string }) => ({ kind: 'owner_lost', run: { id: run.id } });
      // An owner nobody could observe hides nothing, and neither does another run's lost owner.
      expect(await listed(ids, owners())).toMatchObject([stalled]);
      expect(await listed(ids, owners(parent.id))).toMatchObject([stalled, ownerLost(parent)]);
      expect(await readAttentionQueueItem(owners(parent.id), child.id)).toMatchObject(stalled);
      expect(await listed(ids, owners(child.id))).toMatchObject([ownerLost(child)]);
      expect(await readAttentionQueueItem(owners(child.id), child.id)).toMatchObject(
        ownerLost(child)
      );
    });
  });
}
