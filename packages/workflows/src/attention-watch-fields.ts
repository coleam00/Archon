/** How a line of the attention stream (`attention-watch.ts`) names its run, project and item. */
import {
  heldRunOf,
  isHeldByRun,
  leftByRun,
  type AttentionQueueItem,
  type RunAttentionQueueItem,
} from './attention-queue';
import type { WorkflowRunDelivery } from './engine-port';
import type { ProjectRef } from './project-ref';
import type { WorkflowRun } from './schemas/workflow-run';
import type { WorkflowEventCursor } from './store';

/** What the queue reports for one run now: its row, its own items, its project. */
export interface RunView {
  run: WorkflowRun;
  items: RunAttentionQueueItem[];
  project: ProjectRef | null;
}

interface RunContext {
  workflow: string | null;
  parentRunId: string | null;
}

export function runContext(run: WorkflowRun | null): RunContext {
  return { workflow: run?.workflow_name ?? null, parentRunId: run?.parent_run_id ?? null };
}

/** The fields of a line about the delivered event's run, from the row the stream read. */
export function lifecycleFields(
  { cursor, event }: WorkflowRunDelivery,
  view: RunView | null
): { cursor: WorkflowEventCursor; project: ProjectRef | null; runId: string } & RunContext {
  return {
    cursor,
    project: view?.project ?? null,
    runId: event.workflow_run_id,
    ...runContext(view?.run ?? null),
  };
}

/** The run fields of a line about `item`, from the run that holds it or the run that left it. */
export function itemContext(item: AttentionQueueItem): RunContext {
  const run = heldRunOf(item);
  return {
    workflow: run?.workflow ?? leftByRun(item)?.workflow ?? null,
    parentRunId: run?.parentRunId ?? null,
  };
}

/** How a line names an item that closed. */
export function closedItemFields(
  item: AttentionQueueItem
): { ref: string; runId?: string } & RunContext {
  return {
    ref: item.ref,
    ...(isHeldByRun(item) ? { runId: item.run.id } : {}),
    ...itemContext(item),
  };
}
