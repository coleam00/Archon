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
