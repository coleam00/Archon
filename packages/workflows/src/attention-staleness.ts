/**
 * Domain-agnostic staleness detection and gate pause-time lookup for attention queue items.
 * Compares stored pause-time facts against caller-supplied current facts (`fact_changed:<key>`)
 * and checks engine-known item activity after `pausedAt` (`item_activity_since_pause`).
 *
 * Staleness output is kept deterministic across polls (no wall-clock `detectedAt` on fact
 * comparisons) because `attention-watch.ts` compares items with `isDeepStrictEqual`.
 */
import { createLogger } from '@archon/paths';
import { askIdOfRef } from './attention-item-refs';
import {
  isHeldByRun,
  leftByRun,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from './attention-queue';
import { isAttentionDegraded, type AttentionRead } from './schemas/attention-degraded';
import {
  attentionFactsSchema,
  attentionStaleSchema,
  type AttentionFacts,
  type AttentionStale,
} from './schemas/attention-staleness';
import type { StoredItemAsk } from './schemas/item-ask';
import type { ItemMerge, ItemMergeDegraded } from './schemas/item-merge';
import type { WorkflowItem, WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

export { attentionFactsSchema, attentionStaleSchema, type AttentionFacts, type AttentionStale };

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_staleness');
}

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

export interface StalenessAnnotationOptions {
  previousStale?: AttentionStale;
}

export interface StalenessAnnotationResult<T extends AttentionQueueItem> {
  item: T;
  degraded: boolean;
}

export interface StalenessContext {
  readonly degraded: boolean;
  annotate<T extends AttentionQueueItem>(item: T, options?: StalenessAnnotationOptions): Promise<T>;
  annotateDetailed<T extends AttentionQueueItem>(
    item: T,
    options?: StalenessAnnotationOptions
  ): Promise<StalenessAnnotationResult<T>>;
  annotateRead<T extends AttentionQueueItem>(
    entry: AttentionRead<T>,
    options?: StalenessAnnotationOptions
  ): Promise<AttentionRead<T>>;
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

type ReadOutcome<T> = { value: T; degraded: boolean };

function isFileStoreUnsupportedError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'FileStoreUnsupportedError';
}

function withoutStale<T extends AttentionQueueItem>(item: T): T {
  if (!('stale' in item) || item.stale === undefined) return item;
  const { stale: _, ...rest } = item;
  return rest as T;
}

/** Per-read cache for staleness checks across all items in one queue read. */
export function createStalenessContext(source: AttentionQueueSource): StalenessContext {
  const mergeCache = new Map<string, Promise<ReadOutcome<ItemMerge | ItemMergeDegraded | null>>>();
  const runsCache = new Map<string, Promise<ReadOutcome<ItemRunsResult>>>();
  const askCache = new Map<string, Promise<ReadOutcome<StoredItemAsk | null>>>();
  const factsPassCache = new Map<string, Promise<unknown>>();
  let anyDegraded = false;

  const cachedMerge = (
    itemId: string
  ): Promise<ReadOutcome<ItemMerge | ItemMergeDegraded | null>> => {
    let entry = mergeCache.get(itemId);
    if (entry === undefined) {
      entry = source.store.getItemMerge
        ? source.store
            .getItemMerge(itemId)
            .then(merge => ({ value: merge, degraded: merge !== null && 'type' in merge }))
            .catch((error: unknown) => {
              if (isFileStoreUnsupportedError(error)) return { value: null, degraded: false };
              getLog().warn(
                { err: error as Error, itemId },
                'attention_staleness.merge_read_failed'
              );
              return { value: null, degraded: true };
            })
        : Promise.resolve({ value: null, degraded: false });
      mergeCache.set(itemId, entry);
    }
    return entry;
  };

  const cachedRuns = (projectKey: string, key: string): Promise<ReadOutcome<ItemRunsResult>> => {
    const cacheKey = `${projectKey}\u0000${key}`;
    let entry = runsCache.get(cacheKey);
    if (entry === undefined) {
      entry = source.store.getItemRuns
        ? source.store
            .getItemRuns(projectKey, key)
            .then(result => ({
              value: result,
              degraded: result !== null && result.runs.some(isAttentionDegraded),
            }))
            .catch((error: unknown) => {
              if (isFileStoreUnsupportedError(error)) return { value: null, degraded: false };
              getLog().warn(
                { err: error as Error, projectKey, key },
                'attention_staleness.runs_read_failed'
              );
              return { value: null, degraded: true };
            })
        : Promise.resolve({ value: null, degraded: false });
      runsCache.set(cacheKey, entry);
    }
    return entry;
  };

  const cachedAsk = (askId: string): Promise<ReadOutcome<StoredItemAsk | null>> => {
    let entry = askCache.get(askId);
    if (entry === undefined) {
      entry = source.store.getItemAsk
        ? source.store
            .getItemAsk(askId)
            .then(ask => ({ value: ask, degraded: false }))
            .catch((error: unknown) => {
              if (isFileStoreUnsupportedError(error)) return { value: null, degraded: false };
              getLog().warn({ err: error as Error, askId }, 'attention_staleness.ask_read_failed');
              return { value: null, degraded: true };
            })
        : Promise.resolve({ value: null, degraded: false });
      askCache.set(askId, entry);
    }
    return entry;
  };

  const readFactReasons = async (
    item: AttentionQueueItem
  ): Promise<{ reasons: string[]; degraded: boolean }> => {
    if (source.readCurrentFacts === undefined) return { reasons: [], degraded: false };
    const askId = askIdOfRef(item.ref);
    if (askId === undefined) return { reasons: [], degraded: false };
    const askResult = await cachedAsk(askId);
    if (askResult.degraded) return { reasons: [], degraded: true };
    const pauseFacts = askResult.value?.ask.facts;
    if (pauseFacts === undefined || Object.keys(pauseFacts).length === 0) {
      return { reasons: [], degraded: false };
    }
    try {
      const currentFacts = await source.readCurrentFacts(item, factsPassCache);
      return {
        reasons: currentFacts === null ? [] : factChangedReasons(pauseFacts, currentFacts),
        degraded: false,
      };
    } catch (error) {
      getLog().warn(
        { err: error as Error, ref: item.ref },
        'attention_staleness.current_facts_failed'
      );
      return { reasons: [], degraded: true };
    }
  };

  const readActivitySincePause = async (
    item: AttentionQueueItem
  ): Promise<{ stale: boolean; detectedAt?: string; degraded: boolean }> => {
    if (item.item === undefined || item.pausedAt === null) {
      return { stale: false, degraded: false };
    }
    const pausedAtMs = Date.parse(item.pausedAt);
    if (Number.isNaN(pausedAtMs)) return { stale: false, degraded: false };
    const originRunId = isHeldByRun(item) ? item.run.id : leftByRun(item)?.runId;

    const mergeResult = await cachedMerge(item.item.id);
    const mergedAt = mergeRecordedAfter(mergeResult.value, pausedAtMs);
    if (mergedAt !== undefined) {
      return { stale: true, detectedAt: mergedAt, degraded: mergeResult.degraded };
    }

    const runsResult = await cachedRuns(item.item.projectKey, item.item.key);
    const completedAt = latestCompletedRunAfter(runsResult.value, originRunId, pausedAtMs);
    const degraded = mergeResult.degraded || runsResult.degraded;
    return completedAt === undefined
      ? { stale: false, degraded }
      : { stale: true, detectedAt: completedAt, degraded };
  };

  const annotateDetailed = async <T extends AttentionQueueItem>(
    item: T,
    options?: StalenessAnnotationOptions
  ): Promise<StalenessAnnotationResult<T>> => {
    const [factResult, activity] = await Promise.all([
      readFactReasons(item),
      readActivitySincePause(item),
    ]);
    const degraded = factResult.degraded || activity.degraded;
    if (degraded) anyDegraded = true;
    // A degraded fact read says nothing about the facts it could not compare: keep the
    // fact reasons the item already carried instead of dropping them beside new activity.
    const priorFactReasons = factResult.degraded
      ? ((options?.previousStale ?? item.stale)?.reasons ?? []).filter(reason =>
          reason.startsWith('fact_changed:')
        )
      : [];
    const reasons = [
      ...priorFactReasons,
      ...factResult.reasons,
      ...(activity.stale ? ['item_activity_since_pause'] : []),
    ];
    if (reasons.length > 0) {
      return {
        item: {
          ...item,
          stale: {
            reasons,
            ...(activity.detectedAt === undefined ? {} : { detectedAt: activity.detectedAt }),
          },
        },
        degraded,
      };
    }
    if (degraded) {
      const preserved = options?.previousStale ?? item.stale;
      return {
        item: preserved === undefined ? withoutStale(item) : { ...item, stale: preserved },
        degraded: true,
      };
    }
    return { item: withoutStale(item), degraded: false };
  };

  const annotate = async <T extends AttentionQueueItem>(
    item: T,
    options?: StalenessAnnotationOptions
  ): Promise<T> => (await annotateDetailed(item, options)).item;

  const annotateRead = async <T extends AttentionQueueItem>(
    entry: AttentionRead<T>,
    options?: StalenessAnnotationOptions
  ): Promise<AttentionRead<T>> => (isAttentionDegraded(entry) ? entry : annotate(entry, options));

  return {
    get degraded() {
      return anyDegraded;
    },
    annotate,
    annotateDetailed,
    annotateRead,
  };
}

export async function withItemStaleness<T extends AttentionQueueItem>(
  source: AttentionQueueSource,
  item: T
): Promise<T> {
  return createStalenessContext(source).annotate(item);
}

export async function withItemsStalenessDetailed<T extends AttentionQueueItem>(
  source: AttentionQueueSource,
  items: readonly AttentionRead<T>[]
): Promise<{ items: AttentionRead<T>[]; degraded: boolean }> {
  const context = createStalenessContext(source);
  const annotated = await Promise.all(items.map(entry => context.annotateRead(entry)));
  return { items: annotated, degraded: context.degraded };
}

export async function withItemsStaleness<T extends AttentionQueueItem>(
  source: AttentionQueueSource,
  items: readonly AttentionRead<T>[]
): Promise<AttentionRead<T>[]> {
  return (await withItemsStalenessDetailed(source, items)).items;
}
