/**
 * The items limit (`concurrency.items`), on both SQL stores: which items count as in work, what
 * the limit keeps waiting and what passes it, and that every read of a waiting start says so.
 * Called from each backend's conformance test, as `item-priorities.conformance-harness.ts` is.
 */
import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import { readItem } from '@archon/workflows/item-read';
import { ItemsLimitError } from '@archon/workflows/store';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { readWaitingStart, waitingStartDocument } from '../workflows/waiting-start-read';
import { ask, itemDeps, type Harness } from './item-asks.conformance';
import { fireOn, itemId, partOf, projectKey } from './item-priorities.conformance-harness';

const byCli = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
const RESOURCE = 'build';

/** An install whose resource `build` has room for every run and an items limit of `items`. */
async function limited(harness: Harness, items: number) {
  const { store, db } = harness;
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  // Points the store at a config home of its own, which the limit is then written to.
  await harness.setResourceCapacity(RESOURCE, 50);
  const setItems = (limit: number) =>
    writeFile(
      join(process.env.ARCHON_HOME ?? '', 'config.yaml'),
      JSON.stringify({
        concurrency: { resources: { [RESOURCE]: 50 }, items: { [RESOURCE]: limit } },
      })
    );
  await setItems(items);
  const fire = (item: string, resource = RESOURCE) =>
    fireOn(store, launch, { resource, capacity: 1, item });
  /** A start on `item` that is admitted and claimed. */
  const begin = async (item: string): Promise<string> => {
    const { id, status } = await fire(item);
    expect([item, status]).toEqual([item, 'admitted']);
    await store.claimPendingWorkflowRun(id);
    return id;
  };
  const complete = (id: string, metadata?: Record<string, unknown>) =>
    store.completeWorkflowRun(id, { duration_ms: 1 }, metadata);
  return {
    launch,
    setItems,
    fire,
    begin,
    complete,
    /** A start on `item` that ran to its end, so the item is between two stages. */
    ran: async (item: string) => complete(await begin(item)),
    drain: async () =>
      (await store.drainResourceStarts({ resource: RESOURCE, hostId: 'host' })).map(
        row => row.requestId
      ),
    end: async (item: string) =>
      store.recordItemEnd({
        itemId: await itemId(store, item),
        key: item,
        reason: 'done',
        ...byCli,
      }),
    hold: (item: string) =>
      store.setHold({
        target: { scope: 'item', projectKey, key: item },
        setBy: 'operator',
        reason: null,
      }),
    counted: async () => {
      const [slot] = await store.listResourceSlots({ resources: [RESOURCE] });
      return slot?.items?.inWork.map(({ key }) => key).sort();
    },
    statusOf: async (id: string) =>
      (
        await db.query<{ status: string }>(
          'SELECT status FROM remote_agent_workflow_runs WHERE id = $1',
          [id]
        )
      ).rows[0]?.status,
  };
}

