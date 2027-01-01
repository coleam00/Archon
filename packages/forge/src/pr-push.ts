/**
 * `pr.push`: a commit brought to a pull request's head branch. Its result is that of any write
 * that answers with the pull request (`lifecycle.ts`).
 */
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { fullObjectIdSchema, prRefSchema } from './identity';

/**
 * Pushes a commit from a local checkout to a pull request's head branch, in whichever repository
 * the forge says it is, a fork included. Never by force.
 */
export const prPushRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('pr.push'),
  ref: prRefSchema,
  checkout: z
    .string()
    .refine(isAbsolute, 'checkout must be an absolute path')
    .describe('The absolute path of a Git checkout that has the commit. Its config is not used.'),
  commit: fullObjectIdSchema.describe('The full id of the commit to push.'),
  expectedHead: fullObjectIdSchema.describe(
    'The full id of the head you read and built on. The push is refused when the branch is at another.'
  ),
});
/** The plugin's one deadline for a whole `pr.push`, its reads and its read-back included. */
export const PR_PUSH_TIMEOUT_MS = 100_000;
/**
 * The host's bound on the plugin process: the deadline and the time to clean up and answer. It
 * stays under the two minutes after which an agent's shell tool ends a command.
 */
export const PR_PUSH_HOST_TIMEOUT_MS = PR_PUSH_TIMEOUT_MS + 10_000;
