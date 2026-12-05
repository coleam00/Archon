import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { gitObjectIdSchema, prRefSchema } from './identity';

const objectIdSchema = gitObjectIdSchema.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const prPushRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('pr.push'),
  ref: prRefSchema,
  checkout: z.string().min(1).refine(isAbsolute, 'checkout must be absolute'),
  commit: objectIdSchema,
  expectedHead: objectIdSchema,
});
