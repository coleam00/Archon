/**
 * What an item having landed means, and when a wait for it can never be met: the facts are a
 * plain store in memory, so each case is only links, merges and ends.
 */
import { describe, expect, test } from 'bun:test';
import { readItemCondition } from './hold-condition';
import type { ItemLinkRead } from './schemas/item-link';
import type { WorkflowItem } from './schemas/workflow-run';
import { readLanded, type WorkOrderStore } from './work-order';

const item = (key: string): WorkflowItem => ({
  id: `id-${key}`,
  projectKey: 'p',
  key,
  title: null,
});
const act = {
  by: null,
  byProof: null,
  via: 'cli' as const,
  fromRun: null,
  at: '2026-01-01T00:00:00.000Z',
};

interface Facts {
  /** `[part, order]` */
  parts?: [string, string][];
  merged?: string[];
  ended?: string[];
  unreadMerge?: string[];
  unreadEnd?: string[];
  unreadLink?: string[];
}

function storeOf(facts: Facts): WorkOrderStore {
  const has = (keys: string[] | undefined, id: string) => keys?.some(key => `id-${key}` === id);
  return {
    listItemLinks: async id => [
      ...(facts.parts ?? []).flatMap(([from, to], index): ItemLinkRead[] =>
        id === `id-${from}` || id === `id-${to}`
          ? [
              {
                id: `link-${String(index)}`,
                kind: 'part_of',
                from: item(from),
                to: item(to),
                ...act,
                ended: null,
              },
            ]
          : []
      ),
      ...(has(facts.unreadLink, id)
        ? [{ type: 'degraded' as const, reason: 'link_unreadable' as const, linkId: 'x' }]
        : []),
    ],
    getItemMerge: async id =>
      has(facts.unreadMerge, id)
        ? { type: 'degraded', reason: 'merge_unreadable', itemId: id }
        : has(facts.merged, id)
          ? {
              change: 'https://example.com/pull/1',
              commit: null,
              at: act.at,
              recordedAt: act.at,
              via: 'run',
              fromRun: null,
            }
          : null,
    getHoldingItemEnd: async id =>
      has(facts.unreadEnd, id)
        ? { type: 'degraded', reason: 'end_unreadable', endId: 'x' }
        : has(facts.ended, id)
          ? { kind: 'ended', id: 'end', reason: 'dropped', ...act }
          : null,
    listItemStarts: async () => [],
  };
}

describe('readLanded', () => {
  const order: [string, string][] = [
    ['a', 'order'],
    ['b', 'order'],
  ];
  const cases: [string, string, Facts, Awaited<ReturnType<typeof readLanded>>][] = [
    ['an open item', 'a', {}, { state: 'open', why: 'a is open' }],
    ['a merged item', 'a', { merged: ['a'] }, { state: 'landed', why: 'a has landed' }],
    [
      'a merge and an end',
      'a',
      { merged: ['a'], ended: ['a'] },
      { state: 'landed', why: 'a has landed' },
    ],
    ['an ended item', 'a', { ended: ['a'] }, { state: 'cannot', why: 'a ended without a merge' }],
    [
      'every part merged',
      'order',
      { parts: order, merged: ['a', 'b'] },
      { state: 'landed', why: 'every part of order has landed' },
    ],
    [
      'a part open',
      'order',
      { parts: order, merged: ['a'] },
      { state: 'open', why: 'order is open: its part b is open' },
    ],
    [
      'both parts open',
      'order',
      { parts: order },
      {
        state: 'open',
        why: 'order is open: 2 of its parts are, and a is open',
      },
    ],
    [
      'a part ended',
      'order',
      { parts: order, merged: ['a'], ended: ['b'] },
      { state: 'cannot', why: 'order cannot land: its part b ended without a merge' },
    ],
    [
      'an operator ended the order, its parts open',
      'order',
      { parts: order, ended: ['order'] },
      {
        state: 'open',
        why: 'order is open: 2 of its parts are, and a is open',
      },
    ],
    [
      'the order has its own merge',
      'order',
      { parts: order, merged: ['order'], ended: ['b'] },
      { state: 'landed', why: 'order has landed' },
    ],
    [
      'a part ended in a nested order',
      'top',
      { parts: [['order', 'top'], ...order], ended: ['a'] },
      {
        state: 'cannot',
        why: 'top cannot land: its part order cannot land: its part a ended without a merge',
      },
    ],
    [
      'an unreadable merge',
      'a',
      { unreadMerge: ['a'], ended: ['a'] },
      { state: 'unknown', why: 'the merge recorded on a could not be read' },
    ],
    [
      'an unreadable end',
      'a',
      { unreadEnd: ['a'] },
      { state: 'unknown', why: 'the end recorded on a could not be read' },
    ],
    [
      'an unreadable link',
      'order',
      { parts: order, merged: ['a', 'b'], unreadLink: ['order'] },
      { state: 'unknown', why: 'the link recorded on order could not be read' },
    ],
    [
      'a part that does not read',
      'order',
      { parts: order, merged: ['a'], unreadMerge: ['b'] },
      {
        state: 'unknown',
        why: 'whether order has landed is unknown: the merge recorded on b could not be read',
      },
    ],
  ];
  for (const [name, key, facts, expected] of cases)
    test(name, async () => {
      expect(await readLanded(storeOf(facts), item(key))).toEqual(expected);
    });
});

