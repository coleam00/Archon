import { beforeEach, describe, expect, test } from 'bun:test';
import {
  isHeldByRun,
  listAttentionQueue,
  readAttentionQueueItem,
  type AttentionQueueSource,
} from '../attention-queue';
import { waitedOnElsewhere } from '../owner-observation';
import { splitAttentionRead } from '../schemas/attention-degraded';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { blockOnChildren, running, stalledCall } from './fixtures';

/** A sub-run of `parentId` recorded as executed on another host. */
async function onAnotherHost(store: IWorkflowStore, parentId: string): Promise<WorkflowRun> {
  const child = await running(store, { parent_run_id: parentId });
  await store.updateWorkflowRun(child.id, {
    metadata: { execution_owner: { host: 'other-host', pid: 7 } },
  });
  return child;
}

export function describeElsewhereAttentionConformance(
  getHarness: () => WorkflowStoreHarness
): void {
  describe('a sub-run whose process ran on another host', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    /** The queue as this host reads it `minutes` from now. */
    const later = (minutes: number): AttentionQueueSource => ({
      store,
      branchOf: async () => null,
      ownerLost: {
        runs: () => store.listUnfinishedRuns(),
        observe: async () => 'unknown',
        elsewhere: (run, now) => waitedOnElsewhere(store, run, now + minutes * 60_000),
      },
    });
    const listed = async (ids: string[], minutes: number) =>
      splitAttentionRead(await listAttentionQueue(later(minutes)))
        .values.filter(isHeldByRun)
        .filter(item => ids.includes(item.run.id));

    test('its process being there is recorded, and only that', async () => {
      const { id } = await running(store);
      const before = await store.getWorkflowRun(id);
      expect(before?.owner_seen_at).toBeNull();
      await store.recordOwnerSeen(id);
      const after = await store.getWorkflowRun(id);
      expect(after?.owner_seen_at).toBeInstanceOf(Date);
      expect<unknown>({ ...after, owner_seen_at: null }).toEqual(before);
    });

    test.each([1, 3])(
      'is listed once it was not seen for a while, with the parent that waits for it, one of %p',
      async count => {
        const parent = await running(store);
        const children: WorkflowRun[] = [];
        for (let index = 0; index < count; index++)
          children.push(await onAnotherHost(store, parent.id));
        const ids = children.map(child => child.id);
        await blockOnChildren(store, parent.id, ids);
        for (const id of ids) await store.recordOwnerSeen(id);

        expect(await listed([parent.id, ...ids], 1)).toEqual([]);
        expect(await readAttentionQueueItem(later(1), parent.id)).toBeNull();

        const entry = (id: string) => ({
          kind: 'owner_elsewhere',
          ref: id,
          run: { id, parentRunId: parent.id },
          owner: { host: 'other-host', pid: 7 },
          lastSeenAt: expect.any(String),
        });
        const items = await listed([parent.id, ...ids], 10);
        expect(items).toHaveLength(count);
        expect(items).toEqual(
          expect.arrayContaining(ids.map(id => expect.objectContaining({ ref: id })))
        );
        for (const item of items) expect(item).toMatchObject(entry(item.run.id));
        // The parent stands for the first of them, and each for itself.
        expect(await readAttentionQueueItem(later(10), parent.id)).toMatchObject(
          entry(ids[0] ?? '')
        );
        expect(await readAttentionQueueItem(later(10), ids.at(-1) ?? '')).toMatchObject(
          entry(ids.at(-1) ?? '')
        );
      }
    );

    test('replaces a stall its process left, but not while that process is seen, nor on a build that never says it is', async () => {
      const parent = await running(store);
      const child = await onAnotherHost(store, parent.id);
      await blockOnChildren(store, parent.id, [child.id]);
      await store.setToolCallAttention(child.id, 'stream', [stalledCall('stream')]);
      const kinds = async (minutes: number) => [
        (await listed([child.id], minutes)).map(item => item.kind),
        (await readAttentionQueueItem(later(minutes), parent.id))?.kind,
        (await readAttentionQueueItem(later(minutes), child.id))?.kind,
      ];
      const only = (kind: string) => [[kind], kind, kind];

      // No sign of its own: a live stalled call is as silent as a dead process.
      expect<unknown>(await kinds(60)).toEqual(only('stalled'));
      await store.recordOwnerSeen(child.id);
      expect<unknown>(await kinds(1)).toEqual(only('stalled'));
      expect<unknown>(await kinds(10)).toEqual(only('owner_elsewhere'));
    });
  });
}
