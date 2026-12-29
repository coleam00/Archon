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

/** The store reads the starts waiting on a host need. */
export type WaitingStartStore = Pick<
  IWorkflowStore,
  'listPendingStartBindings' | 'listQueuedStartsOffHosts'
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
 * One item per host among `failed` on which a start still waits: a binding start not yet
 * prepared, which a run end on a replaced engine leaves, a binding whose stored row does not
 * read, a file-store receipt document that does not read, or a queued request. A host an item
 * of `shownBy` carries the failure for (`unreadableStartItems` sets `drainFailed`) is left to
 * that item: one fault, one item.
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

/** A receipt document that does not read, wherever a waiting start is described. */
export const damagedReceiptText = (path: string): string =>
  `receipt document ${path} does not read; repair or remove it`;
