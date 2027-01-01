/**
 * What one failed run that cannot be resumed says of itself, read on its own: why, and the way on,
 * by the rules attention lists and words failures by. It also answers for a run attention does not
 * list: a sub-run, one whose work is already being done again, or one whose failure is closed.
 */
import { refusedResumeLines, type FailedResume, type RefusedResumeWay } from './run-failed-text';
import { isRunFailureHidden, type RunFailureVisibilityStore } from './run-failure-visibility';
import { runFailureEnded } from './schemas/item-role';
import { restartFrom } from './schemas/restart-from';
import { isSubrun, type WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { isOutcomeUnknownRun } from './unknown-outcome';

export type RefusedResumeStore = RunFailureVisibilityStore & Pick<IWorkflowStore, 'readRunRepair'>;

export interface RefusedResume {
  /** Why the run cannot be resumed, then the way on, for an operator to read. */
  lines: string[];
  /** The way on is a restart from the run's record. */
  restartable: boolean;
}

/** What failed run `run` says when `resume` (`readFailedResume`) refuses one; null when it does not. */
export async function readRefusedResume(
  store: RefusedResumeStore,
  run: WorkflowRun,
  resume: FailedResume
): Promise<RefusedResume | null> {
  if (run.status !== 'failed' || resume.resumeRefusal === null) return null;
  const on = await wayOn(store, run);
  return {
    lines: refusedResumeLines(run.id, resume, on),
    restartable: on.way === 'start_again' && on.restart === 'record',
  };
}

async function wayOn(store: RefusedResumeStore, run: WorkflowRun): Promise<RefusedResumeWay> {
  // First: attention lists an unknown outcome whatever else holds, a sub-run's included.
  if (isOutcomeUnknownRun(run)) return { way: 'unknown_outcome' };
  if (isSubrun(run)) return { way: 'sub_run', parentRunId: run.parent_run_id };
  const repair = await store.readRunRepair(run.id);
  if (repair !== null) return { way: 'repaired', repair };
  if (runFailureEnded(run) || (await isRunFailureHidden(store, run))) return { way: 'closed' };
  return { way: 'start_again', restart: restartFrom(run), separate: run.item_id === null };
}
