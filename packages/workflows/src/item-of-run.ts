import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

/**
 * The top-level run `runOrId` is part of, itself when it has no parent; null when the
 * ancestry is unreadable. `parent_run_id` names a run that already exists and is written
 * only when a run is created, so the walk cannot loop.
 */
export async function readRootRun(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  runOrId: WorkflowRun | string
): Promise<WorkflowRun | null> {
  let run = typeof runOrId === 'string' ? await store.getWorkflowRun(runOrId) : runOrId;
  while (run !== null && run.parent_run_id !== null) {
    run = await store.getWorkflowRun(run.parent_run_id);
  }
  return run;
}

/**
 * The item a run belongs to: the item its root records. A `workflow:` child belongs to its
 * root's item; a continued run (`adopted_from_run_id`) is its own root and keeps its own
 * item. Null when the ancestry is unreadable or the root records no item.
 */
export async function readRunItemId(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  runOrId: WorkflowRun | string
): Promise<string | null> {
  return (await readRootRun(store, runOrId))?.item_id ?? null;
}
