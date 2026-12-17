/**
 * The hosts whose last drain failed while starts still wait on them, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`. A failed drain leaves its starts waiting for the next
 * drain or wake pass; without this item such a start looks like one waiting for its slot.
 */
import { drainFailedRef } from './attention-item-refs';
import type { DrainFailedQueueItem } from './attention-queue';
import type { IWorkflowStore } from './store';

/** The store reads a failed drain's queue item needs. */
export type DrainFailedItemStore = Pick<IWorkflowStore, 'listFailedHostDrains' | 'listHeldStarts'>;

/**
 * One item per host whose last drain failed and on which a start no hold keeps still waits:
 * an unprepared binding (what a run end on a replaced engine leaves) or a queued request. A
 * start a hold keeps is the hold's to explain, and a drain would not start it now.
 */
export async function drainFailedItems(
  store: DrainFailedItemStore
): Promise<DrainFailedQueueItem[]> {
  const failed = await store.listFailedHostDrains();
  if (failed.length === 0) return [];
  const waiting = (await store.listHeldStarts()).filter(start => start.holds.length === 0);
  return failed.flatMap(host => {
    const starts = waiting.flatMap(({ holds: _holds, ...start }) =>
      start.hostId === host.hostId ? [start] : []
    );
    if (starts.length === 0) return [];
    return [
      {
        kind: 'drain_failed',
        ref: drainFailedRef(host.hostId),
        project: null,
        priority: false,
        revision: 1,
        labels: {},
        pausedAt: host.failedAt,
        host,
        starts,
        drainWith: `archon trigger drain --host ${host.hostId}`,
      },
    ];
  });
}
