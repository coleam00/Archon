/**
 * The item a run's root is on, within the selected chat project, for the merge or change a
 * run's forge call records (`forge-merge-record.ts`).
 */
import type { CliReaders } from '../utils/command-host';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { readRunItemId } from '@archon/workflows/item-of-run';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { inheritedWorkflowCodebase } from './workflow-shared';

/** The run is on no item, or there is no such run; thrown before any write. */
export class NoRunItemError extends Error {
  constructor(readonly runId: string) {
    super(`Run '${runId}' is not on an item.`);
    this.name = 'NoRunItemError';
  }
}

/** The item the run's root is on; throws `NoRunItemError` when there is none. */
export async function resolveRunItem(host: CliReaders, runId: string): Promise<WorkflowItem> {
  const { store } = host.deps;
  // The root's item, the same walk `readItemOfRun` and the open-work inbox use.
  const itemId = await readRunItemId(store, runId);
  const item = itemId === null ? null : await store.getItem(itemId);
  if (!item) throw new NoRunItemError(runId);
  const selected = await inheritedWorkflowCodebase(host);
  if (selected && projectRefForCodebase(selected).key !== item.projectKey)
    throw new Error(
      'This operation is outside the selected chat project. Use /setproject to change projects.'
    );
  return item;
}
