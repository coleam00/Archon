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

/**
 * The Git write `pr.push` performs inside the plugin, and the host deadline that has to contain
 * it. One owner keeps the two from drifting: a host deadline shorter than this write kills a
 * push that already succeeded and turns its outcome into `outcome_unknown`. The rest of the
 * host budget covers the preflight reads before the write and the read-back after it.
 */
export const PR_PUSH_GIT_TIMEOUT_MS = 60_000;
export const PR_PUSH_HOST_TIMEOUT_MS = PR_PUSH_GIT_TIMEOUT_MS + 30_000;
