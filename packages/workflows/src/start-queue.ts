/**
 * Which starts of a resource's queue could run now, and what holds one whatever room the slot has:
 * its item, or the resource's items limit. `decideStart` reads the same holders for the start it
 * decides, so a start passed over here is one that decision holds.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { checkoutHolder } from './checkout-keys';
import { itemHolder } from './item-hold';
import { usageLimitHolder } from './provider-usage-limits';
import type { QueuedStart, ResourceSlotOccupancy } from './resource-start-store';
import { observesItemRecorded } from './schemas/item-role';
import type { ItemsLimit } from './schemas/items-limit';
import { readStartProviders } from './schemas/prepared-launch';
import { AdmissionMetadataError, readAdmissionCheckoutGuard } from './schemas/resource-start';
import { queueRankAt } from './schemas/resource-slot';

/** The items limit that holds a start, with the newest run of each item that counts, oldest item first. */
export interface HeldByItemsLimit {
  holds: 'items-limit';
  itemsLimit: ItemsLimit;
  runs: readonly string[];
}

/**
 * The items limit that holds the start, or undefined: the resource has one, as many items as it
 * allows are in work, and this start would begin one more. Work underway on the resource and an
 * item with priority pass, by the start's rank; so do an item that already counts, a start on no
 * item, and one whose run only observes its item.
 */
export function itemsLimitHolder(
  { itemsInWork }: Pick<ResourceSlotOccupancy, 'itemsInWork'>,
  start: Pick<QueuedStart, 'launch' | 'itemId' | 'rank'>
): HeldByItemsLimit | undefined {
  if (itemsInWork === undefined || start.itemId === null) return undefined;
  const { limit, items } = itemsInWork;
  return items.size >= limit &&
    queueRankAt(start.rank) === 'new' &&
    !items.has(start.itemId) &&
    !observesItemRecorded(start.launch.run.metadata)
    ? { holds: 'items-limit', itemsLimit: { limit, inWork: items.size }, runs: [...items.values()] }
    : undefined;
}

/** The run that holds the start's item for its workflow, other than the start's own run. */
export function queuedItemHolder(
  held: ReadonlyMap<string, string>,
  start: Pick<QueuedStart, 'launch' | 'itemId'>
): string | undefined {
  return itemHolder(held, {
    runId: start.launch.run.id,
    workflow: start.launch.run.workflow_name,
    itemId: start.itemId,
  });
}

/** The queued starts whose checkout guard and providers read; a corrupt one is reported. */
export function validQueuedStarts(slot: ResourceSlotOccupancy): QueuedStart[] {
  return slot.queue.filter(start => {
    try {
      readAdmissionCheckoutGuard(start.launch);
      readStartProviders(start.launch);
      return true;
    } catch (error) {
      if (!(error instanceof AdmissionMetadataError)) throw error;
      // Keep the corrupt request inspectable and withdrawable, without letting it
      // stall valid work. Never infer an admission fact from malformed persisted data.
      createLogger('resource-start').error(
        { err: error, requestId: start.id },
        'resource_start.invalid_queued_admission_metadata'
      );
      tellOperator(`Queued start ${start.id} does not start: ${error.message}`);
      return false;
    }
  });
}

/**
 * The queued requests that could run now, in queue order. A request whose checkout or item a
 * live run holds, whose credential waits for a usage limit, or which the items limit holds keeps its
 * place and is passed over until that frees, so FIFO holds per checkout, per item, per limited
 * credential and among new items, and the slot goes to the next request that can run.
 */
export function runnableQueue(slot: ResourceSlotOccupancy): QueuedStart[] {
  return validQueuedStarts(slot).filter(
    start =>
      checkoutHolder(slot, start.launch) === undefined &&
      queuedItemHolder(slot.heldItems, start) === undefined &&
      itemsLimitHolder(slot, start) === undefined &&
      usageLimitHolder(slot.usageLimits, start.launch) === undefined
  );
}
