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

/** The store reads the starts waiting on a host need. */
export type WaitingStartStore = Pick<
  IWorkflowStore,
  'listPendingStartBindings' | 'listQueuedStartsOffHosts' | 'listStartsNotPrepared'
>;

export type WaitingStart = DrainFailedQueueItem['starts'][number];

/**
 * The starts waiting for a drain of each of `hostIds`: its binding starts not yet prepared (the
 * store's default bound of them), then its queued requests in queue order. A file-store receipt
 * document that does not read is on every host, since it fails every host's drain.
 */
export async function waitingStartsByHost(
  store: WaitingStartStore,
  hostIds: readonly string[]
): Promise<Map<string, WaitingStart[]>> {
  const waiting = new Map<string, WaitingStart[]>();
  if (hostIds.length === 0) return waiting;
  // Off no host: every queued request, in queue order.
  const queued = await store.listQueuedStartsOffHosts([]);
  for (const hostId of hostIds)
    waiting.set(hostId, [
      ...(await store.listPendingStartBindings({ hostId })).map(pendingStart),
      ...queued
        .filter(request => request.hostId === hostId)
        .map(({ requestId, resource }) => ({ kind: 'queued' as const, requestId, resource })),
    ]);
  return waiting;
}

/**
 * One item per host: for each among `failed`, every start that still waits there (a binding
 * start not yet prepared, which a run end on a replaced engine leaves, a binding whose stored row
 * does not read, a file-store receipt document that does not read, or a queued request); for any
 * other, only its starts that say why they were not prepared (`listStartsNotPrepared`). A failed
 * host an item of `shownBy` carries the failure for (`unreadableStartItems` sets `drainFailed`)
 * counts as the second kind: its failure is that item's.
 */
export async function drainFailedItems(
  store: WaitingStartStore,
  failed: readonly FailedHostDrain[],
  shownBy: readonly UnreadableStartQueueItem[]
): Promise<DrainFailedQueueItem[]> {
  const shown = new Set(
    shownBy.flatMap(item => (item.drainFailed === undefined ? [] : [item.start.hostId]))
  );
  const unshown = failed.filter(host => !shown.has(host.hostId));
  const waiting = await waitingStartsByHost(
    store,
    unshown.map(host => host.hostId)
  );
  const items: DrainFailedQueueItem[] = [];
  for (const host of unshown) {
    const starts = waiting.get(host.hostId) ?? [];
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
        starts.map(({ startId, receiptId, bindingId, workflow, reason }) => ({
          kind: 'trigger',
          startId,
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
      : {
          kind: 'trigger',
          startId: binding.startId ?? null,
          receiptId,
          bindingId,
          workflow: null,
          reason: null,
        };
  }
  const { startId, receiptId, bindingId, intent, error } = binding;
  const workflow = intent?.launch.workflowName ?? null;
  return { kind: 'trigger', startId, receiptId, bindingId, workflow, reason: error };
}

/** A receipt document that does not read, wherever a waiting start is described. */
export const damagedReceiptText = (path: string): string =>
  `receipt document ${path} does not read; repair or remove it`;
