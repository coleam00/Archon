import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import {
  ITEM_WINDOW_MAX_LIMIT,
  ItemWindowQueryError,
  readItemWindow,
  type ItemWindowQuery,
  type ItemWindowSource,
} from './item-window';
import { reportItemMetrics } from './item-metrics';
import { ITEM_STANDING_STATES } from './item-standing';
import { liveSourceRoots } from './workflow-source';
import type { ItemLink } from './schemas/item-link';
import type { ItemMetricResult } from './schemas/item-metric';
import type { WorkflowItem, WorkflowRun } from './schemas/workflow-run';

const track = trackTempRoots();
const PROJECT = 'acme/web';
const defaultItems: WorkflowItem[] = ['a', 'b', 'c'].map(key => ({
  id: `item-${key}`,
  projectKey: PROJECT,
  key,
}));

function run(id: string, itemId: string, workflow: string, startedAt: string): WorkflowRun {
  return {
    origin: null,
    id,
    workflow_name: workflow,
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'completed',
    outcome: null,
    completed_outcome: workflow === 'build' ? 'built' : 'approved',
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(startedAt),
    completed_at: new Date(startedAt),
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: itemId,
  };
}

// The window is November. Item a and c have runs in it; b only before it. Every item's
// runs are listed in start order, including the one before the window.
const defaultRuns = new Map<string, WorkflowRun[]>([
  [
    'item-a',
    [
      run('a1', 'item-a', 'build', '2026-10-20T00:00:00.000Z'),
      run('a2', 'item-a', 'review', '2026-11-02T00:00:00.000Z'),
    ],
  ],
  ['item-b', [run('b1', 'item-b', 'build', '2026-10-05T00:00:00.000Z')]],
  [
    'item-c',
    [
      run('c1', 'item-c', 'build', '2026-11-03T00:00:00.000Z'),
      run('c2', 'item-c', 'review', '2026-12-02T00:00:00.000Z'),
    ],
  ],
]);

interface World {
  unreadable?: string[];
  statuses?: Record<string, WorkflowRun['status']>;
  queuedOn?: string[];
  mergedIds?: string[];
  /**
   * Item ids the engine recorded a stop for: the attention queue's `stopped` item, which
   * carries `failed` when the item's last run failed.
   */
  stoppedOn?: string[];
  /** Metadata by run id, in place of the run's own. */
  metadata?: Record<string, Record<string, unknown>>;
  /** Items and runs in place of the module's. */
  items?: WorkflowItem[];
  runsByItem?: Map<string, WorkflowRun[]>;
  links?: ItemLink[];
  /** Counts `getItemRuns` reads by item key, when given. */
  runReads?: Map<string, number>;
}

