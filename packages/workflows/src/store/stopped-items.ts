import type { RunTimer } from '../schemas/item-role';
import type { WorkflowRun } from '../schemas/workflow-run';

/**
 * What a read of stops and failures covers (`IWorkflowStore.listStoppedItemRuns`,
 * `listRunFailures`): those among `runs`, and on each item in `items` its open failures and the
 * stop its last step (not an `observes: true` run) left. For `listRunFailures` a run also covers the
 * runs of the same failure (its restarts, the runs that supersede it, and those it repairs) and, on
 * no item, the other open failures of its timer. A reader names the items whose stops a change may
 * show or hide (`itemsAffectedBy`).
 */
export interface StoppedItemRunsScope {
  runs: readonly string[];
  items: readonly string[];
}

/**
 * One entry of `IWorkflowStore.listRunFailures`: a failed run, or, for a timer on no item, the
 * newest of its failed runs, with how many of its failures are open and when the first ended. The
 * timer's next run that completes, or abandoning `run`, ends them all. Any other failure on no item
 * ends when its restart, its resume or a run that supersedes it completes, or it is abandoned. None
 * is listed while a repair of it waits or runs.
 */
export interface RunFailure {
  run: WorkflowRun;
  timer?: RunTimer & { count: number; firstFailedAt: string };
}
