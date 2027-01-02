/**
 * The item list operation's conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, the chat tools, MCP) runs them through its own transport, from
 * `runOperatorConformance`, and must return the same result, or the same refusal, for the same
 * input. The conformance project holds other suites' items too, so a case reads its own keys.
 */
import { describe, expect, test } from 'bun:test';
import { ITEM_STANDING_STATES } from '@archon/workflows/item-standing';
import type { ItemList, PriorityList } from '@archon/workflows/item-list';
import type { ConformanceHost } from './operation.conformance';

export function itemListConformance(host: ConformanceHost): void {
  describe('item list operation', () => {
    /** A step on item `key` of the conformance project that completed, leaving `left` open. */
    async function completedStep(
      key: string,
      left: Parameters<ConformanceHost['store']['completeWorkflowRun']>[3] = {}
    ): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: key,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, left);
      return run.id;
    }
    async function list(input: Record<string, unknown>): Promise<ItemList> {
      const outcome = await host.call('itemList', { project: 'conformance', ...input });
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as ItemList;
    }
    const standing = (read: ItemList, key: string) =>
      read.items.find(entry => entry.item.key === key)?.standing.state;

    test('without state it lists the items between runs and leaves out done and resting ones', async () => {
      // Waiting on an ask, and on CI, that the last run left: no run is live, and both are
      // still in flight.
      const asking = await completedStep('list-asking', {
        asks: [
          {
            question: 'Keep the flag?',
            context: 'Two ways.',
            options: [
              { id: 'keep', does: 'Keep it.', cost: 'None.' },
              { id: 'drop', does: 'Drop it.', cost: 'Breaks configs.' },
            ],
            recommendation: null,
            artifacts: [],
          },
        ],
      });
      await completedStep('list-checks', {
        waits: [
          {
            event: 'checks',
            about: 'abc123',
            subject: null,
            since_commit: null,
            within_minutes: 60,
          },
        ],
      });
      await completedStep('list-merged');
      const merged = await host.call('itemMergeRecord', {
        project: 'conformance',
        item: 'list-merged',
        change: 'https://example.test/pull/1',
        at: '2026-12-01T10:00:00Z',
      });
      expect(merged.ok).toBe(true);
      const url = 'https://example.test/pull/2';
      const opened = await host.call('itemChangeRecord', {
        project: 'conformance',
        item: 'list-checks',
        change: url,
        number: 2,
      });
      expect(opened.ok).toBe(true);
      await completedStep('list-ended');
      const ended = await host.call('itemEnd', {
        project: 'conformance',
        item: 'list-ended',
        reason: 'Nothing more.',
      });
      expect(ended.ok).toBe(true);

      const unsettled = await list({});
      expect(unsettled.states).toEqual(
        ITEM_STANDING_STATES.filter(state => state !== 'done' && state !== 'resting')
      );
      // The entry is short: where the item stands, the run it stands at, and what it waits on.
      expect(unsettled.items.find(entry => entry.item.key === 'list-asking')).toEqual({
        item: expect.objectContaining({ key: 'list-asking' }),
        priority: null,
        standing: { runId: asking, state: 'waiting', pack: null },
        run: expect.objectContaining({ id: asking, workflow: 'build', status: 'completed' }),
        pullRequest: null,
        waitsOn: [
          { on: 'attention', kind: 'ask', ref: expect.any(String), text: 'Keep the flag?' },
        ],
        degraded: [],
      });
      expect(unsettled.items.find(entry => entry.item.key === 'list-checks')).toMatchObject({
        standing: { state: 'waiting' },
        pullRequest: { url, number: 2, merged: false },
        waitsOn: [{ on: 'event', event: 'checks', about: 'abc123', overdue: false }],
      });
      expect(standing(unsettled, 'list-merged')).toBeUndefined();
      expect(standing(unsettled, 'list-ended')).toBeUndefined();
      expect(unsettled.items.every(entry => unsettled.states.includes(entry.standing.state))).toBe(
        true
      );

      const done = await list({ state: ['done'] });
      expect(standing(done, 'list-merged')).toBe('done');
      expect(done.items.every(entry => entry.standing.state === 'done')).toBe(true);
      expect(standing(await list({ state: ['resting'] }), 'list-ended')).toBe('resting');

      // The totals count every item of the project, whatever the filter keeps.
      const counted = Object.values(done.totals).reduce((sum, count) => sum + count, 0);
      const every = await list({ state: [...ITEM_STANDING_STATES] });
      expect(every.items).toHaveLength(counted);
      expect(every.totals).toEqual(done.totals);
    });

    test('each entry says whether the item has priority, its own or through its work order, until it is withdrawn', async () => {
      const keys = ['list-own', 'list-member', 'list-plain'];
      for (const key of keys) await completedStep(key);
      const call = async (name: 'itemPrioritySet' | 'itemPriorityWithdraw', item: string) => {
        const outcome = await host.call(name, { project: 'conformance', item });
        if (!outcome.ok) throw new Error(outcome.refusal.message);
        return outcome.result as { item: { projectKey: string } };
      };
      await call('itemPrioritySet', 'list-own');
      const { projectKey } = (await call('itemPrioritySet', 'list-order')).item;
      const priorities = async () => {
        const { items } = await list({ state: [...ITEM_STANDING_STATES] });
        return keys.map(key => items.find(entry => entry.item.key === key)?.priority);
      };
      await host.store.recordItemLink({
        projectKey,
        fromKey: 'list-member',
        toKey: 'list-order',
        kind: 'part_of',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      expect(await priorities()).toEqual([
        { own: true, inheritedFrom: [] },
        { own: false, inheritedFrom: [expect.objectContaining({ key: 'list-order' })] },
        null,
      ]);

      await call('itemPriorityWithdraw', 'list-own');
      await call('itemPriorityWithdraw', 'list-order');
      expect(await priorities()).toEqual([null, null, null]);
    });

    test('a first start on a new item is listed while a hold keeps it from being prepared', async () => {
      const key = 'list-first-start';
      const set = await host.call('holdSet', { project: 'conformance' });
      if (!set.ok) throw new Error(set.refusal.message);
      const { hold } = set.result as { hold: { id: string; target: object } };
      const receiptId = crypto.randomUUID();
      try {
        await host.store.acceptStartReceipt({
          receipt: {
            id: receiptId,
            sourceInstanceId: 'item-list-conformance',
            deliveryId: null,
            contentDigest: receiptId,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            sourceActor: null,
            itemKey: key,
          },
          outcome: 'matched',
          bindings: [
            {
              bindingId: 'first',
              bindingRevision: null,
              // No drain of this install serves the host, so the start outlives the hold.
              hostId: 'item-list-host',
              runAsUserId: 'operator',
              resource: 'item-list-conformance',
              capacity: 1,
              overlap: 'queue',
              launch: {
                cwd: host.home,
                workflowName: 'build',
                inputs: {},
                isolation: { kind: 'in-place' },
              },
            },
          ],
        });
        const receipt = await host.store.getStartReceipt(receiptId);
        const startId = receipt?.bindings[0]?.startId ?? '';
        expect((await list({})).items.find(entry => entry.item.key === key)).toMatchObject({
          standing: { runId: null, state: 'queued' },
          run: null,
          waitsOn: [
            { on: 'start', state: 'held', id: startId, workflow: 'build' },
            { on: 'hold', id: hold.id, target: hold.target },
          ],
        });
      } finally {
        await host.call('holdWithdraw', { project: 'conformance' });
      }
    });

    test('the priority list is read in its order, without finished items, and an item goes before another', async () => {
      const keys = ['ranked-first', 'ranked-second', 'ranked-order', 'ranked-ended'];
      const set = (item: string, more: Record<string, unknown> = {}) =>
        host.call('itemPrioritySet', { project: 'conformance', item, ...more });
      // The install holds other suites' items too, so a case reads its own keys.
      const read = async () => {
        const outcome = await host.call('itemPriorityList', {});
        if (!outcome.ok) throw new Error(outcome.refusal.message);
        return (outcome.result as PriorityList).items.filter(({ item }) => keys.includes(item.key));
      };
      const order = async () => (await read()).map(({ item }) => item.key);
      for (const key of keys) expect((await set(key)).ok).toBe(true);
      expect(await order()).toEqual(keys);
      // An ended work order with an open part is not finished: the part's starts go by its place.
      const part = { item: 'ranked-part', to: 'ranked-order', kind: 'part_of' };
      const linked = await host.call('linkRecord', { project: 'conformance', ...part });
      expect(linked.ok).toBe(true);
      for (const item of ['ranked-order', 'ranked-ended']) {
        const end = { project: 'conformance', item, reason: 'Nothing more.' };
        expect((await host.call('itemEnd', end)).ok).toBe(true);
      }
      const before = { before: 'ranked-first', beforeProject: 'conformance' };
      expect((await set('ranked-second', before)).ok).toBe(true);
      expect(await order()).toEqual(['ranked-second', 'ranked-first', 'ranked-order']);
      expect((await read())[0]).toEqual({
        item: expect.objectContaining({ key: 'ranked-second' }),
        project: { id: host.codebaseId, name: 'conformance' },
        standing: { runId: null, state: 'resting', pack: null },
      });

      const refusals = [
        ['ranked-first', { before: 'ranked-nobody' }, 'unknown_item'],
        ['ranked-first', { before: 'ranked-first' }, 'shares_place'],
        ['ranked-first', { beforeProject: 'conformance' }, 'input_invalid'],
      ] as const;
      for (const [key, more, code] of refusals)
        expect(await set(key, more)).toEqual({
          ok: false,
          refusal: expect.objectContaining({ code }),
        });
    });

    test('an unknown project and a state no item stands in are refused', async () => {
      expect(await host.call('itemList', { project: 'no-such-project' })).toEqual({
        ok: false,
        refusal: expect.objectContaining({ code: 'unknown_project' }),
      });
      expect(await host.call('itemList', { project: 'conformance', state: ['nope'] })).toEqual({
        ok: false,
        refusal: expect.objectContaining({ code: 'input_invalid' }),
      });
    });
  });
}
