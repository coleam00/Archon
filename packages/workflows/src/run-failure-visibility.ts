/**
 * Whether a failed run listed by `listRunFailures` is hidden from attention because its item
 * needs nothing more. Ordinary failures leave attention whenever the item is closed (ended or
 * merged). A launch failure ran no node, so a post-merge or post-end stage stays listed until
 * restarted or abandoned; a launch failure carrying `checkout_handoff` whose source run
 * (`checkout_handoff.runId`) ended before the item's recorded merge (`merge.at`), however, was
 * handing on a pre-merge branch (a restart keeps that same hand-off), so once the merge is
 * recorded there is nothing left on that branch to continue and it leaves attention too.
 */
import { readRunStopReason } from './schemas/run-metadata';
import { tryReadCheckoutHandoff } from './schemas/start-checkout';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { readOwnClose } from './work-order';

export type RunFailureVisibilityStore = Parameters<typeof readOwnClose>[0] &
  Pick<IWorkflowStore, 'getWorkflowRun'>;

/** Whether `run` failed at launch, before its first node (`failWorkflowRun`'s `launch_failed`). */
function isLaunchFailure(run: WorkflowRun): boolean {
  return readRunStopReason(run.metadata)?.reason === 'launch_failed';
}

/**
 * Whether `run`'s `checkout_handoff` came from a run on the same item that ended before the
 * item's recorded merge (`merge.at`). Missing or unreadable hand-off metadata, source runs,
 * end times, or merge timestamps keep the failure listed so post-merge stages stay visible
 * (#7281), while a restart after an outside merge keeps the same pre-merge hand-off and leaves
 * attention (#8469).
 */
async function handoffEndedBeforeMerge(
  store: RunFailureVisibilityStore,
  run: WorkflowRun,
  itemId: string
): Promise<boolean> {
  const handoff = tryReadCheckoutHandoff(run);
  if (handoff === undefined) return false;
  const merge = await store.getItemMerge(itemId);
  if (merge === null || 'type' in merge) return false;
  const mergedAt = Date.parse(merge.at);
  if (!Number.isFinite(mergedAt)) return false;
  const sourceRun = await store.getWorkflowRun(handoff.runId);
  if (sourceRun === null || sourceRun.item_id !== itemId || sourceRun.completed_at === null) {
    return false;
  }
  const endedAt = sourceRun.completed_at.getTime();
  return Number.isFinite(endedAt) && endedAt < mergedAt;
}

/** Whether a failed run from `listRunFailures` should be omitted from `runFailedItems`. */
export async function isRunFailureHidden(
  store: RunFailureVisibilityStore,
  run: WorkflowRun
): Promise<boolean> {
  if (run.item_id === null) return false;
  const closed = await readOwnClose(store, run.item_id);
  if (!isLaunchFailure(run)) return closed !== null;
  return closed === 'merged' && (await handoffEndedBeforeMerge(store, run, run.item_id));
}
