/**
 * What an attention watch's read of the items no run holds covers, and when it reads them
 * whole. Reading every stop scans the install's run history, so a watch reads whole only once
 * per sweep interval. Every other tick reads the stops it shows, so an item end, a start or a
 * priority on one shows within a poll, and the runs it was delivered events for with the stops
 * a change to their items can show or hide through the queue's dependency rule
 * (`itemsAffectedBy`): a run that ended with a stop, a run that started on an item and so ended
 * or released a stop there, and a run that closed a blocker, however far through work orders,
 * all show on the tick that delivered the event. A quiet tick reads only the stops it shows.
 *
 * Beside it, the scope of one item's read of the queue (`ItemAttentionScope`).
 */
import { createLogger } from '@archon/paths';
import type { AttentionQueueItem } from './attention-queue';
import type { IWorkflowStore, StoppedItemRunsScope } from './store';
import type { WorkflowItem } from './schemas/workflow-run';
import { itemsAffectedBy } from './work-order';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

/**
 * How long a stop no run event announces can go unseen: a refusal recorded after its run
 * ended, an item end, merge or link withdrawal recorded by hand, a queued or unprepared start leaving
 * the item without a run (a restart withdrawn or refused lists the failure it held back again), a run created and not yet started, a wait withdrawn.
 */
const SWEEP_INTERVAL_MS = 30_000;

/**
 * A watch read's scope, as run ids: `shown`, the runs whose stops or failures the stream lists
 * (`scopedRunOf`), and
 * `changed`, the runs it was delivered events for since its last read succeeded.
 */
export interface AttentionScope {
  shown: readonly string[];
  changed: readonly string[];
}

/**
 * One item's read of the queue: the item and its run tree (`itemRunTree`), since a run below
 * the item's own carries no item. It only narrows what is read: a read may return more than the
 * item's entries, never fewer, and `placeItem` decides which are the item's.
 */
export interface ItemAttentionScope {
  item: WorkflowItem;
  runs: readonly string[];
}

/**
 * The run a scoped read must name to see `item` again, or none for an item every read lists.
 * A kind read by scope that is left out here is closed on the next tick while still open.
 */
export function scopedRunOf(item: AttentionQueueItem): string[] {
  if (item.kind === 'stopped') return [item.stoppedIn.runId];
  return item.kind === 'run_failed' ? [item.failedIn.runId] : [];
}

/**
 * The stops a watch read covers, for `IWorkflowStore.listStoppedItemRuns`: those of the shown
 * and changed runs, and on the items of the changed runs (each run's root's, read from the
 * association alone so an unreadable run still names it), those a change there can show or
 * hide. A quiet read reads no links. An item's read covers its run tree, since a run below the
 * item's own names no item and may be one that does not read, and the item, for a step newer than
 * that tree. No scope is the whole read.
 */
export async function stoppedRunsScope(
  store: Pick<IWorkflowStore, 'getWorkflowRunItemIds' | 'listItemLinks'>,
  scope: AttentionScope | ItemAttentionScope | undefined
): Promise<StoppedItemRunsScope | undefined> {
  if (scope === undefined) return undefined;
  if ('item' in scope) return { runs: scope.runs, items: [scope.item.id] };
  const { shown, changed } = scope;
  if (changed.length === 0) return { runs: shown, items: [] };
  return {
    runs: [...new Set([...shown, ...changed])],
    items: await itemsAffectedBy(store, await store.getWorkflowRunItemIds(changed)),
  };
}

/**
 * The schedule of one watch's reads of the items no run holds: whole once per sweep interval,
 * scoped otherwise. The snapshot it starts after was a whole read. A run noted by `noteEvents`
 * stays pending until a read succeeds, so a read that throws keeps it for the next. A scoped read
 * can miss the change that caused it, so it leaves a sweep owed, also when nothing changes again.
 * A watch reads while a run is pending or an owed sweep is due (`pending`). The sweep logs what it cost at info, not debug: it is the one read
 * left that grows with history, and its cost on a real install decides whether to bound it.
 */
export function stoppedReadSchedule(): {
  noteEvents(runIds: Iterable<string>): void;
  pending(): boolean;
  read(shown: readonly string[], read: (scope?: AttentionScope) => Promise<number>): Promise<void>;
} {
  const changed = new Set<string>();
  let lastWholeAt = Date.now();
  let sweepOwed = false;
  const sweepDue = (): boolean => Date.now() - lastWholeAt >= SWEEP_INTERVAL_MS;
  return {
    noteEvents: runIds => {
      for (const runId of runIds) changed.add(runId);
    },
    pending: () => changed.size > 0 || (sweepOwed && sweepDue()),
    read: async (shown, read) => {
      if (sweepDue()) {
        const startedAt = Date.now();
        const stops = await read();
        lastWholeAt = startedAt;
        sweepOwed = false;
        getLog().info(
          { durationMs: Date.now() - startedAt, stops },
          'workflow.attention_watch_sweep_completed'
        );
      } else {
        await read({ shown, changed: [...changed] });
        sweepOwed = true;
      }
      changed.clear();
    },
  };
}
