import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import type { RunRecord } from './schemas/restart-from';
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
 * The record of sub-run `run`'s parent, for advice that depends on how the parent is started again
 * (`startAgainOf`). Undefined, without a read, when it has no parent. A parent that is missing or
 * does not read is undefined too, on purpose: what the caller says is about `run`, and a broken
 * parent row must not hide it. The advice then names no restart.
 */
export async function readParentRecord(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  run: Pick<WorkflowRun, 'id' | 'parent_run_id'>
): Promise<RunRecord | undefined> {
  if (run.parent_run_id === null) return undefined;
  try {
    return (await store.getWorkflowRun(run.parent_run_id)) ?? undefined;
  } catch (error) {
    // Not the error itself: that of a row that does not parse can quote what it stores.
    createLogger('workflow.item_of_run').warn(
      {
        runId: run.id,
        parentRunId: run.parent_run_id,
        errorName: error instanceof Error ? error.name : typeof error,
      },
      'workflow.parent_record_unreadable'
    );
    tellOperator(`Run ${run.parent_run_id}, which started run ${run.id}, cannot be read.`);
    return undefined;
  }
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
