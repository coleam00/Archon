/**
 * `repo.identity`: the path a repository has on its forge now. A forge that redirects the old
 * address of a renamed or transferred repository answers with the new one. An optional
 * operation, declared in `capabilities`.
 */

import { z } from 'zod';
import { repoRefSchema } from './identity';

export const repoIdentityRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('repo.identity'),
  repo: repoRefSchema,
});
/** `repo` is the repository asked for. The answer names no host: a move stays on its forge. */
export const repoIdentitySchema = z.object({
  repo: repoRefSchema,
  current_path: z.string().trim().min(1),
});
