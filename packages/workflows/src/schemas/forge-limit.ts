import { z } from 'zod';

/**
 * A forge call refused as `rate_limited` that a failed node waits on, as
 * `forgeLimitOfAttempt` reads it from the run's forge audit.
 */
export const forgeLimitSchema = z.object({
  operation: z.string().min(1),
  operationId: z.string().min(1),
  /** When the forge said the limit ends; absent when it said nothing. */
  retryAt: z.iso.datetime({ offset: true }).optional(),
});
export type ForgeLimit = z.infer<typeof forgeLimitSchema>;
