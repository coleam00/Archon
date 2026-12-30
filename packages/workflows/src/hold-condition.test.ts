/**
 * What an item having landed means, and when a wait for it can never be met: the facts are a
 * plain store in memory, so each case is only links, merges and ends.
 */
import { describe, expect, test } from 'bun:test';
import { readCondition, type WaitsFor, type PullRequestRead } from './hold-condition';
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
  /** `[item, pull request]` */
  changes?: [string, string][];
  /** What the reads of a pull request found, by its name. */
  reads?: Record<string, Partial<PullRequestRead>>;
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
    [
      'an ended item',
      'a',
      { ended: ['a'] },
      { state: 'cannot', why: 'a ended without a merge', ended: item('a') },
    ],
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
      {
        state: 'cannot',
        why: 'order cannot land: its part b ended without a merge',
        ended: item('b'),
      },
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
        ended: item('a'),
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

describe('readCondition', () => {
  /** The one order each part here has; the walk to any depth is the store's. */
  const orderOf = (facts: Facts, id: string) =>
    (facts.parts ?? []).flatMap(([part, order]) => (`id-${part}` === id ? [`id-${order}`] : []))[0];
  const unreadPullRequest: PullRequestRead = { url: null, state: null, failure: null, at: null };
  /** `#n` names a pull request, any other name an item. */
  const awaitedOf = (facts: Facts, name: string): WaitsFor =>
    name.startsWith('#')
      ? {
          kind: 'pull_request_merged',
          pullRequest: name,
          last: { ...unreadPullRequest, ...facts.reads?.[name] },
        }
      : { kind: 'item_landed', item: item(name) };
  /** Judge `held` waiting for `awaited`, beside `others`, each `[held, awaited]`. */
  const judge = (
    facts: Facts,
    [held, awaited]: [string, string],
    others: [string, string][] = []
  ) =>
    readCondition(
      {
        store: storeOf(facts),
        conditionsOn: async id =>
          [[held, awaited] as const, ...others]
            .filter(([on]) => id === `id-${on}` || orderOf(facts, id) === `id-${on}`)
            .map(([on, until]) => ({ held: item(on), awaited: awaitedOf(facts, until) })),
        itemsOfChange: async urls =>
          (facts.changes ?? []).flatMap(([key, url]) => (urls.includes(url) ? [item(key)] : [])),
        failedChangeReads: async () =>
          new Map(
            (facts.changes ?? []).flatMap(([key, change]) => {
              const failure = facts.reads?.[change]?.failure;
              return failure ? [[`id-${key}`, { change, failure }] as const] : [];
            })
          ),
      },
      awaitedOf(facts, awaited)
    );

  test('an open item is not yet, a merged one is met, an ended one cannot be', async () => {
    expect(await judge({}, ['a', 'b'])).toEqual({
      answer: 'not_yet',
      why: 'b is open',
      cause: null,
    });
    expect(await judge({ merged: ['b'] }, ['a', 'b'])).toMatchObject({ answer: 'met' });
    expect(await judge({ ended: ['b'] }, ['a', 'b'])).toMatchObject({
      answer: 'cannot',
      cause: { kind: 'item_ended', item: item('b') },
    });
    // The item to work on again is the part that ended, not the awaited order.
    expect(await judge({ parts: [['q', 'b']], ended: ['q'] }, ['a', 'b'])).toMatchObject({
      answer: 'cannot',
      cause: { kind: 'item_ended', item: item('q') },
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
    [
      'its own pull request',
      { changes: [['a', '#1']] },
      ['a', '#1'],
      [],
      'a waits for pull request #1, the change of a',
    ],
    [
      'the pull request of an item that waits for it, recorded under the URL the forge gives it',
      { changes: [['b', '#1']], reads: { '#1/files': { url: '#1', state: 'open' } } },
      ['a', '#1/files'],
      [['b', 'a']],
      'b waits for a, which waits for pull request #1/files, the change of b',
    ],
    [
      'the pull request of a part of the held order',
      { parts: [['m', 'o']], changes: [['m', '#1']] },
      ['o', '#1'],
      [],
      'm waits, as part of o, for pull request #1, the change of m',
    ],
    [
      'an item that waits for a pull request, whose item waits back',
      { changes: [['a', '#1']] },
      ['a', 'b'],
      [['b', '#1']],
      'b waits for pull request #1, the change of a, which waits for b',
    ],
  ];
  for (const [name, facts, condition, others, why] of loops)
    test(`a loop through ${name} can never be met, and names the chain`, async () => {
      expect(await judge(facts, condition, others)).toEqual({
        answer: 'cannot',
        why,
        cause: { kind: 'waits_on_each_other' },
      });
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

  const down = { kind: 'no_credential', message: 'no token' };
  const failing = (asks: boolean): Partial<PullRequestRead> => ({ failure: { ...down, asks } });
  const closed = { kind: 'pull_request_closed' };
  const unreadable = { kind: 'pull_request_unreadable', item: null };
  const pullRequests: [string, Partial<PullRequestRead>, Record<string, unknown>][] = [
    ['not read yet', {}, { answer: 'not_yet', cause: null }],
    ['open', { state: 'open' }, { answer: 'not_yet', cause: null }],
    ['merged', { state: 'merged' }, { answer: 'met', cause: null }],
    ['closed', { state: 'closed' }, { answer: 'cannot', cause: closed }],
    ['that never answered', failing(false), { answer: 'not_yet', cause: null }],
    ['whose reads keep failing', failing(true), { answer: 'not_yet', cause: unreadable }],
    [
      'closed, then unreadable for now',
      { state: 'closed', ...failing(false) },
      { answer: 'cannot', cause: closed },
    ],
    [
      'closed, whose reads keep failing',
      { state: 'closed', ...failing(true) },
      { answer: 'cannot', cause: unreadable },
    ],
    ['merged, then unreadable', { state: 'merged', ...failing(true) }, { answer: 'met' }],
  ];
  for (const [name, read, expected] of pullRequests)
    test(`a pull request ${name}`, async () => {
      const judged = await judge({ reads: { '#1': read } }, ['a', '#1']);
      expect(judged).toMatchObject(expected);
      if (read.failure && judged.answer !== 'met') expect(judged.why).toContain('no token');
    });

  test('a pull request that merged is met, also when its item waits back', async () => {
    const facts: Facts = { changes: [['a', '#1']], reads: { '#1': { state: 'merged' } } };
    expect(await judge(facts, ['a', '#1'])).toMatchObject({ answer: 'met' });
  });

  test('an awaited item, or a part of one, shows the read of its change that failed', async () => {
    const facts: Facts = { parts: [['q', 'b']], changes: [['q', '#1']] };
    expect(await judge({ ...facts, reads: { '#1': failing(true) } }, ['a', 'b'])).toEqual({
      answer: 'not_yet',
      why: 'b is open: its part q is open; the change of q, #1, could not be read: no token',
      cause: { kind: 'pull_request_unreadable', item: item('q') },
    });
    // A change that is no pull request lands by a recorded merge: nothing is there to repair.
    const failure = { kind: 'not_a_pull_request', message: 'an issue', asks: true };
    expect(await judge({ ...facts, reads: { '#1': { failure } } }, ['a', 'b'])).toMatchObject({
      cause: null,
    });
  });
});
