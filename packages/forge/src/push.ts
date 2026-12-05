import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { fullGitObjectIdSchema, prRefSchema } from './identity';

export const prPushRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('pr.push'),
  ref: prRefSchema,
  checkout: z.string().min(1).refine(isAbsolute, 'checkout must be absolute'),
  commit: fullGitObjectIdSchema,
  expectedHead: fullGitObjectIdSchema,
});
