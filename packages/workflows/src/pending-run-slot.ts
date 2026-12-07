import {
  DIRECT_START_HOST_ID,
  resourceStartBlocker,
  type ResourceBlocker,
  type ResourceSlotOccupancy,
} from './resource-start-store';
import { readAdmissionCheckoutGuard, type PreparedWorkflowLaunch } from './schemas/resource-start';

/**
 * What a pending run's slot admission found. `waitFor` clears by itself, so the start waits for
 * it. `checkoutHeldBy` alone refuses the start, as the claim of a run with no `resource:` does.
 */
export interface PendingRunSlot {
  waitFor: ResourceBlocker | null;
  checkoutHeldBy?: string;
}

/**
 * Decide a pending run's slot. A held checkout counts only once nothing else is in the way: the
 * run a full slot waits for is often the one in the checkout. A `mutates_checkout: false` run is
 * never refused its checkout, so it waits out one that a run of the same resource works in.
 */
export function pendingRunSlot(
  slot: ResourceSlotOccupancy,
  launch: PreparedWorkflowLaunch,
  itemId: string | null
): PendingRunSlot {
  const blockerIn = (occupancy: ResourceSlotOccupancy): ResourceBlocker | null =>
    resourceStartBlocker(occupancy, launch, DIRECT_START_HOST_ID, itemId);
  const blocker = blockerIn(slot);
  if (blocker?.kind !== 'run' || !readAdmissionCheckoutGuard(launch)) return { waitFor: blocker };
  const waitFor = blockerIn({
    ...slot,
    heldCheckouts: new Map(),
    foreignHeldCheckouts: new Map(),
  });
  return waitFor ? { waitFor } : { waitFor: null, checkoutHeldBy: blocker.id };
}
