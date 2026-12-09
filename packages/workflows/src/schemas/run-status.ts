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
 * The one place a run status is classified as live (not finished) or terminal (finished
 * and unable to transition further). `satisfies` makes a schema status left out of it a
 * compile error, so every list, type and guard below follows from this record.
 */
const RUN_STATUS_PHASE = {
  pending: 'live',
  running: 'live',
  paused: 'live',
  completed: 'terminal',
  failed: 'terminal',
  cancelled: 'terminal',
} as const satisfies Record<WorkflowRunStatus, 'live' | 'terminal'>;

type RunStatusIn<Phase extends 'live' | 'terminal'> = {
  [Status in WorkflowRunStatus]: (typeof RUN_STATUS_PHASE)[Status] extends Phase ? Status : never;
}[WorkflowRunStatus];

/** A finished run's status — the narrow half of `TERMINAL_WORKFLOW_STATUSES`. */
export type RunTerminalStatus = RunStatusIn<'terminal'>;

/** A run that has not finished — the narrow half of `LIVE_WORKFLOW_STATUSES`. */
export type LiveRunStatus = RunStatusIn<'live'>;

/** Narrowing membership test for `TERMINAL_WORKFLOW_STATUSES`. */
export function isTerminalRunStatus(status: WorkflowRunStatus): status is RunTerminalStatus {
  return RUN_STATUS_PHASE[status] === 'terminal';
}

/** Narrowing membership test for `LIVE_WORKFLOW_STATUSES`. */
export function isLiveRunStatus(status: WorkflowRunStatus): status is LiveRunStatus {
  return RUN_STATUS_PHASE[status] === 'live';
}

/**
 * The narrow list behind `TERMINAL_WORKFLOW_STATUSES`, in schema order. The exported
 * constant keeps its widened element type because callers pass an arbitrary
 * `WorkflowRunStatus` to `.includes()`.
 */
const TERMINAL_STATUS_LIST: readonly RunTerminalStatus[] =
  workflowRunStatusSchema.options.filter(isTerminalRunStatus);
export const terminalWorkflowRunStatusSchema =
  workflowRunStatusSchema.extract(TERMINAL_STATUS_LIST);

/** Statuses that indicate a run has finished and cannot transition further. */
export const TERMINAL_WORKFLOW_STATUSES: readonly WorkflowRunStatus[] = TERMINAL_STATUS_LIST;

/** Persisted terminal event names; every terminal status must have one. */
export const TERMINAL_RUN_EVENT_TYPE = {
  completed: 'workflow_completed',
  failed: 'workflow_failed',
  cancelled: 'workflow_cancelled',
} as const satisfies { [Status in RunTerminalStatus]: `workflow_${Status}` };

export const TERMINAL_RUN_EVENT_TYPES: readonly (typeof TERMINAL_RUN_EVENT_TYPE)[RunTerminalStatus][] =
  Object.values(TERMINAL_RUN_EVENT_TYPE);

export function terminalRunStatusForEventType(eventType: string): RunTerminalStatus | undefined {
  return TERMINAL_STATUS_LIST.find(status => TERMINAL_RUN_EVENT_TYPE[status] === eventType);
}

/** Statuses of a run that has not finished, in schema order. */
export const LIVE_WORKFLOW_STATUSES: readonly [WorkflowRunStatus, ...WorkflowRunStatus[]] = z
  .tuple([workflowRunStatusSchema], workflowRunStatusSchema)
  .parse(workflowRunStatusSchema.options.filter(isLiveRunStatus));

/** Cancellation leaves these statuses untouched; failed runs remain cancellable because they can resume. */
export const CANCELLATION_NOOP_WORKFLOW_STATUSES: readonly WorkflowRunStatus[] =
  workflowRunStatusSchema.extract(['completed', 'cancelled']).options;

/** The narrow tuple behind `RESUMABLE_WORKFLOW_STATUSES`; the exported constant keeps its widened type. */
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
