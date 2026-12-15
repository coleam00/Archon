/**
 * The one rule for recording a merge the forge reported on an item: the merge, as `workflow
 * merged` records it, and the landing branch, as `workflow landing` does. Both writers of a
 * reported merge call it: a run's `pr.merge` (`archon forge`), and a run's end that reads
 * the merge of the item's change (`observeItemMerge`). The store keeps the first merge, and
 * a landing is written only when the item has none, so no writer's landing is ever
 * replaced. A repeat, a pack that still calls `recordMerge` afterwards, or a merge of
 * another change changes no record.
 */
import type { IWorkflowStore } from './store';
import type { RecordSurface } from './schemas/record-surface';
import type { AttentionAnsweringRun } from './schemas/run-wait';

/** What the forge reported about the merge. */
export interface ForgeMergeFacts {
  /** The merged pull request's URL. */
  change: string;
  commit: string | null;
  /** When the forge says the change merged: ISO, with an offset. */
  at: string;
  /** The base branch the change landed on. */
  branch: string;
}

/**
 * `recorded`: the merge and the landing are written. `landing_kept`: the merge is written,
 * and the landing the item already had is kept. `already_recorded`: the item already has
 * its merge and landing, or a merge of another change, so nothing is written.
 */
export type ForgeMergeRecord = 'recorded' | 'landing_kept' | 'already_recorded';

export async function recordForgeMerge(
  store: Pick<IWorkflowStore, 'recordItemMerge' | 'getItemLanding' | 'recordItemLanding'>,
  item: { projectKey: string; key: string; id: string },
  { change, commit, at, branch }: ForgeMergeFacts,
  source: { via: RecordSurface; fromRun: AttentionAnsweringRun | null }
): Promise<ForgeMergeRecord> {
  const target = { projectKey: item.projectKey, key: item.key };
  const { via, fromRun } = source;
  const recorded = await store.recordItemMerge({ ...target, change, commit, at, via, fromRun });
  if (recorded === null) throw new Error(`No item '${target.key}' in this project.`);
  // A merge of another change already on the item: its landing is not this change's.
  if (!recorded.recorded && recorded.merge.change !== change) return 'already_recorded';
  // The landing is written only when the item has none. One already there, from an
  // operator's `workflow landing`, an earlier record or any other writer, is kept. A
  // missing one is filled: `item merge-record` writes none, and a run can stop between the
  // two writes.
  if ((await store.getItemLanding(item.id)) !== null)
    return recorded.recorded ? 'landing_kept' : 'already_recorded';
  await store.recordItemLanding({ ...target, branch, fromRun });
  return 'recorded';
}
