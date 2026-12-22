/**
 * The hosts whose last drain failed while starts still wait on them, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`. A failed drain leaves its starts waiting for the next
 * drain or wake pass; without this item such a start looks like one waiting for its slot. A
 * host whose failure an `unreadable_start` item carries is listed by that item instead.
 */
import { drainFailedRef } from './attention-item-refs';
import type { DrainFailedQueueItem, UnreadableStartQueueItem } from './attention-queue';
import type { FailedHostDrain, PendingStartBindingInspection } from './resource-start-store';
import type { IWorkflowStore } from './store';

/** The store reads a failed drain's queue item needs. */
export type DrainFailedItemStore = Pick<
  IWorkflowStore,
  'listPendingStartBindings' | 'listQueuedStartsOffHosts'
>;

type WaitingStart = DrainFailedQueueItem['starts'][number];

/**
 * One item per host among `failed` on which a start still waits: a binding start not yet
 * prepared, which a run end on a replaced engine leaves, a binding whose stored row does not
 * read, a file-store receipt document that does not read, or a queued request. A host an item
 * of `shownBy` carries the failure for (`unreadableStartItems` sets `drainFailed`) is left to
 * that item: one fault, one item.
 */
export async function drainFailedItems(
  store: DrainFailedItemStore,
  failed: readonly FailedHostDrain[],
  shownBy: readonly UnreadableStartQueueItem[]
): Promise<DrainFailedQueueItem[]> {
  const shown = new Set(
    shownBy.flatMap(item => (item.drainFailed === undefined ? [] : [item.start.hostId]))
  );
  const unshown = failed.filter(host => !shown.has(host.hostId));
  if (unshown.length === 0) return [];
  // Off no host: every queued request, in queue order.
  const queued = await store.listQueuedStartsOffHosts([]);
  const items: DrainFailedQueueItem[] = [];
  for (const host of unshown) {
    const starts: WaitingStart[] = [
      ...(await store.listPendingStartBindings({ hostId: host.hostId })).map(pendingStart),
      ...queued
        .filter(request => request.hostId === host.hostId)
        .map(({ requestId, resource }) => ({ kind: 'queued' as const, requestId, resource })),
    ];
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

/**
 * A pending binding as a waiting start. One that does not read still waits, with no workflow to
 * name; the host's cause names it. A file-store document whose own fields do not read names no
 * receipt or binding, only its file, and fails every host's drain until it is repaired or
 * removed.
 */
function pendingStart(binding: PendingStartBindingInspection): WaitingStart {
  if ('document' in binding) {
    const { document, receiptId, bindingId } = binding;
    return receiptId === undefined || bindingId === undefined
      ? { kind: 'damaged_receipt', document }
      : { kind: 'trigger', receiptId, bindingId, workflow: null };
  }
  const { receiptId, bindingId, intent } = binding;
  return { kind: 'trigger', receiptId, bindingId, workflow: intent?.launch.workflowName ?? null };
}
