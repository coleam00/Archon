/**
 * Common Zod schemas shared across API route definitions.
 * Import z from @hono/zod-openapi per project conventions.
 */
import { z } from '@hono/zod-openapi';

/** Standard error response body: what `apiError` sends. */
export const errorSchema = z
  .object({ error: z.string(), detail: z.string().optional() })
  .openapi('Error');
export type ErrorResponse = z.infer<typeof errorSchema>;

/** A page size query param: a whole number from 1 to `max`, `fallback` when omitted. Anything else is a 400. */
export function pageLimitSchema(opts: { fallback: number; max: number }) {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(opts.max)
    .default(opts.fallback)
    .openapi({ description: `Page size, 1 to ${opts.max}, default ${opts.fallback}.` });
}
