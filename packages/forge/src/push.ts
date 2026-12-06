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
 * push that already succeeded and turns its outcome into `outcome_unknown`.
 */
export const PR_PUSH_GIT_TIMEOUT_MS = 60_000;
/**
 * The GitHub reads before the write: the pull request, the head repository, the base repository
 * and the head ref. An unbounded read would spend the host budget the write needs.
 */
export const PR_PUSH_PREFLIGHT_TIMEOUT_MS = 30_000;
/**
 * One local Git read before the write: the branch-name check, the commit object check and the URL
 * rewrite rules.
 */
export const PR_PUSH_LOCAL_READ_TIMEOUT_MS = 10_000;
/** How many local Git reads run before the write. */
export const PR_PUSH_LOCAL_READS = 3;
/**
 * The reads after the write: the read-back, or the fresh pull request and preflight that classify
 * an explicit rejection.
 */
export const PR_PUSH_AFTERMATH_TIMEOUT_MS = 30_000;
/** What the plugin still needs after its last read, to answer before the host ends it. */
export const PR_PUSH_CLEANUP_MS = 10_000;
/**
 * The host deadline, derived rather than guessed: the full Git write, every phase of reads this
 * operation is allowed at its own bound, and the cleanup. A phase that outlasts its bound fails
 * the operation instead of eating the time the write was promised.
 */
export const PR_PUSH_HOST_TIMEOUT_MS =
  PR_PUSH_GIT_TIMEOUT_MS +
  PR_PUSH_PREFLIGHT_TIMEOUT_MS +
  PR_PUSH_AFTERMATH_TIMEOUT_MS +
  PR_PUSH_LOCAL_READS * PR_PUSH_LOCAL_READ_TIMEOUT_MS +
  PR_PUSH_CLEANUP_MS;