export function describeItemsInWorkConformance(makeHarness: () => Promise<Harness>): void {
  test('above the items limit a new item waits, a repair of one in work runs, and the next begins when one ends', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const at = await limited(harness, 2);
      await at.ran('first');
      const second = await at.begin('second');
      const third = await at.fire('third');
      expect(third.status).toBe('queued');

      // Each read of the waiting start says why, with the number.
      const number = { limit: 2, inWork: 2 };
      expect(await store.listItemsLimitedStarts()).toEqual([
        { requestId: third.id, resource: RESOURCE, ...number },
      ]);
      const request = await store.getResourceStartRequest(third.id);
      if (request === null) throw new Error('The queued start has no request');
      const waiting = await readWaitingStart(store, {
        kind: 'queued',
        request,
        codebaseId: CONFORMANCE_CODEBASE_ID,
      });
      expect(waitingStartDocument(waiting, null)).toMatchObject({ itemsLimit: number });
      const read = await readItem(itemDeps(harness).queue, projectKey, 'third');
      expect(read?.queued).toMatchObject([{ waitsForItemsLimit: number }]);

      const repair = await at.fire('first');
      expect(repair.status).toBe('admitted');
      await store.claimPendingWorkflowRun(repair.id);
      await at.complete(repair.id);
      expect(await at.drain()).toEqual([]);
      await at.end('first');
      expect(await at.drain()).toEqual([third.id]);
      expect(await store.listItemsLimitedStarts()).toEqual([]);

      // Lowering it below what is in work stops nothing.
      await at.setItems(1);
      expect(await at.statusOf(second)).toBe('running');
      expect((await at.fire('second')).status).toBe('queued');
      await at.complete(second);
      expect(await at.drain()).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  test('items under a hold do not keep another from beginning', async () => {
    const harness = await makeHarness();
    try {
      const at = await limited(harness, 2);
      for (const item of ['first', 'second']) await at.begin(item);
      const third = await at.fire('third');
      expect(third.status).toBe('queued');
      for (const item of ['first', 'second']) await at.hold(item);
      expect(await at.drain()).toEqual([third.id]);

      // So do all items of a held project.
      await harness.store.setHold({
        target: { scope: 'project', projectKey },
        setBy: 'operator',
        reason: null,
      });
      expect(await at.counted()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('an item counts while its next move is not a person’s', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const at = await limited(harness, 40);
      const pause = async (item: string, wait: 'attention' | 'event') => {
        const node = { owner: 'node', nodeId: 'wait', pauseId: 'pause' } as const;
        const time = { waitingSince: '2026-01-01T00:00:00.000Z' };
        const until = '2099-01-01T00:00:00.000Z';
        await store.pauseWorkflowRunForWait(
          await at.begin(item),
          wait === 'event'
            ? { ...node, ...time, kind: 'event', event: 'checks', resumeAt: until }
            : { ...node, ...time, kind: 'attention', message: 'Which one?' },
          { kind: 'started', stepName: 'wait' }
        );
      };
      const merge = (item: string, pull: number) =>
        store.recordItemMerge({
          projectKey,
          key: item,
          change: `https://example.com/pull/${String(pull)}`,
          commit: null,
          at: new Date().toISOString(),
          via: 'cli',
          fromRun: null,
        });
      const propose = (item: string, pull: number) =>
        store.recordItemChange({
          projectKey,
          key: item,
          change: `https://example.com/pull/${String(pull)}`,
          number: pull,
          fromRun: null,
        });

      // In work: it runs, is admitted, is between stages, or waits for an event.
      await at.begin('runs');
      await at.fire('admitted');
      await at.ran('between stages');
      await pause('waits for an event', 'event');
      // At rest until a person acts.
      await pause('paused at a question', 'attention');
      await store.completeWorkflowRun(await at.begin('asks'), { duration_ms: 1 }, undefined, {
        asks: [ask('Which one?')],
      });
      await at.complete(await at.begin('stopped'), itemStoppedMetadata('The plan is wrong.'));
      for (const item of ['failed', 'repaired', 'repair queued'])
        await store.failWorkflowRun(await at.begin(item), 'boom');
      // A failed item counts again once its repair is admitted, or waits for a slot anywhere.
      await at.fire('repaired');
      await at.fire('another', 'narrow');
      expect((await at.fire('repair queued', 'narrow')).status).toBe('queued');
      // Over: it ended, or its change merged. A newer change is work again.
      await at.ran('ended');
      await at.end('ended');
      for (const [index, item] of ['merged', 'merged and changed again'].entries()) {
        await at.ran(item);
        await propose(item, index + 1);
        await merge(item, index + 1);
      }
      await propose('merged and changed again', 9);
      // Its work goes on in its parts.
      await at.ran('whole');
      await partOf(store, 'runs', 'whole');

      expect(await at.counted()).toEqual(
        [
          'runs',
          'admitted',
          'between stages',
          'waits for an event',
          'repaired',
          'repair queued',
          'merged and changed again',
        ].sort()
      );
    } finally {
      await harness.close();
    }
  });

  test('an item with priority begins above the limit and then counts, and one drain begins no more than fit', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const at = await limited(harness, 1);
      await at.ran('first');
      const [second, third] = [await at.fire('second'), await at.fire('third')];
      await store.setItemPriority({ projectKey, key: 'urgent' });
      const urgent = await at.fire('urgent');
      expect([second.status, third.status, urgent.status]).toEqual([
        'queued',
        'queued',
        'admitted',
      ]);
      expect(await at.counted()).toEqual(['first', 'urgent']);
      await at.end('first');
      expect(await at.drain()).toEqual([]);
      await store.cancelWorkflowRun(urgent.id);
      await at.end('urgent');
      expect(await at.drain()).toEqual([second.id]);

      // A hand start meets the same limit, and is told the number.
      const hand = at.launch();
      await store.createWorkflowRun({
        id: hand.run.id,
        workflow_name: hand.run.workflow_name,
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'by hand',
      });
      const refused = await store
        .admitPendingRun({ resource: RESOURCE, launch: hand })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ItemsLimitError);
      expect((refused as ItemsLimitError).itemsLimit).toEqual({ limit: 1, inWork: 1 });
    } finally {
      await harness.close();
    }
  });
}
