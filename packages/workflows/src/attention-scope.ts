/**
 * What an attention watch's read of the items no run holds covers, and when it reads them
 * whole. Reading every stop scans the install's run history, so a watch reads whole only once
 * per sweep interval. Every other tick reads the stops it shows, so an item end, a start or a
 * priority on one shows within a poll, and the runs it was delivered events for with the stops
 * a change to their items can show or hide through the queue's dependency rule
 * (`itemsAffectedBy`): a run that ended with a stop, a run that started on an item and so ended
 * or released a stop there, and a run that closed a blocker, however far through work orders,
 * all show on the tick that delivered the event. A quiet tick reads only the stops it shows.
 */
import { createLogger } from '@archon/paths';
import type { AttentionQueueItem } from './attention-queue';
import type { IWorkflowStore } from './store';
import { itemsAffectedBy } from './work-order';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

/**
 * How long a stop no run event announces can go unseen: a refusal recorded after its run
 * ended, an item end, merge or link end recorded by hand, a queued or unprepared start leaving
 * the item without a run, a run created and not yet started, a wait withdrawn.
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
 * What a stopped-item read covers (`IWorkflowStore.listStoppedItemRuns`): the stops among
 * `runs`, and the stop of each item in `items` whose last step (not an `observes: true` run)
 * stopped it. A reader names the items whose stops a change may show or hide
 * (`itemsAffectedBy`).
 */
export interface StoppedItemRunsScope {
  runs: readonly string[];
  items: readonly string[];
}

/**
 * The run a scoped read must name to see `item` again, or none for an item every read lists.
 * A kind read by scope that is left out here is closed on the next tick while still open.
 */
export function scopedRunOf(item: AttentionQueueItem): string[] {
  if (item.kind === 'stopped') return [item.stoppedIn.runId];
  return item.kind === 'observer_failed' ? [item.failedIn.runId] : [];
}

/**
 * The stops a watch read covers, for `IWorkflowStore.listStoppedItemRuns`: those of the shown
 * and changed runs, and on the items of the changed runs (each run's root's, read from the
 * association alone so an unreadable run still names it), those a change there can show or
 * hide. A quiet read reads no links. No scope is the whole read.
 */
export async function stoppedRunsScope(
  store: Pick<IWorkflowStore, 'getWorkflowRunItemIds' | 'listItemLinks'>,
  scope: AttentionScope | undefined
): Promise<StoppedItemRunsScope | undefined> {
  if (scope === undefined) return undefined;
  const { shown, changed } = scope;
  if (changed.length === 0) return { runs: shown, items: [] };
  return {
    runs: [...new Set([...shown, ...changed])],
    items: await itemsAffectedBy(store, await store.getWorkflowRunItemIds(changed)),
  };
}

/**
 * The schedule of one watch's reads of the items no run holds: whole once per sweep interval,
 * scoped otherwise. The snapshot it starts after was a whole read. A read that throws keeps the
 * changed runs for the next. The sweep logs what it cost at info, not debug: it is the one read
 * left that grows with history, and its cost on a real install decides whether to bound it.
 */
export function stoppedReadSchedule(): {
  noteEvents(runIds: Iterable<string>): void;
  read(shown: readonly string[], read: (scope?: AttentionScope) => Promise<number>): Promise<void>;
} {
  const changed = new Set<string>();
  let lastWholeAt = Date.now();
  return {
    noteEvents: runIds => {
      for (const runId of runIds) changed.add(runId);
    },
    read: async (shown, read) => {
      const startedAt = Date.now();
      if (startedAt - lastWholeAt < SWEEP_INTERVAL_MS) await read({ shown, changed: [...changed] });
      else {
        const stops = await read();
        lastWholeAt = startedAt;
        getLog().info(
          { durationMs: Date.now() - startedAt, stops },
          'workflow.attention_watch_sweep_completed'
        );
      }
      changed.clear();
    },
  };
}
