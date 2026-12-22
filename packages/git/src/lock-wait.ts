import { createLogger } from '@archon/paths';
import { GitFailure } from './errors';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/** How long a step waits out another writer before it reports the failure. */
export const LOCK_WAIT_MS = 30_000;

/**
 * How long a step waits out a write git finishes within milliseconds, such as the admin
 * entry a concurrent `git worktree add` writes one file at a time. A failure that never
 * clears should still be reported quickly.
 */
export const SHORT_LOCK_WAIT_MS = 1_000;

/**
 * Whether a failure may be another writer holding a lock this step needs: a git process
 * that ran and exited nonzero, or an exclusive create of a lock file that already exists.
 * Git has no distinct exit status for a held `index.lock` or `config.lock`, and its message
 * is prose, so any exited git failure counts. Another writer's in-progress state counts as
 * well as its locks: `git worktree list`, `git worktree add` and `git worktree unlock` read
 * every worktree's admin entry, and exit nonzero, with no distinct status either, on one a
 * concurrent add is still writing. A git that could not start or was killed by its timeout
 * does not.
 */
function mayBeHeldLock(error: unknown): boolean {
  if (error instanceof GitFailure) {
    return error.kind === 'unclassified' && typeof error.code === 'number' && error.code > 0;
  }
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

/**
 * Run a repeatable git step, waiting out another process that holds one of git's locks.
 *
 * Two runs that start together on one project sync the same base checkout and write the
 * same global config, and git refuses the second writer while the first holds its lock.
 * Git releases a lock, or finishes the state another writer left half-written, when its
 * process exits, so this waits for that and tries again. It never removes a lock. Only a step that converges when run again belongs here: a
 * failure that is not contention is retried too, so it is reported up to `budgetMs`
 * after the step first started, with the attempt count and the original error as cause.
 */
export async function waitOutGitLocks<T>(
  step: () => Promise<T>,
  context: { event: string; path: string },
  budgetMs = LOCK_WAIT_MS
): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 1, delay = 200; ; attempt++, delay = Math.min(delay * 2, 2_000)) {
    try {
      return await step();
    } catch (error) {
      if (!mayBeHeldLock(error) || Date.now() - startedAt + delay > budgetMs) {
        throw gaveUp(error, attempt, context);
      }
      getLog().debug({ err: error, ...context, attempt }, `${context.event}_retry`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

/** The error a step that stopped retrying reports: unchanged when it ran once. */
function gaveUp(error: unknown, attempts: number, context: { event: string; path: string }) {
  if (attempts === 1) return error;
  getLog().warn({ err: error, ...context, attempts }, `${context.event}_gave_up`);
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message} (after ${String(attempts)} attempts)`, { cause: error });
}
