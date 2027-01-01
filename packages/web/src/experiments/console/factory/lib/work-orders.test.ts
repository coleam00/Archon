import { afterEach, expect, test } from 'bun:test';
import { ITEM_STATES, listItems, type ItemRead } from '../../skills/items';
import { listOrderItems, orderSummary, workOrders } from './work-orders';

const ref = (key: string) => ({ id: key, projectKey: 'p', key, title: null });

/** A `part_of` link from or to `other`, active. */
const link = (other: string, direction: 'incoming' | 'outgoing') =>
  ({ kind: 'part_of', direction, ended: null, other: ref(other) }) as ItemRead['links'][number];

function read(
  key: string,
  state: ItemRead['standing']['state'],
  rest: { merged?: boolean; links?: ItemRead['links'] } = {}
): ItemRead {
  return {
    item: ref(key),
    standing: { runId: null, state, pack: null },
    runs: [],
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

test('every item is read with the own read of each work order the window does not list', async () => {
  // #48's shape: the window lists members with runs; order 48 has none, order 64 is listed.
  const window = [
    read('49', 'done', { merged: true, links: [link('48', 'outgoing')] }),
    read('65', 'done', { merged: true, links: [link('64', 'outgoing')] }),
    read('64', 'done', { links: [link('65', 'incoming')] }),
  ];
  const order48 = read('48', 'done', { links: [link('49', 'incoming'), link('50', 'incoming')] });
  const asked: string[] = [];
  let itemAsked: unknown;
  globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    asked.push(path.replace(/\?.*$/, ''));
    if (path === '/api/item/get') itemAsked = JSON.parse(String(init?.body));
    const body = path.includes('/api/items/window') ? { items: window, next: null } : order48;
    return Promise.resolve(
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
    );
  }) as typeof fetch;
  const items = await listOrderItems('web');
  // One window read and one item read, for 48 alone.
  expect(asked).toEqual(['/api/items/window', '/api/item/get']);
  expect(itemAsked).toEqual({ project: 'web', item: '48' });
  const order = workOrders(items).find(entry => entry.item.key === '48');
  // Its own read names member 50, which has no run, and gives it its standing.
  expect(order === undefined ? null : orderSummary(order)).toEqual({
    merged: 1,
    total: 2,
    unstarted: 1,
    resolved: true,
  });
});

test('the board reads every item with a run, in every state, in the order the server placed them', async () => {
  // One item per state, in an order neither by key nor by state. The fixture answers as the
  // server would: only items in the named states and with a run at or after `since`.
  const placed = ITEM_STATES.map((state, i) => ({
    read: read(`k${String((i * 3) % ITEM_STATES.length)}`, state),
    startedAt: i === 0 ? '2001-01-01T00:00:00Z' : '2026-11-01T00:00:00Z',
  }));
  let query: URLSearchParams | undefined;
  globalThis.fetch = ((url: RequestInfo | URL) => {
    query = new URL(String(url), 'http://web').searchParams;
    const states = (query.get('states') ?? '').split(',');
    const since = Date.parse(query.get('since') ?? '');
    const items = placed
      .filter(entry => states.includes(entry.read.standing.state))
      .filter(entry => Date.parse(entry.startedAt) >= since)
      .map(entry => entry.read);
    return Promise.resolve(
      new Response(JSON.stringify({ items, next: null }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;
  const items = await listItems('web', ITEM_STATES);
  expect(items.map(item => item.item.key)).toEqual(placed.map(entry => entry.read.item.key));
  // One request for the whole board: no page loop.
  expect([query?.get('all'), query?.has('after'), query?.has('limit')]).toEqual([
    'true',
    false,
    false,
  ]);
});
