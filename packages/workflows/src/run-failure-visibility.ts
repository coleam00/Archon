/**
 * Whether a failed run listed by `listRunFailures` is hidden from attention because its item
 * needs nothing more. Ordinary failures leave attention whenever the item is closed (ended or
 * merged). A launch failure ran no node, so a post-merge or post-end stage stays listed until
 * restarted or abandoned; a launch failure carrying `checkout_handoff`, however, was started
 * on a prior run's branch before the change landed, so once the item's merge is recorded there
 * is nothing left on that branch to continue and it leaves attention too.
 */
import { readRunStopReason } from './schemas/run-metadata';
import {
  CHECKOUT_HANDOFF_METADATA_KEY,
  checkoutHandoffRunMetadataSchema,
} from './schemas/start-checkout';
import type { WorkflowRun } from './schemas/workflow-run';
import { readOwnClose } from './work-order';

export type RunFailureVisibilityStore = Parameters<typeof readOwnClose>[0];

/** Whether `run` failed at launch, before its first node (`failWorkflowRun`'s `launch_failed`). */
function isLaunchFailure(run: WorkflowRun): boolean {
  return readRunStopReason(run.metadata)?.reason === 'launch_failed';
}

/** Whether `run` carries a valid `checkout_handoff` from a prior run's branch. */
function hasCheckoutHandoff(run: WorkflowRun): boolean {
  return checkoutHandoffRunMetadataSchema.safeParse(run.metadata[CHECKOUT_HANDOFF_METADATA_KEY])
    .success;
}

/**
 * Whether item `itemId` has a readable merge on record. An unreadable merge row reads as not
 * merged, so it does not hide what is listed.
 */
async function isItemMerged(
  store: RunFailureVisibilityStore,
  itemId: string | null
): Promise<boolean> {
  if (itemId === null) return false;
  const merge = await store.getItemMerge(itemId);
  return merge !== null && !('type' in merge);
}

/** Whether a failed run from `listRunFailures` should be omitted from `runFailedItems`. */
export async function isRunFailureHidden(
  store: RunFailureVisibilityStore,
  run: WorkflowRun
): Promise<boolean> {
  if (isLaunchFailure(run)) {
    return hasCheckoutHandoff(run) && (await isItemMerged(store, run.item_id));
  }
  return run.item_id !== null && (await readOwnClose(store, run.item_id)) !== null;
}
