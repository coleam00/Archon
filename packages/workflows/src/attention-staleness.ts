/**
 * Domain-agnostic staleness detection and gate pause-time lookup for attention queue items.
 * Compares stored pause-time facts against caller-supplied current facts (`fact_changed:<key>`)
 * and checks engine-known item activity after `pausedAt` (`item_activity_since_pause`).
 *
 * Staleness output is kept deterministic across polls (no wall-clock `detectedAt` on fact
 * comparisons) because `attention-watch.ts` compares items with `isDeepStrictEqual`.
 */
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { askIdOfRef } from './attention-item-refs';
import {
  isHeldByRun,
  leftByRun,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from './attention-queue';
import { isAttentionDegraded, type AttentionRead } from './schemas/attention-degraded';
import type { StoredItemAsk } from './schemas/item-ask';
import type { ItemMerge, ItemMergeDegraded } from './schemas/item-merge';
import type { WorkflowItem, WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_staleness');
}

export const attentionStaleSchema = z.object({
  reasons: z.array(z.string().min(1)).min(1),
  detectedAt: z.string().datetime().optional(),
});
export type AttentionStale = z.infer<typeof attentionStaleSchema>;

export const attentionFactsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()])
);
export type AttentionFacts = z.infer<typeof attentionFactsSchema>;