function source(world: World = {}): ItemWindowSource {
  const {
    unreadable = [],
    statuses = {},
    queuedOn = [],
    mergedIds = [],
    stoppedOn = [],
    metadata = {},
    items = defaultItems,
    runsByItem = defaultRuns,
    links = [],
    runReads,
  } = world;
  return {
    branchOf: async () => null,
    itemsWithoutRun: async () =>
      items
        .filter(item => stoppedOn.includes(item.id))
        .map(item => {
          const last = (runsByItem.get(item.id) ?? []).at(-1);
          const failed = last !== undefined && (statuses[last.id] ?? last.status) === 'failed';
          return {
            kind: 'stopped' as const,
            ref: `stopped-${item.id}`,
            project: null,
            item,
            priority: false,
            revision: 1,
            labels: {},
            pausedAt: null,
            stoppedIn: {
              runId: last?.id ?? 'none',
              workflow: last?.workflow_name ?? 'none',
              outcome: last?.completed_outcome ?? null,
            },
            summary: null,
            restart: 'record' as const,
            ...(failed ? { failed: { error: null, resumeRefusal: null } } : {}),
          };
        }),
    store: {
      listItemsInWindow: async query =>
        items
          .filter(item => query.afterItemId === null || item.id > query.afterItemId)
          .filter(item =>
            (runsByItem.get(item.id) ?? []).some(
              row => row.started_at >= query.since && row.started_at < query.until
            )
          )
          .slice(0, query.limit),
      getItemRuns: async (_project, key) => {
        runReads?.set(key, (runReads.get(key) ?? 0) + 1);
        const item = items.find(entry => entry.key === key);
        if (!item) return null;
        const runs = (runsByItem.get(item.id) ?? [])
          .map(row => ({
            ...row,
            status: statuses[row.id] ?? row.status,
            metadata: metadata[row.id] ?? row.metadata,
          }))
          .map(row =>
            unreadable.includes(row.id)
              ? ({ type: 'degraded', reason: 'run_unreadable', runId: row.id } as const)
              : row
          );
        return { item, runs, descendantIds: [] };
      },
      listAttentionClaims: async () => new Map(),
      listEventsForRuns: async () => new Map(),
      listUsageHistories: async () => new Map(),
      getWorkflowRunsByIds: async () => [],
      findChildRuns: async () => [],
      listAttentionQueueRows: async () => [],
      getWorkflowRun: async () => null,
      getWorkflowRunForAttention: async () => null,
      getProjectIdentity: async () => null,
      getProjectByKey: async () => null,
      getItem: async () => null,
      listItemRulings: async () => [],
      getItemMerge: async itemId =>
        mergedIds.includes(itemId)
          ? { type: 'degraded', reason: 'merge_unreadable', itemId }
          : null,
      listItemPullRequests: async () => new Map(),
      getItemLanding: async () => null,
      getItemRunConfig: async () => null,
      getItemPriority: async () => null,
      getHoldingItemEnd: async () => null,
      listItemLinks: async itemId =>
        links.filter(link => link.from.id === itemId || link.to.id === itemId),
      listItemAsks: async () => [],
      listOpenItemWaits: async () => [],
      listQueuedItemStarts: async itemId =>
        queuedOn.includes(itemId)
          ? [
              {
                requestId: `start-${itemId}`,
                workflow: 'review',
                role: 'step',
                resource: 'review',
                hostId: 'host',
                queuedAt: '2026-11-04T00:00:00.000Z',
                ahead: 0,
                blockedBy: null,
              },
            ]
          : [],
      listSkippedItemStarts: async () => [],
      listWithdrawnItemStarts: async () => [],
      readItemStartLimits: async () => ({ limits: [], countedUnder: {} }),
      listHolds: async () => ({ holds: [], allows: [] }),
      listResourceSlots: async () => [],
      holdsKeeping: async () => [],
      getRunLimit: async () => null,
      listItemsLimitedStarts: async () => [],
      listHeldItemStarts: async () => [],
      listAllHeldItemStarts: async () => [],
      listPreparingStarts: async () => [],
      getResourceStartRequest: async () => null,
      getStartReceipt: async () => null,
    },
  };
}

const NOVEMBER = { since: '2026-11-01T00:00:00Z', until: '2026-12-01T00:00:00Z' };

