/**
 * The time before which no waker tries a run's continuation again, recorded on the run. Written
 * by `deferWorkflowContinuation` after a refused try and by a source release, cleared by
 * `resumeTransition`. After a refusal for a full slot it is the time of that try: the slot, not
 * the clock, then decides when the run is tried again.
 */
export const CONTINUATION_RETRY_METADATA_KEY = 'continuation_retry_at';

/** The retry time a run records, or undefined when it records none. */
export function readContinuationRetryAt(metadata: Record<string, unknown>): string | undefined {
  const retryAt = metadata[CONTINUATION_RETRY_METADATA_KEY];
  return typeof retryAt === 'string' ? retryAt : undefined;
}
