import { z } from 'zod';
import { isoTime } from './iso-time';

/**
 * Why a provider turn failed, as the provider classified it from its SDK's structured
 * signals (status codes, error classes, typed events). The engine decides retry from this
 * class alone:
 *  - `auth`             credentials missing, rejected or expired. Never retried.
 *  - `quota_exhausted`  a usage or credit window is used up. Never retried; `resetAt` says when it reopens.
 *  - `budget_exceeded`  the run's spend limit stopped the turn. Never retried.
 *  - `misconfigured`    the operator's setup must change first: a bad proxy, a missing or too-old
 *                       CLI, an unknown model, an unreadable config file. Never retried.
 *  - `rate_limited`     the vendor is limiting requests. Retried with the patient rate-limit budget;
 *                       one that outlasts it pauses the run until `resetAt`, or a computed backoff.
 *  - `overloaded`       provider capacity exhausted. Retried with capped exponential backoff.
 *  - `transient`        network or process failure that a new attempt may clear.
 *  - `schema_unmet`     the provider's own structured-output attempts ended without output meeting
 *                       the schema. Retried only when the node opts in with `on_error: schema_unmet` or `all`.
 *  - `unknown`          the provider knows the turn failed but not why. Retried only on `on_error: all`.
 */
export const providerFailureClassSchema = z.enum([
  'auth',
  'quota_exhausted',
  'budget_exceeded',
  'misconfigured',
  'rate_limited',
  'overloaded',
  'transient',
  'schema_unmet',
  'unknown',
]);
export type ProviderFailureClass = z.infer<typeof providerFailureClassSchema>;

export const providerFailureSchema = z.object({
  class: providerFailureClassSchema,
  /** Vendor-advised wait before the next attempt, in milliseconds. */
  retryAfterMs: z.number().int().nonnegative().optional(),
  /** When an exhausted quota window reopens, or when a rate limit clears. */
  resetAt: isoTime({ offset: true }).optional(),
  /**
   * The vendor's own words or code, kept for the operator and the logs. Diagnostic only:
   * nothing may branch on it, because a vendor rewording must never change behaviour.
   */
  evidence: z.string().min(1),
});
export type ProviderFailure = z.infer<typeof providerFailureSchema>;
