// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import type { AttentionQueueItem, AttentionQueueSource } from './attention-queue';
import {
  createStalenessContext,
  withItemsStalenessDetailed,
  withItemStaleness,
} from './attention-staleness';
import { FileStoreUnsupportedError } from './file-store/errors';
import type { StoredItemAsk } from './schemas/item-ask';
import type { WorkflowRun } from './schemas/workflow-run';

function makeBaseSource(overrides?: Partial<AttentionQueueSource['store']>): AttentionQueueSource {
  return {
    branchOf: async () => null,
    store: {
      listAttentionQueueRows: async () => [],
      getWorkflowRun: async () => null,
      getWorkflowRunForAttention: async () => null,
      getCodebase: async () => null,
      getItem: async () => null,
      getItemPriority: async () => null,
      listEventsForRuns: async () => new Map(),
      ...overrides,
    },
  };
}

function makeAskItem(overrides?: Partial<AttentionQueueItem>): AttentionQueueItem {
  return {
    kind: 'attention',
    ref: 'ask:ask-1',
    project: { key: '_cwd/alpha', codebaseId: null, name: 'alpha' },
    item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-28T01:00:00.000Z',
    message: 'Merge PR?',
    form: 'select',
    options: [{ id: 'merge' }, { id: 'hold' }],
    askedIn: { runId: 'run-origin', workflow: 'deliver' },
    ...overrides,
  } as AttentionQueueItem;
}

function makeStoredAsk(facts: Record<string, string | number | boolean | null>): StoredItemAsk {
  return {
    id: 'ask-1',
    runId: 'run-origin',
    itemId: 'item-1',
    workflowName: 'deliver',
    position: 0,
    openedAt: '2026-11-28T01:00:00.000Z',
    ask: {
      question: 'Merge PR?',
      context: 'ctx',
      options: [
        { id: 'merge', does: 'Merge', cost: 'none' },
        { id: 'hold', does: 'Hold', cost: 'wait' },
      ],
      recommendation: { option: 'merge', why: 'clean' },
      artifacts: [],
      facts,
    },
    closed: null,
  };
}

function makeHeldItem(overrides?: Partial<AttentionQueueItem>): AttentionQueueItem {
  return {
    kind: 'attention',
    ref: 'run-1:occ-1',
    project: { key: '_cwd/alpha', codebaseId: null, name: 'alpha' },
    item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-28T01:00:00.000Z',
    run: {
      id: 'run-1',
      workflow: 'deliver',
      parentRunId: null,
      fanOut: null,
      node: 'ask',
      occurrence: 'occ-1',
      context: {
        artifactsDir: null,
        transcript: null,
        workingPath: null,
        branch: null,
      },
    },
    message: 'Ship it?',
    form: 'approval',
    options: [{ id: 'approve' }, { id: 'reject' }],
    ...overrides,
  } as AttentionQueueItem;
}