/** Read the timestamp a paused `awaiting_response` gate opened at, or null when unrecorded. */
export async function gatePausedAt(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runId: string,
  nodeId: string
): Promise<string | null> {
  const events =
    (
      await store.listEventsForRuns(
        [runId],
        ['approval_requested', 'node_suspended', 'writeback_requested']
      )
    ).get(runId) ?? [];
  const latest = events
    .filter(
      event =>
        event.event_type === 'writeback_requested' ||
        ((event.event_type === 'approval_requested' ||
          (event.event_type === 'node_suspended' &&
            (event.data.point === undefined || event.data.point === 'approval'))) &&
          (event.step_name === null ||
            event.step_name === nodeId ||
            event.step_name.startsWith(`${nodeId}.`)))
    )
    .at(-1);
  if (latest === undefined) return null;
  const ms = Date.parse(latest.created_at);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

type ItemRunsResult = {
  item: WorkflowItem;
  runs: AttentionRead<WorkflowRun>[];
  descendantIds: string[];
} | null;

export interface StalenessContext {
  annotate<T extends AttentionQueueItem>(item: T): Promise<T>;
  annotateRead<T extends AttentionQueueItem>(entry: AttentionRead<T>): Promise<AttentionRead<T>>;
}

function factChangedReasons(pauseFacts: AttentionFacts, currentFacts: AttentionFacts): string[] {
  const reasons: string[] = [];
  const keys = Object.keys(pauseFacts).sort();
  for (const key of keys) {
    if (Object.hasOwn(currentFacts, key) && currentFacts[key] !== pauseFacts[key]) {
      reasons.push(`fact_changed:${key}`);
    }
  }
  return reasons;
}

function latestCompletedRunAfter(
  itemRuns: ItemRunsResult,
  originRunId: string | undefined,
  pausedAtMs: number
): string | undefined {
  if (itemRuns === null) return undefined;
  let latestMs: number | undefined;
  for (const candidate of itemRuns.runs) {
    if (
      isAttentionDegraded(candidate) ||
      candidate.id === originRunId ||
      candidate.status !== 'completed' ||
      candidate.completed_at === null
    )
      continue;
    const completedMs = candidate.completed_at.getTime();
    if (completedMs > pausedAtMs && (latestMs === undefined || completedMs > latestMs)) {
      latestMs = completedMs;
    }
  }
  return latestMs === undefined ? undefined : new Date(latestMs).toISOString();
}

function mergeRecordedAfter(
  merge: ItemMerge | ItemMergeDegraded | null,
  pausedAtMs: number
): string | undefined {
  if (merge === null || 'type' in merge) return undefined;
  const recordedMs = Date.parse(merge.recordedAt);
  return !Number.isNaN(recordedMs) && recordedMs > pausedAtMs ? merge.recordedAt : undefined;
}

/** Per-read cache for staleness checks across all items in one queue read. */
export function createStalenessContext(source: AttentionQueueSource): StalenessContext {
  const mergeCache = new Map<string, Promise<ItemMerge | ItemMergeDegraded | null>>();
  const runsCache = new Map<string, Promise<ItemRunsResult>>();
  const askCache = new Map<string, Promise<StoredItemAsk | null>>();

  const cachedMerge = (itemId: string): Promise<ItemMerge | ItemMergeDegraded | null> => {
    let entry = mergeCache.get(itemId);
    if (entry === undefined) {
      entry = source.store.getItemMerge
        ? source.store.getItemMerge(itemId).catch((error: unknown) => {
            if ((error as { name?: string })?.name !== 'FileStoreUnsupportedError') {
              getLog().warn(
                { err: error as Error, itemId },
                'attention_staleness.merge_read_failed'
              );
            }
            return null;
          })
        : Promise.resolve(null);
      mergeCache.set(itemId, entry);
    }
    return entry;
  };

  const cachedRuns = (projectKey: string, key: string): Promise<ItemRunsResult> => {
    const cacheKey = `${projectKey}\u0000${key}`;
    let entry = runsCache.get(cacheKey);
    if (entry === undefined) {
      entry = source.store.getItemRuns
        ? source.store.getItemRuns(projectKey, key).catch((error: unknown) => {
            if ((error as { name?: string })?.name !== 'FileStoreUnsupportedError') {
              getLog().warn(
                { err: error as Error, projectKey, key },
                'attention_staleness.runs_read_failed'
              );
            }
            return null;
          })
        : Promise.resolve(null);
      runsCache.set(cacheKey, entry);
    }
    return entry;
  };

  const cachedAsk = (askId: string): Promise<StoredItemAsk | null> => {
    let entry = askCache.get(askId);
    if (entry === undefined) {
      entry = source.store.getItemAsk
        ? source.store.getItemAsk(askId).catch(error => {
            getLog().warn({ err: error as Error, askId }, 'attention_staleness.ask_read_failed');
            return null;
          })
        : Promise.resolve(null);
      askCache.set(askId, entry);
    }
    return entry;
  };

  const readFactReasons = async (item: AttentionQueueItem): Promise<string[]> => {
    if (source.readCurrentFacts === undefined) return [];
    const askId = askIdOfRef(item.ref);
    if (askId === undefined) return [];
    const pauseFacts = (await cachedAsk(askId))?.ask.facts;
    if (pauseFacts === undefined || Object.keys(pauseFacts).length === 0) return [];
    try {
      const currentFacts = await source.readCurrentFacts(item);
      return currentFacts === null ? [] : factChangedReasons(pauseFacts, currentFacts);
    } catch (error) {
      getLog().warn(
        { err: error as Error, ref: item.ref },
        'attention_staleness.current_facts_failed'
      );
      return [];
    }
  };

  const readActivitySincePause = async (
    item: AttentionQueueItem
  ): Promise<{ stale: boolean; detectedAt?: string }> => {
    if (item.item === undefined || item.pausedAt === null) return { stale: false };
    const pausedAtMs = Date.parse(item.pausedAt);
    if (Number.isNaN(pausedAtMs)) return { stale: false };
    const originRunId = isHeldByRun(item) ? item.run.id : leftByRun(item)?.runId;

    const mergedAt = mergeRecordedAfter(await cachedMerge(item.item.id), pausedAtMs);
    if (mergedAt !== undefined) return { stale: true, detectedAt: mergedAt };

    const completedAt = latestCompletedRunAfter(
      await cachedRuns(item.item.projectKey, item.item.key),
      originRunId,
      pausedAtMs
    );
    return completedAt === undefined ? { stale: false } : { stale: true, detectedAt: completedAt };
  };

  const annotate = async <T extends AttentionQueueItem>(item: T): Promise<T> => {
    const [factReasons, activity] = await Promise.all([
      readFactReasons(item),
      readActivitySincePause(item),
    ]);
    const reasons = [...factReasons, ...(activity.stale ? ['item_activity_since_pause'] : [])];
    if (reasons.length === 0) return item;
    return {
      ...item,
      stale: {
        reasons,
        ...(activity.detectedAt === undefined ? {} : { detectedAt: activity.detectedAt }),
      },
    };
  };

  const annotateRead = async <T extends AttentionQueueItem>(
    entry: AttentionRead<T>
  ): Promise<AttentionRead<T>> => (isAttentionDegraded(entry) ? entry : annotate(entry));

  return { annotate, annotateRead };
}

export async function withItemStaleness<T extends AttentionQueueItem>(
  source: AttentionQueueSource,
  item: T
): Promise<T> {
  return createStalenessContext(source).annotate(item);
}

export async function withItemsStaleness<T extends AttentionQueueItem>(
  source: AttentionQueueSource,
  items: readonly AttentionRead<T>[]
): Promise<AttentionRead<T>[]> {
  const context = createStalenessContext(source);
  return Promise.all(items.map(entry => context.annotateRead(entry)));
}
