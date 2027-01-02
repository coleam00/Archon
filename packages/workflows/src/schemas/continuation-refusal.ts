/**
 * Why the last automatic continuation of a paused run was refused, when the cause is outside the
 * run and an operator may have to clear it. Recorded on the run, so attention shows it although
 * nobody typed a command that could print it. Unlike a give-up (`./continuation-give-up`) it does
 * not stop wake passes: a later one, or a resume, continues the run once the cause is gone. A
 * parent that waited on its sub-runs needs the resume, because no wake pass takes one.
 *
 * It names the execution claim the run had. Every resume renews that claim, in binaries that do
 * not know this key too, so a record that outlived a resume is ignored, not shown.
 */
import { z } from 'zod';
import { executionClaim } from './execution-claim';

export const CONTINUATION_REFUSED_METADATA_KEY = 'continuation_refused';

/**
 * The refusals an operator is shown: the run's user lacks a connection its workflow requires, git
 * does not link the run's worktree to its project's repository, the run's AI configuration or login
 * cannot be used, this version no longer loads the workflow the run started with (only an abandon
 * and a new start help then), the run's directory was not found on the host that tried, or its
 * workflow files were not and it does not say which machine has them. The directory can also come
 * back without the operator (another host has it, a disk is mounted again), and another machine may
 * have the files or an Archon version that loads them, so all of these are retried, never given up
 * on.
 */
export const continuationRefusalReasonSchema = z.enum([
  'requirement_unmet',
  'checkout_unlinked',
  'ai_not_ready',
  'checkout_missing',
  'workflow_not_loadable',
  'source_home_unknown',
]);
export type ContinuationRefusalReason = z.infer<typeof continuationRefusalReasonSchema>;

export const isContinuationRefusalReason = (
  reason: string | undefined
): reason is ContinuationRefusalReason => continuationRefusalReasonSchema.safeParse(reason).success;

/** Whether a resume's refusal, or a wake pass's outcome, is one an operator is shown. */
export const needsOperator = <Outcome extends { kind: string }>(
  outcome: Outcome
): outcome is Extract<Outcome, { kind: ContinuationRefusalReason }> =>
  isContinuationRefusalReason(outcome.kind);

const continuationRefusalSchema = z.object({
  reason: continuationRefusalReasonSchema,
  /** The refusal as it was worded to whoever resumed. */
  message: z.string(),
  executionClaim: z.string().nullable(),
});
export type ContinuationRefusal = z.infer<typeof continuationRefusalSchema>;

/** The record of `refusal` for a run whose row, when it was refused, had `metadata`. */
export function continuationRefusal(
  metadata: Record<string, unknown>,
  refusal: { kind: ContinuationRefusalReason; message: string }
): ContinuationRefusal {
  return {
    reason: refusal.kind,
    message: refusal.message,
    executionClaim: executionClaim(metadata),
  };
}

/** The refusal `run` records, or undefined when it has none or a resume has claimed it since. */
export function readContinuationRefusal(run: {
  status: string;
  metadata?: Record<string, unknown>;
}): ContinuationRefusal | undefined {
  if (run.status !== 'paused' || run.metadata === undefined) return undefined;
  const parsed = continuationRefusalSchema.safeParse(
    run.metadata[CONTINUATION_REFUSED_METADATA_KEY]
  );
  return parsed.success && parsed.data.executionClaim === executionClaim(run.metadata)
    ? parsed.data
    : undefined;
}
