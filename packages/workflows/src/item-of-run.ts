import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

export class WorkflowRunAncestryCycleError extends Error {
  constructor(readonly ancestorRunId: string) {
    super(`Cyclic workflow run ancestry at ${ancestorRunId}`);
    this.name = 'WorkflowRunAncestryCycleError';
  }
}

/**
 * The item a run belongs to: its own `item_id` when it records one, else the nearest
 * ancestor that does. Null when its ancestry or the nearest recorded item is unavailable.
 * Cyclic ancestry rejects the read. A `workflow:` child records none, so it reads its root's.
 */
export async function readRunItemId(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  runOrId: WorkflowRun | string
): Promise<string | null> {
  let run = typeof runOrId === 'string' ? await store.getWorkflowRun(runOrId) : runOrId;
  if (run === null) return null;
  const seen = new Set<string>([run.id]);
  while (run.item_id === null && run.parent_run_id !== null) {
    if (seen.has(run.parent_run_id)) throw new WorkflowRunAncestryCycleError(run.parent_run_id);
    seen.add(run.parent_run_id);
    const parent = await store.getWorkflowRun(run.parent_run_id);
    if (parent === null) return null;
    run = parent;
  }
  return run.item_id;
}
