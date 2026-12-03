import { expect, test, mock } from 'bun:test';
import type { ItemEnd } from '@archon/workflows/schemas/item-end';
import { mockWorkflowRun } from '../test/mocks/workflow-run';
import { readOpenWorkRuns } from './open-work';

test('open work reuses reads per run and item only within one listing', async () => {
  const parent = {
    ...mockWorkflowRun,
    id: 'parent',
    status: 'completed' as const,
    item_id: 'item',
    parent_run_id: null,
  };
  const candidates = Array.from({ length: 200 }, (_, index) => ({
    ...mockWorkflowRun,
    id: `child-${index}`,
    status: 'failed' as const,
    item_id: null,
    parent_run_id: parent.id,
  }));
  const healthy = {
    ...mockWorkflowRun,
    id: 'healthy',
    status: 'failed' as const,
    item_id: 'open-item',
    parent_run_id: null,
  };
  const end: ItemEnd = {
    kind: 'ended',
    id: 'end',
    reason: 'Done elsewhere.',
    at: new Date().toISOString(),
    via: 'cli',
    by: { declared: 'operator' },
    fromRun: null,
  };
  const store = {
    findOpenWorkRuns: async () => [...candidates, healthy],
    getWorkflowRunForAttention: mock(async () => parent),
    getHoldingItemEnd: mock(
      async (id: string): Promise<ItemEnd | null> => (id === parent.item_id ? end : null)
    ),
    listItemStarts: mock(async () => []),
  };
  expect(await readOpenWorkRuns(store, { limit: 1 })).toEqual([healthy]);
  expect(store.getWorkflowRunForAttention).toHaveBeenCalledTimes(1);
  expect(store.getHoldingItemEnd).toHaveBeenCalledTimes(2);
  expect(store.listItemStarts).toHaveBeenCalledTimes(1);

  store.getHoldingItemEnd.mockResolvedValue(null);
  expect(await readOpenWorkRuns(store, { limit: 1 })).toEqual([candidates[0]]);
  expect(store.getWorkflowRunForAttention).toHaveBeenCalledTimes(2);
  expect(store.getHoldingItemEnd).toHaveBeenCalledTimes(3);
});

test('open work shares one end read between reopened siblings in one listing', async () => {
  const parent = {
    ...mockWorkflowRun,
    id: 'parent',
    status: 'completed' as const,
    item_id: 'shared-item',
    parent_run_id: null,
  };
  const siblings = ['reopened-a', 'reopened-b'].map(id => ({
    ...mockWorkflowRun,
    id,
    status: 'failed' as const,
    item_id: null,
    parent_run_id: parent.id,
  }));
  const end: ItemEnd = {
    kind: 'ended',
    id: 'end',
    reason: 'Done elsewhere.',
    at: new Date().toISOString(),
    via: 'cli',
    by: { declared: 'operator' },
    fromRun: null,
  };
  const store = {
    findOpenWorkRuns: async () => siblings,
    getWorkflowRunForAttention: async () => parent,
    getHoldingItemEnd: mock(async (): Promise<ItemEnd | null> => null),
    listItemStarts: mock(async () => []),
  };
  store.getHoldingItemEnd.mockResolvedValueOnce(end);

  expect(await readOpenWorkRuns(store, { limit: 2 })).toEqual([]);
  expect(store.getHoldingItemEnd).toHaveBeenCalledTimes(1);

  // Reopening is a new request, whose two siblings share exactly one fresh read.
  expect(await readOpenWorkRuns(store, { limit: 2 })).toEqual(siblings);
  expect(store.getHoldingItemEnd).toHaveBeenCalledTimes(2);
  expect(store.getHoldingItemEnd).toHaveBeenCalledWith('shared-item');
});

test("open work hides a child on its root item's end, not the item it records itself", async () => {
  const root = {
    ...mockWorkflowRun,
    id: 'root',
    status: 'completed' as const,
    item_id: 'root-item',
    parent_run_id: null,
  };
  const child = {
    ...mockWorkflowRun,
    id: 'child',
    status: 'failed' as const,
    item_id: 'child-item',
    parent_run_id: root.id,
  };
  const end: ItemEnd = {
    kind: 'ended',
    id: 'end',
    reason: 'Done on the child.',
    at: new Date().toISOString(),
    via: 'cli',
    by: { declared: 'operator' },
    fromRun: null,
  };
  const endedItems = new Set(['root-item']);
  const store = {
    findOpenWorkRuns: async () => [child],
    getWorkflowRunForAttention: async () => root,
    getHoldingItemEnd: async (id: string) => (endedItems.has(id) ? end : null),
    listItemStarts: async () => [],
  };
  expect(await readOpenWorkRuns(store, { limit: 10 })).toEqual([]);
  // An end on an item the child recorded itself does not reach it: its root's item does.
  endedItems.clear();
  endedItems.add('child-item');
  expect(await readOpenWorkRuns(store, { limit: 10 })).toEqual([child]);
});

test('open work propagates an ancestor query failure', async () => {
  // Matching prose must not turn a store failure into structural-corruption containment.
  const failure = new Error('Unreadable workflow run ancestry at parent');
  await expect(
    readOpenWorkRuns(
      {
        findOpenWorkRuns: async () => [
          { ...mockWorkflowRun, status: 'failed', parent_run_id: 'parent' },
        ],
        getWorkflowRunForAttention: async () => {
          throw failure;
        },
        getHoldingItemEnd: async () => null,
        listItemStarts: async () => [],
      },
      { limit: 50 }
    )
  ).rejects.toBe(failure);
});
