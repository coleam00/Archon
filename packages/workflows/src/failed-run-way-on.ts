/**
 * How the work of one failed run goes on, read for that run alone, by the rules attention lists
 * and words failures by. It also answers for a run attention does not list: a sub-run, one whose
 * work is already being done again, one that resumes by itself, or one whose failure is closed.
 * `failedRunWayOnLines` words it.
 */
import { z } from 'zod';
import {
  failedRunWayOnLines,
  type FailedResume,
  type FailedRunWay,
  type FailedRunWayOn,
} from './run-failed-text';
import { isRunFailureHidden, type RunFailureVisibilityStore } from './run-failure-visibility';
import { runFailureEnded } from './schemas/item-role';
import { restartFrom } from './schemas/restart-from';
import { pendingScheduledResume } from './schemas/run-wait';
import { isSubrun, type WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { isOutcomeUnknownRun } from './unknown-outcome';

export type FailedRunWayOnStore = RunFailureVisibilityStore & Pick<IWorkflowStore, 'readRunRepair'>;

/** The way on for failed run `run`, whose `resume` is `readFailedResume`'s; null for any other run. */
export async function readFailedRunWayOn(
  store: FailedRunWayOnStore,
  run: WorkflowRun,
  resume: FailedResume
): Promise<FailedRunWayOn | null> {
  return run.status === 'failed' ? { resume, on: await wayOf(store, run, resume) } : null;
}

async function wayOf(
  store: FailedRunWayOnStore,
  run: WorkflowRun,
  { resumeRefusal }: FailedResume
): Promise<FailedRunWay> {
  // First: attention lists an unknown outcome whatever else holds, a sub-run's included.
  if (isOutcomeUnknownRun(run)) return { way: 'unknown_outcome' };
  if (isSubrun(run)) return { way: 'sub_run', parentRunId: run.parent_run_id };
  const repair = await store.readRunRepair(run.id);
  if (repair !== null) return { way: 'repaired', repair };
  const scheduled = resumeRefusal === null ? pendingScheduledResume(run) : undefined;
  if (scheduled !== undefined) return { way: 'scheduled', resumeAt: scheduled.resumeAt };
  if (runFailureEnded(run) || (await isRunFailureHidden(store, run))) return { way: 'closed' };
  return { way: 'start_again', restart: restartFrom(run), separate: run.item_id === null };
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
