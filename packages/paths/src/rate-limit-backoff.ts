/**
 * Center of the wait after a rate limit when nothing reported when it ends; jitter widens
 * it to ±50%, so callers limited together do not try again in lockstep. The provider-limit
 * run pause and the forge host's in-place wait both use it.
 */
export const RATE_LIMIT_BACKOFF_MS = 10 * 60_000;

/** When to try again after a rate limit with no reported reset, in epoch ms. */
export function rateLimitBackoffUntil(now: number): number {
  return now + Math.round(RATE_LIMIT_BACKOFF_MS * (0.5 + Math.random()));
}
