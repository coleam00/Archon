/**
 * The one rule for recording a merge the forge reported on an item: the merge, as `item
 * merge-record` records it, and the landing branch, as `landing record` does. Every writer of
 * a reported merge calls it: `item merge-record` given the landing branch, which a run's
 * `pr.merge` (`archon forge`) records through, a run's end that reads the merge of the item's
 * change (`observeItemMerge`), and the host's read of a pull request that a hold waits for or
 * an item without an active run left unmerged (`readAwaitedPullRequests`). The store keeps the first merge, and a landing is written only
 * when the item has none, so no writer's landing is ever replaced. A repeat, a pack that still
 * calls `recordMerge` afterwards, or a merge of another change changes neither.
 */
import type { z } from 'zod';
import type { IWorkflowStore } from './store';
import type { forgeMergeRecordSchema, ItemMergeRecorded } from './schemas/item-merge';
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

/** What was written; see `forgeMergeRecordSchema`. */
export type ForgeMergeRecord = z.infer<typeof forgeMergeRecordSchema>;

/** The merge the store holds after the record, and what the record wrote. */
export interface ForgeMergeRecorded {
  merged: ItemMergeRecorded;
  outcome: ForgeMergeRecord;
}

export async function recordForgeMerge(
  store: Pick<IWorkflowStore, 'recordItemMerge' | 'getItemLanding' | 'recordItemLanding'>,
  item: { projectKey: string; key: string; id: string },
  { change, commit, at, branch }: ForgeMergeFacts,
  source: { via: RecordSurface; fromRun: AttentionAnsweringRun | null }
): Promise<ForgeMergeRecorded> {
  const target = { projectKey: item.projectKey, key: item.key };
  const { via, fromRun } = source;
  const merged = await store.recordItemMerge({ ...target, change, commit, at, via, fromRun });
  if (merged === null) throw new Error(`No item '${target.key}' in this project.`);
  const outcome = (value: ForgeMergeRecord): ForgeMergeRecorded => ({ merged, outcome: value });
  // A merge of another change already on the item: its landing is not this change's.
  if (!merged.recorded && merged.merge.change !== change) return outcome('already_recorded');
  // The landing is written only when the item has none. One already there, from an
  // operator's `landing record`, an earlier record or any other writer, is kept. A
  // missing one is filled: `item merge-record` without a branch writes none, and a run can
  // stop between the two writes.
  if ((await store.getItemLanding(item.id)) !== null)
    return outcome(merged.recorded ? 'landing_kept' : 'already_recorded');
  await store.recordItemLanding({ ...target, branch, fromRun });
  return outcome('recorded');
}
