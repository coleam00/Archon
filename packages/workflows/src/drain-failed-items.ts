/**
 * The hosts that could not start work waiting on them, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`: the last drain failed while starts wait there, or a
 * fault stopped the preparation of a start. Such a start waits for the next drain or wake pass;
 * without this item it looks like one waiting for its slot. A host's failed drain that an
 * `unreadable_start` item carries is listed by that item instead.
 */
import { drainFailedRef } from './attention-item-refs';
import type { DrainFailedQueueItem, UnreadableStartQueueItem } from './attention-queue';
import type { FailedHostDrain, PendingStartBindingInspection } from './resource-start-store';
import type { IWorkflowStore } from './store';
import { drainCommand } from './trigger-commands';

/** The store reads a failed drain's queue item needs. */
export type DrainFailedItemStore = Pick<
  IWorkflowStore,
  'listPendingStartBindings' | 'listQueuedStartsOffHosts' | 'listStartsNotPrepared'
>;

type WaitingStart = DrainFailedQueueItem['starts'][number];

/**
 * One item per host: for each among `failed`, every start that still waits there (a binding
 * start not yet prepared, which a run end on a replaced engine leaves, a binding whose stored row
 * does not read, a file-store receipt document that does not read, or a queued request); for any
 * other, only its starts that say why they were not prepared (`listStartsNotPrepared`). A failed
 * host an item of `shownBy` carries the failure for (`unreadableStartItems` sets `drainFailed`)
 * counts as the second kind: its failure is that item's.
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
  const items: DrainFailedQueueItem[] = [];
  // Off no host: every queued request, in queue order.
  const queued = unshown.length === 0 ? [] : await store.listQueuedStartsOffHosts([]);
  for (const host of unshown) {
    const starts: WaitingStart[] = [
      ...(await store.listPendingStartBindings({ hostId: host.hostId })).map(pendingStart),
      ...queued
        .filter(request => request.hostId === host.hostId)
        .map(({ requestId, resource }) => ({ kind: 'queued' as const, requestId, resource })),
    ];
    if (starts.length > 0) items.push(hostItem(host, host.failedAt, starts));
  }
  const listed = new Set(unshown.map(host => host.hostId));
  const stopped = (await store.listStartsNotPrepared()).filter(start => !listed.has(start.hostId));
  for (const hostId of new Set(stopped.map(start => start.hostId))) {
    const starts = stopped.filter(start => start.hostId === hostId);
    const since = starts.map(start => start.receivedAt).sort()[0] ?? null;
    items.push(
      hostItem(
        { hostId, cause: null, failedAt: null },
        since,
        starts.map(({ receiptId, bindingId, workflow, reason }) => ({
          kind: 'trigger',
          receiptId,
          bindingId,
          workflow,
          reason,
        }))
      )
    );
  }
  return items;
}

function hostItem(
  host: DrainFailedQueueItem['host'],
  pausedAt: string | null,
  starts: WaitingStart[]
): DrainFailedQueueItem {
  return {
    kind: 'drain_failed',
    ref: drainFailedRef(host.hostId),
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt,
    host,
    starts,
    drainWith: drainCommand(host.hostId),
  };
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
      : { kind: 'trigger', receiptId, bindingId, workflow: null, reason: null };
  }
  const { receiptId, bindingId, intent, error } = binding;
  const workflow = intent?.launch.workflowName ?? null;
  return { kind: 'trigger', receiptId, bindingId, workflow, reason: error };
}
