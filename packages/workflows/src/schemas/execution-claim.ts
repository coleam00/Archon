export const EXECUTION_CLAIM_METADATA_KEY = 'execution_claim';

/** The initial execution has no token; resumes mint one so old executors cannot release a later claim. */
export function executionClaim(metadata: Record<string, unknown>): string | null {
  const claim = metadata[EXECUTION_CLAIM_METADATA_KEY];
  return typeof claim === 'string' ? claim : null;
}
