/**
 * How the work of one failed run goes on, read for that run alone, by the rules attention lists
 * and words failures by. It also answers for a run attention does not list: a sub-run, one whose
 * work is already being done again, or one whose failure is closed.
 * `failedRunWayOnLines` words it.
 */
import { z } from 'zod';
import {
  FAILURE_CLOSED_TEXT,
  failedRunWayOnLines,
  type FailedResume,
  type FailedRunWay,
  type FailedRunWayOn,
} from './run-failed-text';
import { isRunFailureHidden, type RunFailureVisibilityStore } from './run-failure-visibility';
import { runFailureEnded } from './schemas/item-role';
import { restartValueOf, startAgainOf } from './schemas/restart-from';
import type { RunRepair } from './schemas/start-acceptance';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { isOutcomeUnknownRun } from './unknown-outcome';

export type FailedRunWayOnStore = RunFailureVisibilityStore &
  Pick<IWorkflowStore, 'readRunRepair' | 'readFailureCarrier'>;

/** The way on for failed run `run`, whose `resume` is `readFailedResume`'s; null for any other run. */
export async function readFailedRunWayOn(
  store: FailedRunWayOnStore,
  run: WorkflowRun,
  resume: FailedResume
): Promise<FailedRunWayOn | null> {
  if (run.status !== 'failed') return null;
  const repair = await store.readRunRepair(run.id);
  return { resume, repair, on: await wayOf(store, run, repair) };
}

async function wayOf(
  store: FailedRunWayOnStore,
  run: WorkflowRun,
  repair: RunRepair | null
): Promise<FailedRunWay> {
  // First: attention lists an unknown outcome whatever else holds, a sub-run's included.
  if (isOutcomeUnknownRun(run)) return { way: 'unknown_outcome' };
  const again = startAgainOf(run);
  if (again.from === 'parent') return { way: 'sub_run', parentRunId: again.parentRunId };
  if (repair !== null) return { way: 'repaired', repair };
  if (await isRunFailureHidden(store, run)) return { way: 'closed' };
  if (!runFailureEnded(run))
    return { way: 'start_again', restart: restartValueOf(run), separate: run.item_id === null };
  // A later run of the same work ends this failure also when it fails, and then work is left.
  const carrier = await store.readFailureCarrier(run.id);
  return carrier === null || (await hasNothingLeft(store, carrier))
    ? { way: 'closed' }
    : { way: 'carried_on', runId: carrier };
}

/** Whether failed run `runId` is gone, or its item needs nothing more, so attention lists it no more. */
async function hasNothingLeft(store: FailedRunWayOnStore, runId: string): Promise<boolean> {
  const run = await store.getWorkflowRunForAttention(runId);
  if (run === null) return true;
  // Attention lists a row it cannot read, and an unknown outcome, whatever the item says.
  if ('type' in run || isOutcomeUnknownRun(run)) return false;
  return isRunFailureHidden(store, run);
}

export const refusedResumeSchema = z.object({
  /** Why the run cannot be resumed, then the way on, for an operator to read. */
  lines: z.array(z.string()),
  /** The way on is a restart from the run's record. */
  restartable: z.boolean(),
});
export type RefusedResume = z.infer<typeof refusedResumeSchema>;

/** What a failed run that cannot be resumed says of itself; null for any other run. */
export function refusedResume(
  runId: string,
  wayOn: FailedRunWayOn | null,
  view?: Parameters<typeof failedRunWayOnLines>[2]
): RefusedResume | null {
  if (wayOn === null || wayOn.resume.resumeRefusal === null) return null;
  const { on } = wayOn;
  return {
    lines: failedRunWayOnLines(runId, wayOn, view),
    restartable: on.way === 'start_again' && on.restart === 'record',
  };
}

/** That nothing is left to do for a failed run, resumable or not; null while something is. */
export const failureClosed = (wayOn: FailedRunWayOn | null): string | null =>
  wayOn?.on.way === 'closed' ? FAILURE_CLOSED_TEXT : null;
