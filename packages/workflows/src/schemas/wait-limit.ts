/**
 * The limit a provider-limit wait waits for. A file of its own because `executor-shared` reads
 * it and the node schemas import that: beside the wait schemas it would close an import cycle.
 */
import { z } from 'zod';
import { providerFailureClassSchema } from '@archon/provider-contract';

/** The provider failures a run waits on: a rate limit and a used-up quota. */
export const providerLimitClassSchema = providerFailureClassSchema.extract([
  'rate_limited',
  'quota_exhausted',
]);

/**
 * The limit a provider-limit wait waits for, as its `wait_started` row records it. It is not
 * part of the stored wait, and rows written before it was recorded have neither field.
 * `provider` is absent when the failed node named none.
 */
export const waitLimitRecordSchema = z.object({
  provider: z.string().optional(),
  limit_class: providerLimitClassSchema,
});
export type WaitLimitRecord = z.infer<typeof waitLimitRecordSchema>;
