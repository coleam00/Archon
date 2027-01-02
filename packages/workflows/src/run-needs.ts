/**
 * What a surface that describes a run knows of its needs. It decides nothing about the
 * run: the items are the attention queue's own read (`readRunOwnItems`), and a read that failed is
 * a value here, so every view shows the run and says what it could not read.
 * `run-needs-text.ts` puts it into words.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import {
  readRunOwnItems,
  withAttentionClaims,
  type AttentionQueueSource,
  type RunAttentionQueueItem,
} from './attention-queue';
import { rowQueuedAttention } from './given-up-attention';
import { unfinishedSubRuns, type UnfinishedSubRun } from './owner-observation';
import type { RunExecutorReadStore } from './run-attention-resolution';
import { toAttentionQueueItems } from './run-queue-items';
import { splitAttentionRead } from './schemas/attention-degraded';
import { readChildBlock } from './schemas/child-block';
import type { WorkflowRun } from './schemas/workflow-run';

export interface RunNeeds {
  /** The items the run itself holds, each with its claim. Empty says that nobody has to act on it, not that it runs. */
  items: readonly RunAttentionQueueItem[];
  /** The unfinished sub-runs of a run that waits on them and holds no item of its own. */
  subRuns: readonly UnfinishedSubRun[];
  /** What could not be read; `items` are then what the row alone says. */
  unread?: { what: 'attention' | 'sub_runs'; error: unknown };
}

export type RunNeedsSource = AttentionQueueSource & { store: RunExecutorReadStore };

/** What a read of the run's own items gives: no sub-run is read for it. */
type RunItems = Pick<RunNeeds, 'items' | 'unread'>;

/** The items `run` itself holds. It never throws: a failed read is logged and returned as `unread`. */
export async function readRunItems(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<RunItems> {
  let read: Awaited<ReturnType<typeof readRunOwnItems>>;
  try {
    read = await withAttentionClaims(source, await readRunOwnItems(source, run));
  } catch (error) {
    return { items: rowNeeds(run).items, unread: unread(run, 'attention', error) };
  }
  const { values: items, degraded } = splitAttentionRead(read);
  if (degraded.length === 0) return { items };
  // The read that failed is already in the log.
  const error = new Error(`Whether the process of run ${run.id} went quiet could not be read`);
  return { items, unread: { what: 'attention', error } };
}

/** The items a document gives: undefined when they could not be read, which is not an empty list. */
export function attentionItemsOf({
  items,
  unread,
}: RunItems): readonly RunAttentionQueueItem[] | undefined {
  return unread?.what === 'attention' ? undefined : items;
}

/** What `run` needs, its sub-runs included. Like `readRunItems` it never throws. */
export async function readRunNeeds(source: RunNeedsSource, run: WorkflowRun): Promise<RunNeeds> {
  const own = await readRunItems(source, run);
  if (own.unread !== undefined || own.items.length > 0 || readChildBlock(run) === undefined)
    return { ...own, subRuns: [] };
  try {
    return { ...own, subRuns: await unfinishedSubRuns(source.store, run) };
  } catch (error) {
    return { ...own, subRuns: [], unread: unread(run, 'sub_runs', error) };
  }
}

/** What the row of `run` says it needs, without a store: no owner, project or usage limit. */
export function rowNeeds(run: WorkflowRun): RunNeeds {
  // Without a store no parent is read, so a sub-run's advice names no restart.
  const attention = rowQueuedAttention(run, undefined);
  const sources = { codebase: null, branch: null, item: null, priority: false };
  return {
    items: attention === undefined ? [] : toAttentionQueueItems(run, attention, sources),
    subRuns: [],
  };
}

function unread(
  run: WorkflowRun,
  what: NonNullable<RunNeeds['unread']>['what'],
  error: unknown
): RunNeeds['unread'] {
  createLogger('workflow.run_needs').warn(
    { err: error as Error, runId: run.id, what },
    'workflow.run_needs_read_failed'
  );
  tellOperator(`What run ${run.id} needs could not be read: ${(error as Error).message}`);
  return { what, error };
}
