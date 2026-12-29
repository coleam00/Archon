import { z } from 'zod';

/**
 * Why a failed run ended. Recorded by the caller that knows (in the terminal
 * event's `exit_reason`), not reconstructed from error text afterwards.
 */
export const runExitReasonSchema = z.enum([
  // No node completed and none failed (for example, every node was skipped).
  'no_nodes_completed',
  // At least one node failed.
  'node_error',
  // The executor caught an error outside any node.
  'unhandled_error',
  // Retired with `evidence_policy` (#5630). Nothing writes it; runs that ended with it still hold it.
  'evidence_missing',
  // The run budget refused new work, or its spend could not be measured (#2814).
  'budget_refused',
  // The run's recorded executable source could not be reached.
  'source_unavailable',
  // The executor exited while the run was still running (finally-block backstop).
  'not_finalized',
  // The CLI process owning the run was terminated by a signal.
  'process_terminated',
  // Launch preparation or detached spawning failed before workflow execution.
  'launch_failed',
  // No run row could be written, so the run never existed.
  'run_not_created',
  // The run held a node failure whose outcome is unknown, so nothing continues it by itself.
  'outcome_unknown',
  // The run changed its checkout and ended with its worktree on another branch than its own.
  // Older binaries read it as no stop reason (`readRunStopReason` parses safely).
  'checkout_off_branch',
]);
export type RunExitReason = z.infer<typeof runExitReasonSchema>;

/**
 * Exit reasons whose own error tells the operator to fix something and then resume the run,
 * which continues in its worktree with its completed nodes; a restart would start over
 * without them. Attention leads with resume for these (`resumesAfterFix`).
 */
const RESUME_AFTER_FIX_EXIT_REASONS: readonly RunExitReason[] = ['checkout_off_branch'];

/** Whether a run that failed with this exit reason is cleared by a fix and then a resume. */
export function exitReasonAsksResume(reason: RunExitReason | undefined): boolean {
  return reason !== undefined && RESUME_AFTER_FIX_EXIT_REASONS.includes(reason);
}

/**
 * What attention says of a `launch_failed` run in place of its error. Launch preparation errors
 * can carry setup output and local paths; the full error stays in `workflow get` and
 * `trigger inspect`. A preflight refusal is written for the operator, so it is shown instead
 * (`launchFailureReason`).
 */
export const LAUNCH_FAILED_REASON = 'launch failed before the first node';

/** Why a run was cancelled, recorded by the canceller in the terminal event's `cancel_reason`. */
export const runCancelReasonSchema = z.enum([
  // Written by versions before 0.20, when a reject at an approval gate cancelled the run.
  'approval_rejected',
  // An operator cancelled the run (CLI, web, chat command, API).
  'operator',
  // The workflow's own `cancel:` node ended the run.
  'halt_node',
  // A start-time precondition failed after the run row existed (path in use, setup error).
  'precondition_failed',
  // The conversation's resumable runs were cancelled with it.
  'conversation_reset',
  // A fan-out parent cancelled this child.
  'fan_out',
]);
export type RunCancelReason = z.infer<typeof runCancelReasonSchema>;

/** The POSIX signals an owning CLI process settles its run on. */
export const runStopSignalSchema = z.enum(['SIGINT', 'SIGTERM']);
export type RunStopSignal = z.infer<typeof runStopSignalSchema>;

/**
 * Why a run stopped, recorded on the run row so an operator surface can say it
 * without reading the terminal event. `reason` is the same category the terminal
 * event persists as `exit_reason`; `signal` is present only when a signal arriving
 * at the owning process is what stopped the run.
 *
 * Non-strict on purpose: a record written by a newer binary that carries a field
 * this one does not know must still read as a stop reason, not as corruption.
 */
export const runStopReasonSchema = z.object({
  reason: runExitReasonSchema,
  signal: runStopSignalSchema.optional(),
  /**
   * Set when run start refused the run in preflight (`RunPreflightRefusedError`). Absent on every
   * other failure, and on a refusal recorded before this field existed.
   */
  preflight_refusal: z.literal(true).optional(),
});
export type RunStopReason = z.infer<typeof runStopReasonSchema>;

/**
 * A preflight refusal's own message, from the run's recorded stop reason and error; undefined
 * for any other failure. It can quote a provider's or git's error, with credential values redacted.
 */
export function preflightRefusalText(
  stop: RunStopReason | undefined,
  error: unknown
): string | undefined {
  if (stop?.preflight_refusal !== true) return undefined;
  return typeof error === 'string' && error.trim() !== '' ? error : undefined;
}

/**
 * What attention says of a launch failure: a preflight refusal's message, else
 * `LAUNCH_FAILED_REASON`. Undefined when the run did not fail at launch.
 */
export function launchFailureReason(
  stop: RunStopReason | undefined,
  error: unknown
): string | undefined {
  if (stop?.reason !== 'launch_failed') return undefined;
  return preflightRefusalText(stop, error) ?? LAUNCH_FAILED_REASON;
}

/**
 * Metadata key for a start refused because its base became another branch than its definitions
 * were read from (core's `BaseChangedRefusedError`). The store writes it in the update that
 * fails the run. A restart reads it: the branch the run read is then not the base to keep.
 */
export const BASE_CHANGED_METADATA_KEY = 'base_changed';

/** Whether the run was refused because its base changed while its start waited. */
export function refusedForBaseChange(metadata: Record<string, unknown>): boolean {
  return metadata[BASE_CHANGED_METADATA_KEY] === true;
}

/**
 * Metadata key for a run ended by its own `cancel:` node: which node, and the reason it gave.
 * The store writes it in the update that cancels the run, only when that cancellation wins.
 */
export const CANCELLED_BY_NODE_METADATA_KEY = 'cancelled_by_node';

/**
 * The key's value as the record holds it. Non-strict on purpose, like `runStopReasonSchema`:
 * a newer binary may add a field.
 */
export const cancelledByNodeMetadataSchema = z.object({ node_id: z.string(), reason: z.string() });
export type CancelledByNodeMetadata = z.infer<typeof cancelledByNodeMetadataSchema>;

/** The node that ended a run, and the reason it gave: the record's fields under the result's names. */
export const cancelledByNodeSchema = z.object({
  nodeId: cancelledByNodeMetadataSchema.shape.node_id,
  reason: cancelledByNodeMetadataSchema.shape.reason,
});
export type CancelledByNode = z.infer<typeof cancelledByNodeSchema>;

/** The node and reason of a run ended by its own `cancel:` node; undefined for every other run. */
export function readCancelledByNode(
  metadata: Record<string, unknown> | undefined
): CancelledByNode | undefined {
  const parsed = cancelledByNodeMetadataSchema.safeParse(
    metadata?.[CANCELLED_BY_NODE_METADATA_KEY]
  );
  return parsed.success ? { nodeId: parsed.data.node_id, reason: parsed.data.reason } : undefined;
}

/** The sentence that reports a run ended by its own `cancel:` node: the node and its reason. */
export function cancelledByNodeLabel({ nodeId, reason }: CancelledByNode): string {
  return `Ended by the workflow at node '${nodeId}': ${reason}`;
}