describe('reading items over a window', () => {
  test('lists each run with its recorded totals and reads no node events for them', async () => {
    const scoped = source();
    const asked = new Set<string>();
    scoped.store.listEventsForRuns = async (_ids, types) => {
      for (const type of types) asked.add(type);
      return new Map();
    };
    scoped.store.listUsageHistories = async (_ids, types) => {
      for (const type of types) asked.add(type);
      return new Map();
    };
    const page = await readItemWindow(scoped, PROJECT, NOVEMBER);
    expect(page.items[0].runs[0].spend).toEqual({
      usd: null,
      inputTokens: null,
      outputTokens: null,
    });
    expect([...asked].filter(type => type.startsWith('node_'))).toEqual([]);
  });

  test('returns exactly the items with a run in the window, each with all its runs in start order', async () => {
    const page = await readItemWindow(source(), PROJECT, NOVEMBER);
    expect(page.window).toEqual({
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-12-01T00:00:00.000Z',
    });
    expect(
      page.items.map(read => [
        read.item.key,
        read.runs.map(row => [row.id, row.workflow, row.outcome]),
      ])
    ).toEqual([
      [
        'a',
        [
          ['a1', 'build', 'built'],
          ['a2', 'review', 'approved'],
        ],
      ],
      [
        'c',
        [
          ['c1', 'build', 'built'],
          ['c2', 'review', 'approved'],
        ],
      ],
    ]);
    expect(page.next).toBeNull();
  });

  test('a page past the limit returns a cursor, and following it returns the rest once', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    const keys: string[] = [];
    let page = await readItemWindow(source(), PROJECT, { ...wide, limit: 1 });
    keys.push(...page.items.map(read => read.item.key));
    let pages = 1;
    while (page.next !== null) {
      page = await readItemWindow(source(), PROJECT, { after: page.next, limit: 1 });
      keys.push(...page.items.map(read => read.item.key));
      pages += 1;
    }
    expect(keys).toEqual(['a', 'b', 'c']);
    expect(pages).toBe(3);
  });

  test('each item says where it stands, and states keeps the ones asked for', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    // a: its first run still runs after a later one ended. b: its only run failed.
    // c: every run ended, and a start waits for admission.
    const moving = (): ItemWindowSource =>
      source({
        statuses: { a1: 'running', b1: 'failed' },
        queuedOn: ['item-c'],
        stoppedOn: ['item-b'],
      });
    const all = await readItemWindow(moving(), PROJECT, wide);
    expect(all.items.map(read => [read.item.key, read.standing])).toEqual([
      ['a', { runId: 'a1', state: 'running', pack: null }],
      ['b', { runId: 'b1', state: 'failed', pack: null }],
      ['c', { runId: 'c2', state: 'queued', pack: null }],
    ]);
    // An item the engine recorded a stop for is stopped, not done. A recorded merge with no
    // stop listed is done, whatever the last run did.
    const ended = (): ItemWindowSource =>
      source({
        statuses: { b1: 'failed' },
        mergedIds: ['item-b', 'item-c'],
        stoppedOn: ['item-a'],
      });
    const rested = await readItemWindow(ended(), PROJECT, wide);
    expect(rested.items.map(read => [read.item.key, read.standing])).toEqual([
      ['a', { runId: 'a2', state: 'stopped', pack: null }],
      ['b', { runId: 'b1', state: 'done', pack: null }],
      ['c', { runId: 'c2', state: 'done', pack: null }],
    ]);

    // The filter holds across pages, most recently active first: c's last run ended after b's.
    const keys = async (states: ('done' | 'stopped')[]): Promise<string[]> => {
      const found: string[] = [];
      let page = await readItemWindow(ended(), PROJECT, { ...wide, states, limit: 1 });
      for (;;) {
        found.push(...page.items.map(read => read.item.key));
        if (page.next === null) return found;
        page = await readItemWindow(ended(), PROJECT, { after: page.next, states, limit: 1 });
      }
    };
    expect(await keys(['stopped'])).toEqual(['a']);
    expect(await keys(['done'])).toEqual(['c', 'b']);
    // The totals count the whole window, whatever the page holds.
    const first = await readItemWindow(ended(), PROJECT, { ...wide, states: ['done'], limit: 1 });
    expect(first.totals).toMatchObject({ done: 2, stopped: 1, running: 0 });
    // No run here recorded a pack, so no item is a pack's.
    const ofPack = await readItemWindow(source(), PROJECT, { ...wide, pack: 'flow' });
    expect([ofPack.items, ofPack.totals?.done]).toEqual([[], 0]);
  });

  test('the pack filter keeps an item whose standing run recorded the pack key alone', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    // a stands at a2, which an older build dispatched with the pack key alone. b and c
    // recorded no pack. (The fallback to an item's other runs is itemStanding's own test.)
    const world: World = {
      mergedIds: ['item-a', 'item-c'],
      metadata: { a2: { dispatch: { base_branch: 'dev', pack: 'flow' } } },
    };
    const page = await readItemWindow(source(world), PROJECT, { ...wide, pack: 'flow' });
    expect(page.items.map(read => [read.item.key, read.standing.pack])).toEqual([['a', 'flow']]);
    expect(page.totals?.done).toBe(1);
  });

  test('an item stands by the items linked to it: done by its parts, waiting on what it depends on', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    type Link = [from: string, to: string, kind?: 'part_of' | 'depends_on' | 'ended'];
    const states = async (
      keys: string[],
      links: Link[],
      merged: string[],
      queuedOn: string[] = []
    ): Promise<[string, string][]> => {
      const items = keys.map(key => ({ id: `item-${key}`, projectKey: PROJECT, key }));
      const byKey = (key: string): WorkflowItem =>
        items.find(item => item.key === key) as WorkflowItem;
      const act = {
        at: '2026-11-01T00:00:00.000Z',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      };
      const itemLinks: ItemLink[] = links.map(([from, to, kind = 'part_of'], index) => ({
        id: `link-${String(index)}`,
        kind: kind === 'ended' ? 'part_of' : kind,
        from: byKey(from),
        to: byKey(to),
        ...act,
        ended: kind === 'ended' ? act : null,
      }));
      const hasParts = (id: string): boolean =>
        itemLinks.some(link => link.kind === 'part_of' && link.ended === null && link.to.id === id);
      const read = source({
        items,
        // Each item's one run ended with an outcome, nothing followed, and the engine
        // recorded the stop. Attention does not list that quiet stop on an item with parts
        // (`goesOnElsewhere`), nor on a merged one (`isItemDone`).
        stoppedOn: items
          .filter(item => !hasParts(item.id) && !merged.includes(item.key))
          .map(item => item.id),
        runsByItem: new Map(
          items.map(item => [
            item.id,
            [run(`${item.key}1`, item.id, 'build', '2026-11-02T00:00:00.000Z')],
          ])
        ),
        mergedIds: merged.map(key => `item-${key}`),
        queuedOn: queuedOn.map(key => `item-${key}`),
        links: itemLinks,
      });
      return (await readItemWindow(read, PROJECT, wide)).items.map(item => [
        item.item.key,
        item.standing.state,
      ]);
    };
    const split: Link[] = [
      ['x', 'p'],
      ['y', 'p'],
    ];
    // p was split into x and y, both merged; x has a later start queued, and is still merged.
    expect(await states(['p', 'x', 'y'], split, ['x', 'y'], ['x'])).toEqual([
      ['p', 'done'],
      ['x', 'queued'],
      ['y', 'done'],
    ]);
    // y is not merged, so p is not done; its work goes on in y, so it needs no decision.
    expect(await states(['p', 'x', 'y'], split, ['x'])).toEqual([
      ['p', 'resting'],
      ['x', 'done'],
      ['y', 'stopped'],
    ]);
    // An ended link joins no part: y's no longer counts against p.
    expect(
      await states(
        ['p', 'x', 'y'],
        [
          ['x', 'p'],
          ['y', 'p', 'ended'],
        ],
        ['x']
      )
    ).toEqual([
      ['p', 'done'],
      ['x', 'done'],
      ['y', 'stopped'],
    ]);
    // A part is not done by its merged parent, and an item is not done by an item that
    // depends on it.
    expect(await states(['p', 'x'], [['x', 'p']], ['p'])).toEqual([
      ['p', 'done'],
      ['x', 'stopped'],
    ]);
    expect(await states(['p', 'x'], [['x', 'p', 'depends_on']], ['x'])).toEqual([
      ['p', 'stopped'],
      ['x', 'done'],
    ]);
    // x depends on p: while p is not done x waits for it, and once p merged x's stop is its own.
    expect(await states(['p', 'x'], [['x', 'p', 'depends_on']], [])).toEqual([
      ['p', 'stopped'],
      ['x', 'waiting'],
    ]);
    expect(await states(['p', 'x'], [['x', 'p', 'depends_on']], ['p'])).toEqual([
      ['p', 'done'],
      ['x', 'stopped'],
    ]);
    // A part split again is done by its own parts, and so is the item it is part of.
    expect(
      await states(
        ['p', 'x', 'z'],
        [
          ['z', 'x'],
          ['x', 'p'],
        ],
        ['z']
      )
    ).toEqual([
      ['p', 'done'],
      ['x', 'done'],
      ['z', 'done'],
    ]);
    // Two items part of each other: the read ends, neither is done, and both rest.
    expect(
      await states(
        ['a', 'b'],
        [
          ['a', 'b'],
          ['b', 'a'],
        ],
        []
      )
    ).toEqual([
      ['a', 'resting'],
      ['b', 'resting'],
    ]);
    // One window read shares what it learned of linked items across them, but never an
    // answer a cycle cut (#286). Placing t meets d inside the cycle t, d and finds it not
    // done; placed on its own for u, d is done through t, whose part m merged, so u's wait
    // is over.
    const [t, d, m, u] = ['t', 'd', 'm', 'u'];
    const cycleRead = await states(
      [t, d, m, u],
      [
        [t, d, 'depends_on'],
        [t, d],
        [m, t],
        [u, d, 'depends_on'],
      ],
      [m]
    );
    expect(cycleRead.find(([key]) => key === u)).toEqual([u, 'stopped']);
  });

  test('an item whose runs cannot all be read is reported as degraded, and the rest of it reads', async () => {
    const page = await readItemWindow(source({ unreadable: ['a1'] }), PROJECT, NOVEMBER);
    const a = page.items.find(read => read.item.key === 'a');
    expect(a?.runs.map(row => row.id)).toEqual(['a2']);
    expect(a?.degraded).toEqual([{ type: 'degraded', reason: 'run_unreadable', runId: 'a1' }]);
  });

  test('all answers every item at once, in the order and with the totals its pages give', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    // b, d and f end at the same moment, so their order is the tie-break on item id.
    const ends: Record<string, string> = {
      a: '2026-11-05',
      b: '2026-11-09',
      c: '2026-11-02',
      d: '2026-11-09',
      e: '2026-11-07',
      f: '2026-11-09',
    };
    const keys = Object.keys(ends);
    const flow = { dispatch: { base_branch: 'dev', pack: 'flow' } };
    const world = (): ItemWindowSource =>
      source({
        items: keys.map(key => ({ id: `item-${key}`, projectKey: PROJECT, key })),
        runsByItem: new Map(
          keys.map(key => [
            `item-${key}`,
            [run(`${key}1`, `item-${key}`, 'build', `${ends[key]}T00:00:00.000Z`)],
          ])
        ),
        statuses: { a1: 'running', e1: 'failed' },
        mergedIds: ['item-b', 'item-c', 'item-d'],
        metadata: { b1: flow, e1: flow, f1: flow },
      });
    const paged = async (query: ItemWindowQuery) => {
      let page = await readItemWindow(world(), PROJECT, { ...wide, ...query, limit: 1 });
      const { totals } = page;
      const items = [...page.items];
      while (page.next !== null) {
        page = await readItemWindow(world(), PROJECT, { ...query, after: page.next, limit: 1 });
        items.push(...page.items);
      }
      return { items, totals };
    };
    const queries: ItemWindowQuery[] = [
      { states: ITEM_STANDING_STATES },
      { states: ['done', 'failed'] },
      { pack: 'flow' },
      {},
    ];
    for (const query of queries) {
      const whole = await readItemWindow(world(), PROJECT, { ...wide, ...query, all: true });
      expect(whole.next).toBeNull();
      expect({ items: whole.items, totals: whole.totals }).toEqual(await paged(query));
    }
    const every = await readItemWindow(world(), PROJECT, {
      ...wide,
      states: ITEM_STANDING_STATES,
      all: true,
    });
    expect(every.items.map(read => read.item.key)).toEqual(['b', 'd', 'f', 'e', 'a', 'c']);
    const ofFlow = await readItemWindow(world(), PROJECT, { ...wide, pack: 'flow', all: true });
    expect(ofFlow.items.map(read => read.item.key)).toEqual(['b', 'f', 'e']);
  });

  test('an all read reads each item once, however many storage chunks the window spans or links reach it', async () => {
    const wide = { since: '2026-10-01T00:00:00Z', until: '2027-01-01T00:00:00Z' };
    // Past two chunks of the store's listing, so placing per chunk or per page would show.
    const count = 2 * ITEM_WINDOW_MAX_LIMIT + 1;
    const items = Array.from({ length: count }, (_, i) => ({
      id: `item-${String(i).padStart(4, '0')}`,
      projectKey: PROJECT,
      key: `k${String(i)}`,
    }));
    const runsByItem = new Map(
      items.map((item, i) => [
        item.id,
        [
          run(
            `r${String(i)}`,
            item.id,
            'build',
            `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T00:00:00.000Z`
          ),
        ],
      ])
    );
    // Items that are rows of the window and also placed as linked items: k1 is what k0
    // depends on, and k2 is a part of the work order k3.
    const act = {
      at: '2026-11-01T00:00:00.000Z',
      via: 'cli',
      by: null,
      byProof: null,
      fromRun: null,
    } as const;
    const links: ItemLink[] = [
      { id: 'dep', kind: 'depends_on', from: items[0], to: items[1], ...act, ended: null },
      { id: 'part', kind: 'part_of', from: items[2], to: items[3], ...act, ended: null },
    ];
    const reads = async (query: ItemWindowQuery) => {
      const runReads = new Map<string, number>();
      const answer = await readItemWindow(
        source({
          items,
          runsByItem,
          links,
          statuses: { r1: 'failed' },
          stoppedOn: ['item-0001'],
          runReads,
        }),
        PROJECT,
        // A later page's cursor carries its window.
        { ...(query.after === undefined ? wide : {}), ...query }
      );
      return { answer, runReads };
    };
    for (const query of [{ states: ITEM_STANDING_STATES }, { pack: 'flow' }]) {
      const { answer, runReads } = await reads({ ...query, all: true });
      expect(answer.next).toBeNull();
      expect([...runReads.values()].every(n => n === 1)).toBe(true);
      expect(runReads.size).toBe(count);
    }
    // Sharing the reads leaves where the linked items stand, and the order, as pages give them.
    const { answer: whole } = await reads({ states: ITEM_STANDING_STATES, all: true });
    const standing = (key: string) =>
      whole.items.find(read => read.item.key === key)?.standing.state;
    expect(['k0', 'k1', 'k2', 'k3'].map(standing)).toEqual([
      'waiting',
      'failed',
      'resting',
      'resting',
    ]);
    const paged: string[] = [];
    for (let page = await reads({ states: ITEM_STANDING_STATES, limit: 100 }); ; ) {
      paged.push(...page.answer.items.map(read => read.item.key));
      if (page.answer.next === null) break;
      page = await reads({ states: ITEM_STANDING_STATES, after: page.answer.next, limit: 100 });
    }
    expect(whole.items.map(read => read.item.key)).toEqual(paged);
    // A filtered page still places the whole window, once, as it did before `all`: the page's
    // own items are read from their placement.
    const { answer, runReads } = await reads({ states: ITEM_STANDING_STATES, limit: 100 });
    expect(answer.items).toHaveLength(100);
    expect([runReads.size, [...runReads.values()].every(n => n === 1)]).toEqual([count, true]);
  });

  test('all is refused with a cursor or a limit', async () => {
    const first = await readItemWindow(source(), PROJECT, { ...NOVEMBER, limit: 1 });
    await expect(
      readItemWindow(source(), PROJECT, { after: first.next ?? '', all: true })
    ).rejects.toThrow(ItemWindowQueryError);
    await expect(
      readItemWindow(source(), PROJECT, { ...NOVEMBER, limit: 5, all: true })
    ).rejects.toThrow(ItemWindowQueryError);
  });

  test('a cursor for another project, or a window beside a cursor, is refused', async () => {
    const first = await readItemWindow(source(), PROJECT, { ...NOVEMBER, limit: 1 });
    const next = first.next ?? '';
    expect(next).not.toBe('');
    await expect(readItemWindow(source(), 'other/repo', { after: next })).rejects.toThrow(
      ItemWindowQueryError
    );
    await expect(readItemWindow(source(), PROJECT, { after: next, since: '7d' })).rejects.toThrow(
      ItemWindowQueryError
    );
    await expect(readItemWindow(source(), PROJECT, { after: 'not-a-cursor' })).rejects.toThrow(
      ItemWindowQueryError
    );
  });
});

