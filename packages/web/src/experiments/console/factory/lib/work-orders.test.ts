import { afterEach, expect, test } from 'bun:test';
import { ITEM_STATES, listItems, type ItemRead } from '../../skills/items';
import { orderSummary, workOrders } from './work-orders';

const ref = (key: string) => ({ id: key, projectKey: 'p', key, title: null });

/** A `part_of` link from or to `other`, active. */
const link = (other: string, direction: 'incoming' | 'outgoing') =>
  ({ kind: 'part_of', direction, ended: null, other: ref(other) }) as ItemRead['links'][number];

function read(
  key: string,
  state: ItemRead['standing']['state'],
  rest: { merged?: boolean; links?: ItemRead['links']; started?: boolean } = {}
): ItemRead {
  return {
    item: ref(key),
    standing: { runId: null, state, pack: null },
    // One run stands for any: only whether the item has one is read here.
    runs: rest.started === false ? [] : [{}],
    questions: [],
    links: rest.links ?? [],
    merged: rest.merged === true ? { at: '2026-11-20T10:00:00Z' } : null,
  } as unknown as ItemRead;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('a split parent whose pieces all merged reads N of N merged and resolved', () => {
  // #171's shape: the order has no merge of its own and stands done through its parts.
  const [order] = workOrders([
    read('171-a', 'done', { merged: true, links: [link('171', 'outgoing')] }),
    read('171-b', 'done', { merged: true, links: [link('171', 'outgoing')] }),
    read('171', 'done', { links: [link('171-a', 'incoming'), link('171-b', 'incoming')] }),
  ]);
  expect(order === undefined ? null : orderSummary(order)).toEqual({
    merged: 2,
    total: 2,
    unstarted: 0,
    resolved: true,
  });
});

test('a member with no run counts as not started', () => {
  // #48's shape: every item is listed, member 50 with no run.
  const [order] = workOrders([
    read('49', 'done', { merged: true, links: [link('48', 'outgoing')] }),
    read('50', 'resting', { started: false, links: [link('48', 'outgoing')] }),
    read('48', 'resting', {
      started: false,
      links: [link('49', 'incoming'), link('50', 'incoming')],
    }),
  ]);
  expect(order === undefined ? null : orderSummary(order)).toEqual({
    merged: 1,
    total: 2,
    unstarted: 1,
    resolved: false,
  });
});

test('the board reads every item, run or not, in every state, in one request', async () => {
  const items = ITEM_STATES.map((state, i) => read(`k${String(i)}`, state));
  const asked: { path: string; body: unknown }[] = [];
  globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ path: String(url), body: JSON.parse(String(init?.body)) });
    return Promise.resolve(
      new Response(JSON.stringify({ states: ITEM_STATES, items, totals: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;
  expect(await listItems('web', ITEM_STATES)).toEqual(items);
  expect(asked).toEqual([{ path: '/api/item/list', body: { project: 'web', state: ITEM_STATES } }]);
});