describe('attention-staleness degraded read handling', () => {
  test('preserves previousStale and reports degraded when readCurrentFacts throws', async () => {
    const source: AttentionQueueSource = {
      ...makeBaseSource({
        getItemAsk: async () => makeStoredAsk({ pr_head_sha: 'sha-1' }),
      }),
      readCurrentFacts: async () => {
        throw new Error('github rate limited');
      },
    };
    const priorStale = { reasons: ['fact_changed:pr_head_sha'] };
    const ctx = createStalenessContext(source);
    const result = await ctx.annotateDetailed(makeAskItem(), { previousStale: priorStale });

    expect(result.degraded).toBe(true);
    expect(ctx.degraded).toBe(true);
    expect(result.item.stale).toEqual(priorStale);
  });

  test('preserves item.stale and reports degraded when getItemAsk throws', async () => {
    const source: AttentionQueueSource = {
      ...makeBaseSource({
        getItemAsk: async () => {
          throw new Error('db connection lost');
        },
      }),
      readCurrentFacts: async () => ({ pr_head_sha: 'sha-1' }),
    };
    const priorStale = { reasons: ['fact_changed:pr_head_sha'] };
    const ctx = createStalenessContext(source);
    const result = await ctx.annotateDetailed(makeAskItem({ stale: priorStale }));

    expect(result.degraded).toBe(true);
    expect(ctx.degraded).toBe(true);
    expect(result.item.stale).toEqual(priorStale);
  });

  test('reports degraded when getItemMerge throws non-unsupported error or returns degraded merge', async () => {
    const priorStale = {
      reasons: ['item_activity_since_pause'],
      detectedAt: '2026-11-28T02:00:00.000Z',
    };

    const throwingSource = makeBaseSource({
      getItemMerge: async () => {
        throw new Error('merge read failed');
      },
    });
    const throwingCtx = createStalenessContext(throwingSource);
    const throwingRes = await throwingCtx.annotateDetailed(makeHeldItem(), {
      previousStale: priorStale,
    });
    expect(throwingRes.degraded).toBe(true);
    expect(throwingCtx.degraded).toBe(true);
    expect(throwingRes.item.stale).toEqual(priorStale);

    const degradedMergeSource = makeBaseSource({
      getItemMerge: async () => ({
        type: 'degraded',
        reason: 'merge_unreadable',
        itemId: 'item-1',
      }),
    });
    const degradedCtx = createStalenessContext(degradedMergeSource);
    const degradedRes = await degradedCtx.annotateDetailed(makeHeldItem({ stale: priorStale }));
    expect(degradedRes.degraded).toBe(true);
    expect(degradedCtx.degraded).toBe(true);
    expect(degradedRes.item.stale).toEqual(priorStale);
  });

  test('reports degraded when getItemRuns throws or contains degraded run entries, while keeping readable activity', async () => {
    const priorStale = { reasons: ['fact_changed:pr_head_sha'] };

    const throwingSource = makeBaseSource({
      getItemRuns: async () => {
        throw new Error('runs query failed');
      },
    });
    const throwingCtx = createStalenessContext(throwingSource);
    const throwingRes = await throwingCtx.annotateDetailed(makeHeldItem(), {
      previousStale: priorStale,
    });
    expect(throwingRes.degraded).toBe(true);
    expect(throwingRes.item.stale).toEqual(priorStale);

    const partialSource = makeBaseSource({
      getItemRuns: async () => ({
        item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
        runs: [
          { type: 'degraded', reason: 'run_unreadable', runId: 'run-bad' },
          {
            id: 'run-newer',
            status: 'completed',
            completed_at: new Date('2026-11-28T03:00:00.000Z'),
          } as unknown as WorkflowRun,
        ],
        descendantIds: [],
      }),
    });
    const partialCtx = createStalenessContext(partialSource);
    const partialRes = await partialCtx.annotateDetailed(makeHeldItem(), {
      previousStale: priorStale,
    });
    expect(partialRes.degraded).toBe(true);
    expect(partialRes.item.stale).toEqual({
      reasons: ['item_activity_since_pause'],
      detectedAt: '2026-11-28T03:00:00.000Z',
    });
  });

  test('keeps prior fact reasons when the current-facts read degrades beside new activity', async () => {
    const source: AttentionQueueSource = {
      ...makeBaseSource({
        getItemAsk: async () => makeStoredAsk({ pr_head_sha: 'old-head-sha' }),
        getItemRuns: async () => ({
          item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
          runs: [
            {
              id: 'run-newer',
              status: 'completed',
              completed_at: new Date('2026-11-28T03:00:00.000Z'),
            } as unknown as WorkflowRun,
          ],
          descendantIds: [],
        }),
      }),
      readCurrentFacts: async () => {
        throw new Error('503 Service Unavailable');
      },
    };
    const ctx = createStalenessContext(source);
    const res = await ctx.annotateDetailed(makeAskItem(), {
      previousStale: { reasons: ['fact_changed:pr_head_sha'] },
    });
    expect(res.degraded).toBe(true);
    expect(res.item.stale).toEqual({
      reasons: ['fact_changed:pr_head_sha', 'item_activity_since_pause'],
      detectedAt: '2026-11-28T03:00:00.000Z',
    });
  });

  test('does not mark FileStoreUnsupportedError as degraded and strips stale when reads succeed cleanly', async () => {
    const source: AttentionQueueSource = {
      ...makeBaseSource({
        getItemMerge: async () => {
          throw new FileStoreUnsupportedError('items');
        },
        getItemRuns: async () => {
          throw new FileStoreUnsupportedError('items');
        },
        getItemAsk: async () => makeStoredAsk({ open_threads_count: 0 }),
      }),
      readCurrentFacts: async () => ({ open_threads_count: 0 }),
    };

    const { items, degraded } = await withItemsStalenessDetailed(source, [
      makeAskItem({ stale: { reasons: ['fact_changed:open_threads_count'] } }),
    ]);
    expect(degraded).toBe(false);
    expect(items[0] && 'stale' in items[0] ? items[0].stale : undefined).toBeUndefined();
  });

  test('shares a single passCache map across items in one StalenessContext pass', async () => {
    const seenCaches = new Set<Map<string, Promise<unknown>> | undefined>();
    const source: AttentionQueueSource = {
      ...makeBaseSource({
        getItemAsk: async id => makeStoredAsk({ pr_head_sha: id === 'ask-1' ? 'a' : 'b' }),
      }),
      readCurrentFacts: async (_item, passCache) => {
        seenCaches.add(passCache);
        return { pr_head_sha: 'c' };
      },
    };
    const ctx = createStalenessContext(source);
    await ctx.annotate(makeAskItem({ ref: 'ask:ask-1' }));
    await ctx.annotate(makeAskItem({ ref: 'ask:ask-2' }));

    expect(seenCaches.size).toBe(1);
    const [cache] = [...seenCaches];
    expect(cache).toBeInstanceOf(Map);

    // Separate pass gets a fresh cache instance.
    await withItemStaleness(source, makeAskItem({ ref: 'ask:ask-1' }));
    expect(seenCaches.size).toBe(2);
  });
});
