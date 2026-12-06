/**
 * Why a run is paused, recorded in run metadata by the same write that pauses it
 * (`PAUSE_CAUSE_METADATA_KEY`). Resume reads it to tell a run that paused at a node that
 * waits on purpose from one that paused because something failed: the earlier pause
 * contexts (`approval`, `wait`, `source_release`) can outlive the pause they belonged to,
 * so they cannot answer that question. Failing a run removes the key.
 *
 * `operator` is an operator's pause (`archon workflow pause`), taken at a node boundary.
 * It asks nothing and continues only on an explicit resume.
 *
 * `queued_resume` is a failed run an operator resumed while its resource was full: it waits
 * paused, with its place in the resource's queue (`readCapacityWait`), until a continuation
 * host resumes it (`queuedResume`). It retries what failed, as the operator's resume would have.
 * Until that resume is admitted it holds what the failed run held, nothing: no checkout, no
 * item and no place under the run limit, only its queue place. Every read of what live runs
 * hold leaves it out (`holdsWorkflowPath`, `heldCheckouts`, and core's `queuedResumeCondition`).
 */
import { z } from 'zod';
import { readCapacityWait, readSourceRelease } from './run-metadata';
import type { ApprovalContext, WorkflowRun, WorkflowWaitContext } from './workflow-run';

export const PAUSE_CAUSE_METADATA_KEY = 'pause_cause';

export const pauseCauseSchema = z.enum([
  'wait',
  'gate',
  'child',
  'quota',
  'source_release',
  'operator',
  'queued_resume',
]);
export type PauseCause = z.infer<typeof pauseCauseSchema>;

/** The cause a wait pause records: a provider-limit wait is a failure, every other wait is not. */
export function pauseCauseOfWait(wait: WorkflowWaitContext): PauseCause {
  return wait.kind === 'quota' ? 'quota' : 'wait';
}

/** The cause a gate pause records: blocked on children, or a gate someone answers. */
export function pauseCauseOfApproval(approval: ApprovalContext): PauseCause {
  return approval.type === 'child_workflow' || approval.type === 'fan_out' ? 'child' : 'gate';
}

/**
 * The recorded cause, or undefined when the run carries none (paused by an older binary,
 * or never paused) or one this binary does not know.
 */
export function readPauseCause(
  metadata: Record<string, unknown> | undefined
): PauseCause | undefined {
  const parsed = pauseCauseSchema.safeParse(metadata?.[PAUSE_CAUSE_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/** True when an operator paused the run (`archon workflow pause`) and it is still paused. */
export function isOperatorPaused(run: Pick<WorkflowRun, 'status' | 'metadata'>): boolean {
  return run.status === 'paused' && readPauseCause(run.metadata) === 'operator';
}

/**
 * The capacity wait of a queued resume (`queued_resume`) still waiting for its slot, the
 * occurrence a continuation host claims it by; undefined for any other run.
 */
export function queuedResume(
  run: Partial<Pick<WorkflowRun, 'status' | 'metadata'>>
): { since: string } | undefined {
  if (run.status !== 'paused' || readPauseCause(run.metadata) !== 'queued_resume') return undefined;
  const wait = readCapacityWait(run.metadata);
  return wait === undefined ? undefined : { since: wait.since };
}

/**
 * True when a paused run's `approval` and `wait` contexts do not describe its current
 * pause. A source release, an operator pause and a queued resume leave the earlier contexts
 * on the row, so any gate or wait beside them is history, and no reader may answer or
 * continue it.
 */
export function pauseContextsAreHistory(run: Pick<WorkflowRun, 'status' | 'metadata'>): boolean {
  return (
    readSourceRelease(run.metadata) !== undefined ||
    isOperatorPaused(run) ||
    (run.status === 'paused' && readPauseCause(run.metadata) === 'queued_resume')
  );
}
