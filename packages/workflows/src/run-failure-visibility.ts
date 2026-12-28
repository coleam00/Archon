/**
 * Whether a failed run listed by `listRunFailures` is hidden from attention because its item
 * needs nothing more. Ordinary failures leave attention whenever the item is closed (ended or
 * merged). A launch failure ran no node, so a post-merge or post-end stage stays listed until
 * restarted or abandoned; a launch failure carrying `checkout_handoff` that started strictly
 * before the item's recorded merge time (`merge.at`), however, was waiting on a prior run's
 * branch before the change landed, so once that merge is recorded there is nothing left on
 * that branch to continue and it leaves attention too.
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
 * Whether `run`'s item has a readable merge whose merge time (`merge.at`) is strictly later
 * than `run.started_at`. An unreadable merge row or an unparseable timestamp reads as not
 * hiding the failure, and a run started at or after the merge stays listed (#7281).
 */
async function mergedAfterRunStarted(
  store: RunFailureVisibilityStore,
  run: WorkflowRun
): Promise<boolean> {
  if (run.item_id === null) return false;
  const merge = await store.getItemMerge(run.item_id);
  if (merge === null || 'type' in merge) return false;
  const mergedAt = Date.parse(merge.at);
  const startedAt = run.started_at.getTime();
  return Number.isFinite(mergedAt) && Number.isFinite(startedAt) && startedAt < mergedAt;
}

/** Whether a failed run from `listRunFailures` should be omitted from `runFailedItems`. */
export async function isRunFailureHidden(
  store: RunFailureVisibilityStore,
  run: WorkflowRun
): Promise<boolean> {
  if (isLaunchFailure(run)) {
    return hasCheckoutHandoff(run) && (await mergedAfterRunStarted(store, run));
  }
  return run.item_id !== null && (await readOwnClose(store, run.item_id)) !== null;
}
