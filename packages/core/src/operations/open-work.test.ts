import { expect, test, mock } from 'bun:test';
import type { ItemEnd } from '@archon/workflows/schemas/item-end';
import type { OpenRunCandidate } from '@archon/workflows/run-list';
import { mockWorkflowRun } from '../test/mocks/workflow-run';
import { openRuns } from './open-work';

const end: ItemEnd = {
  kind: 'ended',
  id: 'end',
  reason: 'Done elsewhere.',
  at: new Date().toISOString(),
  via: 'cli',
  by: { declared: 'operator' },
  byProof: 'declared',
  fromRun: null,
};
const candidate = (id: string, over: Partial<OpenRunCandidate> = {}): OpenRunCandidate => ({
  position: { startedAt: '2026-12-01 10:00:00', id },
  itemId: null,
  parentRunId: null,
  itemHasEnd: false,
  ...over,
});
const root = (id: string, item_id: string) => ({
  ...mockWorkflowRun,
  id,
  status: 'completed' as const,
  item_id,
  parent_run_id: null,
});
const idsOf = async (
  store: Parameters<typeof openRuns>[0],
  limit = Number.POSITIVE_INFINITY
): Promise<string[]> => {
  const ids: string[] = [];
  for await (const { id } of openRuns(store, {})) {
    ids.push(id);
    if (ids.length === limit) break;
  }
  return ids;
};

test('open runs read each parent and item once within one listing', async () => {
  const siblings = Array.from({ length: 200 }, (_, index) =>
    candidate(`child-${String(index)}`, { parentRunId: 'parent' })
  );
  const store = {
    listOpenRunCandidates: async () => [
      ...siblings,
      candidate('never-ended', { itemId: 'open-item' }),
      candidate('reopened', { itemId: 'reopened-item', itemHasEnd: true }),
    ],
    getWorkflowRunForAttention: mock(async () => root('parent', 'item')),
    getHoldingItemEnd: mock(
      async (id: string): Promise<ItemEnd | null> => (id === 'item' ? end : null)
    ),
    listItemStarts: mock(async () => []),
  };
  expect(await idsOf(store)).toEqual(['never-ended', 'reopened']);
  expect(store.getWorkflowRunForAttention).toHaveBeenCalledTimes(1);
  // Nothing is asked about an item that was never ended.
  expect(store.getHoldingItemEnd.mock.calls.map(([id]) => id)).toEqual(['item', 'reopened-item']);

  // The next listing sees the reopen, and one that stops early checks no more than it needs.
  store.getHoldingItemEnd.mockClear();
  store.getHoldingItemEnd.mockResolvedValue(null);
  expect(await idsOf(store, 2)).toEqual(['child-0', 'child-1']);
  expect(store.getHoldingItemEnd.mock.calls).toEqual([['item']]);
});

test("open runs hide a sub-run on its root's item's end, not the item it records itself", async () => {
  const endedItems = new Set(['root-item']);
  const store = {
    listOpenRunCandidates: async () => [
      candidate('child', { itemId: 'child-item', parentRunId: 'root' }),
    ],
    getWorkflowRunForAttention: async () => root('root', 'root-item'),
    getHoldingItemEnd: async (id: string) => (endedItems.has(id) ? end : null),
    listItemStarts: async () => [],
  };
  expect(await idsOf(store)).toEqual([]);
  // An end on an item the child recorded itself does not reach it: its root's item does.
  endedItems.clear();
  endedItems.add('child-item');
  expect(await idsOf(store)).toEqual(['child']);
});

test('open runs propagate an ancestor query failure', async () => {
  // Matching prose must not turn a store failure into structural-corruption containment.
  const failure = new Error('Unreadable workflow run ancestry at parent');
  await expect(
    idsOf({
      listOpenRunCandidates: async () => [candidate('child', { parentRunId: 'parent' })],
      getWorkflowRunForAttention: async () => {
        throw failure;
      },
      getHoldingItemEnd: async () => null,
      listItemStarts: async () => [],
    })
  ).rejects.toBe(failure);
});