describe('readItemCondition', () => {
  /** The one order each part here has; the walk to any depth is the store's. */
  const orderOf = (facts: Facts, id: string) =>
    (facts.parts ?? []).flatMap(([part, order]) => (`id-${part}` === id ? [`id-${order}`] : []))[0];
  /** Judge `held` waiting for `awaited`, beside `others`, each `[held, awaited]`. */
  const judge = (
    facts: Facts,
    [held, awaited]: [string, string],
    others: [string, string][] = []
  ) =>
    readItemCondition(
      storeOf(facts),
      async id =>
        [[held, awaited] as const, ...others]
          .filter(([on]) => id === `id-${on}` || orderOf(facts, id) === `id-${on}`)
          .map(([on, until]) => ({ held: item(on), awaited: item(until) })),
      item(awaited)
    );

  test('an open item is not yet, a merged one is met, an ended one cannot be', async () => {
    expect(await judge({}, ['a', 'b'])).toEqual({
      answer: 'not_yet',
      why: 'b is open',
      loop: false,
    });
    expect(await judge({ merged: ['b'] }, ['a', 'b'])).toMatchObject({ answer: 'met' });
    expect(await judge({ ended: ['b'] }, ['a', 'b'])).toMatchObject({
      answer: 'cannot',
      loop: false,
    });
    expect(await judge({ unreadMerge: ['b'] }, ['a', 'b'])).toMatchObject({ answer: 'not_yet' });
  });

  const loops: [string, Facts, [string, string], [string, string][], string][] = [
    ['two items', {}, ['a', 'b'], [['b', 'a']], 'b waits for a, which waits for b'],
    [
      'a third item',
      {},
      ['a', 'b'],
      [
        ['b', 'c'],
        ['c', 'a'],
      ],
      'b waits for c, which waits for a, which waits for b',
    ],
    [
      'an order and its own part',
      { parts: [['m', 'o']] },
      ['o', 'm'],
      [],
      'm waits, as part of o, for m',
    ],
    [
      'a part and its own order',
      { parts: [['m', 'o']] },
      ['m', 'o'],
      [],
      'o waits for its part m, which waits for o',
    ],
    [
      'an order held for an item that waits for its part',
      { parts: [['m', 'o']] },
      ['o', 'x'],
      [['x', 'm']],
      'x waits for m, which waits, as part of o, for x',
    ],
    [
      'links that form a cycle',
      {
        parts: [
          ['o', 'q'],
          ['q', 'o'],
        ],
      },
      ['a', 'o'],
      [],
      'o waits for its part q, which waits for its part o',
    ],
  ];
  for (const [name, facts, condition, others, why] of loops)
    test(`a loop through ${name} can never be met, and names the chain`, async () => {
      expect(await judge(facts, condition, others)).toEqual({ answer: 'cannot', why, loop: true });
    });

  test('what has landed, or may have, closes no loop', async () => {
    const through: [string, string][] = [
      ['b', 'c'],
      ['c', 'a'],
    ];
    expect(await judge({ merged: ['c'] }, ['a', 'b'], through)).toMatchObject({
      answer: 'not_yet',
    });
    expect(await judge({ unreadMerge: ['c'] }, ['a', 'b'], through)).toMatchObject({
      answer: 'not_yet',
    });
  });

  test('two waits that share an item are no loop', async () => {
    expect(
      await judge(
        {},
        ['a', 'b'],
        [
          ['a', 'c'],
          ['b', 'd'],
          ['c', 'd'],
        ]
      )
    ).toMatchObject({ answer: 'not_yet' });
  });
});
