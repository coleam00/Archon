/**
 * Why the last automatic continuation of a paused run was refused, when only an operator can
 * clear the cause. Recorded on the run, so attention shows it although nobody typed a command
 * that could print it. Unlike a give-up (`./continuation-give-up`) it does not stop wake passes: a
 * later one, or a resume, continues the run once the cause is gone. A parent that waited on its
 * sub-runs needs the resume, because no wake pass takes one.
 *
 * It names the execution claim the run had. Every resume renews that claim, in binaries that do
 * not know this key too, so a record that outlived a resume is ignored, not shown.
 */
import { z } from 'zod';
import { executionClaim } from './execution-claim';

export const CONTINUATION_REFUSED_METADATA_KEY = 'continuation_refused';

const continuationRefusalSchema = z.object({
  reason: z.literal('requirement_unmet'),
  /** The refusal as the engine worded it (`ResumeRequirementUnmetError`). */
  message: z.string(),
  executionClaim: z.string().nullable(),
});
export type ContinuationRefusal = z.infer<typeof continuationRefusalSchema>;

/** The record of `refusal` for a run whose row, when it was refused, had `metadata`. */
export function continuationRefusal(
  metadata: Record<string, unknown>,
  refusal: { message: string }
): ContinuationRefusal {
  return {
    reason: 'requirement_unmet',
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
