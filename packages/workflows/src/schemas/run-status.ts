/**
 * Run and step lifecycle statuses, and the terminal-status vocabulary derived from them.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// WorkflowRunStatus
// ---------------------------------------------------------------------------

/**
 * `'paused'` is treated as a still-live status for in-flight sibling node streaming:
 * a concurrent gate pausing the run must not tear down an unrelated node's
 * already-streaming output in the same topological layer. See
 * `shouldContinueStreamingForStatus` in dag/run-control.ts, which encodes this policy.
 */
export const workflowRunStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled',
  'paused',
]);

export type WorkflowRunStatus = z.infer<typeof workflowRunStatusSchema>;

// ---------------------------------------------------------------------------
// WorkflowRunOutcome
// ---------------------------------------------------------------------------

/**
 * The boolean form of a run's outcome, independent from engine-owned lifecycle status.
 * Null on a run means it has not completed, or its workflow declares no boolean
 * `returns.outcome`; it never means failure.
 */
export const workflowRunOutcomeSchema = z.enum(['succeeded', 'failed']);

export type WorkflowRunOutcome = z.infer<typeof workflowRunOutcomeSchema>;

/**
 * The outcome a run completed with, as its `returns.outcome` declared it. Written only in
 * the write that completes the run: `completed_outcome` holds `value` for both forms, and
 * the older `outcome` column holds it for the boolean form only, whose column constraint
 * admits nothing else.
 */
export type RunCompletedOutcome =
  | { readonly kind: 'boolean'; readonly value: WorkflowRunOutcome }
  | { readonly kind: 'enum'; readonly value: string };

/**
 * The narrow tuple behind `TERMINAL_WORKFLOW_STATUSES`. It exists only so
 * `RunTerminalStatus` can be derived from the same list the runtime checks
 * against — the exported constant keeps its widened element type because
 * callers pass an arbitrary `WorkflowRunStatus` to `.includes()`.
 */
const TERMINAL_STATUS_TUPLE = ['completed', 'failed', 'cancelled'] as const;
export const terminalWorkflowRunStatusSchema =
  workflowRunStatusSchema.extract(TERMINAL_STATUS_TUPLE);

/** Statuses that indicate a run has finished and cannot transition further. */
export const TERMINAL_WORKFLOW_STATUSES: readonly WorkflowRunStatus[] = TERMINAL_STATUS_TUPLE;

/** A finished run's status — the narrow half of `TERMINAL_WORKFLOW_STATUSES`. */
export type RunTerminalStatus = (typeof TERMINAL_STATUS_TUPLE)[number];

/** Persisted terminal event names; every terminal status must have one. */
export const TERMINAL_RUN_EVENT_TYPE = {
  completed: 'workflow_completed',
  failed: 'workflow_failed',
  cancelled: 'workflow_cancelled',
} as const satisfies { [Status in RunTerminalStatus]: `workflow_${Status}` };

export const TERMINAL_RUN_EVENT_TYPES: readonly (typeof TERMINAL_RUN_EVENT_TYPE)[RunTerminalStatus][] =
  Object.values(TERMINAL_RUN_EVENT_TYPE);

export function terminalRunStatusForEventType(eventType: string): RunTerminalStatus | undefined {
  return TERMINAL_STATUS_TUPLE.find(status => TERMINAL_RUN_EVENT_TYPE[status] === eventType);
}

/** Narrowing membership test for `TERMINAL_WORKFLOW_STATUSES`. */
export function isTerminalRunStatus(status: WorkflowRunStatus): status is RunTerminalStatus {
  return TERMINAL_STATUS_TUPLE.some(terminal => terminal === status);
}

/**
 * Statuses of a run that has not finished: every status that is not terminal, so a status
 * added to the schema is live or terminal, never neither.
 */
export const LIVE_WORKFLOW_STATUSES: readonly [WorkflowRunStatus, ...WorkflowRunStatus[]] = z
  .tuple([workflowRunStatusSchema], workflowRunStatusSchema)
  .parse(workflowRunStatusSchema.exclude(TERMINAL_STATUS_TUPLE).options);

/** Cancellation leaves these statuses untouched; failed runs remain cancellable because they can resume. */
export const CANCELLATION_NOOP_WORKFLOW_STATUSES: readonly WorkflowRunStatus[] =
  workflowRunStatusSchema.extract(['completed', 'cancelled']).options;

/** The narrow tuple behind `RESUMABLE_WORKFLOW_STATUSES`, as `TERMINAL_STATUS_TUPLE` is for the terminal set. */
const RESUMABLE_STATUS_TUPLE = ['failed', 'paused'] as const;
const resumableWorkflowRunStatusSchema = workflowRunStatusSchema.extract(RESUMABLE_STATUS_TUPLE);

/** Statuses that allow a user to resume execution. */
export const RESUMABLE_WORKFLOW_STATUSES: readonly WorkflowRunStatus[] =
  resumableWorkflowRunStatusSchema.options;

/** A resumable run's status — the narrow half of `RESUMABLE_WORKFLOW_STATUSES`. */
export type RunResumableStatus = (typeof RESUMABLE_STATUS_TUPLE)[number];

/** Narrowing membership test for `RESUMABLE_WORKFLOW_STATUSES`; takes `string` because db rows hold one. */
export function isResumableRunStatus(status: string): status is RunResumableStatus {
  return resumableWorkflowRunStatusSchema.safeParse(status).success;
}