test('item metrics read a window of many items once, and no start receipt', async () => {
  const items = Array.from({ length: ITEM_WINDOW_MAX_LIMIT + 5 }, (_, i) => ({
    id: `item-${String(i).padStart(3, '0')}`,
    projectKey: PROJECT,
    key: String(i),
  }));
  const started = {
    resource_start: { receiptId: '11111111-1111-4111-8111-111111111111', bindingId: 'on-end' },
  };
  const many = source({
    items,
    runsByItem: new Map(
      items.map(item => [item.id, [run(item.key, item.id, 'build', '2026-11-02T00:00:00.000Z')]])
    ),
    metadata: Object.fromEntries(items.map(item => [item.key, started])),
    unreadable: ['3'],
  });
  const reads = { queue: 0, receipts: 0 };
  const { listAttentionQueueRows } = many.store;
  many.store.listAttentionQueueRows = async (...args) => {
    reads.queue += 1;
    return listAttentionQueueRows(...args);
  };
  many.store.getStartReceipt = async () => {
    reads.receipts += 1;
    return null;
  };
  const report = await reportItemMetrics(
    many,
    liveSourceRoots(null, { load_default_workflows: false, load_default_commands: false }),
    PROJECT,
    NOVEMBER
  );
  expect([report.items, report.degraded_items]).toEqual([items.length, ['3']]);
  expect(reads).toEqual({ queue: 1, receipts: 0 });
});

