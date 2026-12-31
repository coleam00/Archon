/**
 * `pr.of-commit`: the pull requests that contain a commit, whatever branch they were opened
 * from. An optional operation, declared in `capabilities`.
 */

import { z } from 'zod';
import { repoRefSchema } from './identity';
import { forgePrRecordSchema } from './lifecycle';

/** A full object id: a branch name or a short id could name another commit later. */
const fullObjectIdSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'a full lowercase commit id of 40 or 64 hex digits');

export const prOfCommitRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('pr.of-commit'),
  repo: repoRefSchema,
  commit: fullObjectIdSchema,
});
const answered = { repo: repoRefSchema, commit: fullObjectIdSchema };
/**
 * `known` with an empty list means that the forge has the commit and lists no pull request for
 * it; a commit the forge does not have is `unknown_commit`. The list is complete, or the read
 * fails. A record's own `repo` says where its pull request is, which can be another repository
 * of the fork network.
 */
export const prOfCommitSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unknown_commit'), ...answered }),
  z.object({
    kind: z.literal('known'),
    ...answered,
    pull_requests: z.array(forgePrRecordSchema),
  }),
]);
