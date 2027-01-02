import { z } from 'zod';
import { OPERATOR_START_BINDING_ID, readResourceStartOrigin } from './resource-start';
import { readWorkflowSourceState } from './run-metadata';
import { PR_HEAD_METADATA_KEY } from './start-checkout';
import { isSubrun, type WorkflowRun } from './workflow-run';

/** Where a top-level run is started again; see `startAgainOf`. */
export const restartFromSchema = z.enum(['record', 'binding', 'operator']);
export type RestartFrom = z.infer<typeof restartFromSchema>;

/** What the advice to start a run again reads of it: what decides the way on, and its names. */
export type RunRecord = Pick<
  WorkflowRun,
  'id' | 'workflow_name' | 'codebase_id' | 'parent_run_id' | 'metadata'
>;
type DecidingRecord = Pick<RunRecord, 'parent_run_id' | 'metadata'>;

/** What starts the work of a run again; see `startAgainOf`. */
export type StartAgain =
  | { from: RestartFrom }
  /** `detail` is why its source record does not read. */
  | { from: 'superseding_run'; detail: string }
  /** `parentRunId` is null once the parent was deleted. */
  | { from: 'parent'; parentRunId: string | null };

/**
 * The one rule for whether a run can be started again from its record, and if not, what starts its
 * work again. The restart and every text that names one ask it. It reads the record alone: a
 * refusal that depends on the moment or the host, such as a run that has not ended, is the
 * restart's own (`restartOfRun` in core).
 *
 * - `parent`: a `workflow:` sub-run, which restarted alone would run outside its parent.
 * - `binding`, `operator`: a run started on a pull request's head, an unreadable head record
 *   included. No restart fetches a head, so it would run on the base branch. What started it reads
 *   the head again: a new event for its binding, or a new request when no binding started it.
 * - `superseding_run`: a run whose source record cannot be read, so where it was meant to start is
 *   not known. A new run of its workflow reads the definitions as they are now.
 * - `record`: any other run (`workflow restart`).
 */
export function startAgainOf(run: DecidingRecord): StartAgain {
  if (isSubrun(run)) return { from: 'parent', parentRunId: run.parent_run_id };
  if (run.metadata[PR_HEAD_METADATA_KEY] !== undefined)
    return {
      from:
        readResourceStartOrigin(run.metadata)?.bindingId === OPERATOR_START_BINDING_ID
          ? 'operator'
          : 'binding',
    };
  const source = readWorkflowSourceState(run.metadata);
  return source.kind === 'unreadable'
    ? { from: 'superseding_run', detail: source.detail }
    : { from: 'record' };
}

/** `startAgainOf` as an attention item's `restart` says it: absent when it has no value for it. */
export function restartValueOf(run: DecidingRecord): RestartFrom | undefined {
  const { from } = startAgainOf(run);
  return from === 'parent' || from === 'superseding_run' ? undefined : from;
}