test("a pack's item metrics read its own runs the same in the project and installed", async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-item-metrics-')));
  const write = async (path: string, content: unknown): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(content));
  };
  const pluginsDir = join(root, 'plugins');
  const id = 'acme/packs/kit';
  const commit = 'a'.repeat(40);
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'kit',
    description: 'fixture pack',
    // Published under another name than the workflow's `name:`, which is `review`.
    entrypoints: { check: 'review/review.yaml' },
  };
  const installedCopy = packTreePath(pluginsDir, id, commit);
  await write(join(installedCopy, 'archon-plugin.json'), manifest);
  await write(receiptPath(pluginsDir, id), {
    schemaVersion: 1,
    id,
    manifest,
    commit,
    installedAt: new Date(0).toISOString(),
  });
  const project = join(root, 'project');
  // The project folder has another name than the plugin, so neither copy can pass on the other's run.
  for (const copy of [join(project, '.archon', 'workflows', 'local-kit'), installedCopy])
    await write(join(copy, '.shared', 'item-metrics.json'), {
      metrics: [
        {
          name: 'kit.reviews',
          op: 'count',
          of: 'runs',
          runs: { workflow: ['review'] },
          group_by: 'first_run.workflow',
        },
      ],
    });

  const dispatched = (pack: string) => ({
    dispatch: { base_branch: 'dev', pack, pack_workflow: 'review' },
  });
  const report = await reportItemMetrics(
    source({
      // Item a has the project copy's run, item b the installed copy's.
      runsByItem: new Map([
        ['item-a', [run('a1', 'item-a', 'review', '2026-11-02T00:00:00.000Z')]],
        ['item-b', [run('b1', 'item-b', 'acme/kit:check', '2026-11-03T00:00:00.000Z')]],
      ]),
      metadata: { a1: dispatched('local-kit'), b1: dispatched('acme.kit') },
    }),
    {
      ...liveSourceRoots(project, { load_default_workflows: false, load_default_commands: false }),
      globalWorkflows: join(root, 'global'),
      installed: { kind: 'receipts', pluginsDir },
    },
    PROJECT,
    NOVEMBER
  );
  const metrics: ItemMetricResult[] = [
    {
      name: 'kit.reviews',
      op: 'count',
      value: 0.5,
      total: 1,
      n: 2,
      groups: [
        { group: 'review', op: 'count', value: 1, total: 1, n: 1 },
        { group: null, op: 'count', value: 0, total: 0, n: 1 },
      ],
    },
  ];
  expect(report.errors).toEqual([]);
  expect(report.packs).toEqual([
    { pack: 'local-kit', source: 'project', metrics },
    { pack: 'acme/kit', source: 'installed', metrics },
  ]);
});
