/**
 * The hosts whose last drain failed while starts still wait on them, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`. A failed drain leaves its starts waiting for the next
 * drain or wake pass; without this item such a start looks like one waiting for its slot.
 */
import { drainFailedRef } from './attention-item-refs';
import type { DrainFailedQueueItem } from './attention-queue';
import type { IWorkflowStore } from './store';

/** The store reads a failed drain's queue item needs. */
export type DrainFailedItemStore = Pick<
  IWorkflowStore,
  'listFailedHostDrains' | 'listPendingStartBindings' | 'listQueuedStartsOffHosts'
>;

type WaitingStart = DrainFailedQueueItem['starts'][number];

/**
 * One item per host whose last drain failed and on which a start still waits: a binding start
 * not yet prepared, which a run end on a replaced engine leaves, or a queued request. A damaged
 * receipt is left to the drain that reports it.
 */
export async function drainFailedItems(
  store: DrainFailedItemStore
): Promise<DrainFailedQueueItem[]> {
  const failed = await store.listFailedHostDrains();
  if (failed.length === 0) return [];
  // Off no host: every queued request, in queue order.
  const queued = await store.listQueuedStartsOffHosts([]);
  const items: DrainFailedQueueItem[] = [];
  for (const host of failed) {
    const starts: WaitingStart[] = [];
    for (const binding of await store.listPendingStartBindings({ hostId: host.hostId }))
      if ('bindingId' in binding)
        starts.push({
          kind: 'trigger',
          receiptId: binding.receiptId,
          bindingId: binding.bindingId,
          workflow: binding.intent?.launch.workflowName ?? null,
        });
    for (const request of queued)
      if (request.hostId === host.hostId)
        starts.push({ kind: 'queued', requestId: request.requestId, resource: request.resource });
    if (starts.length === 0) continue;
    items.push({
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
    });
  }
  return items;
}
