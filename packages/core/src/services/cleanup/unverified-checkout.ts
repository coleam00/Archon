/**
 * A directory Archon keeps because it cannot verify it as its own worktree, such as the rest
 * of a removal that stopped partway. A later cleanup cannot verify it either, so every failure
 * over one names the way out.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { isWorktreeRegistered, toRepoPath } from '@archon/git';
import { IsolationFailure } from '@archon/isolation';
import { InvalidCodebaseDefaultCwdError } from '../../utils/codebase-path';
import { checkoutExists } from './checkout-presence';
import { getLog } from './log';

/** The provider refused to remove a present checkout it could not prove Archon created. */
export function isOwnershipUnverified(error: unknown): error is IsolationFailure {
  return error instanceof IsolationFailure && error.kind === 'ownership_unverified';
}

/** What the operator does about the kept directory; `next` is what then finishes the removal. */
export function unverifiedCheckoutAdvice(path: string, next: string): string {
  return `Archon keeps the directory at ${path} because it cannot verify it as its worktree: check it, and if nothing in it is needed, delete it by hand and ${next}.`;
}

/**
 * A sweep's report of one environment it failed on. Which Git command failed first depends on
 * what is left in the directory, so the error alone does not tell; that the directory is there
 * and Git does not list it as a worktree does.
 */
export async function cleanupFailureMessage(
  env: { id: string; working_path: string },
  repoPath: string,
  error: Error
): Promise<string> {
  // The project's stored path is relative: Git is never asked about it, and the repair it names
  // is the way out, not deleting the worktree.
  if (error instanceof InvalidCodebaseDefaultCwdError) return error.message;
  if (!isOwnershipUnverified(error) && !(await isUntrackedDirectory(env, repoPath)))
    return error.message;
  return `${error.message}. ${unverifiedCheckoutAdvice(env.working_path, 'the next cleanup clears the environment')}`;
}

async function isUntrackedDirectory(
  env: { id: string; working_path: string },
  repoPath: string
): Promise<boolean> {
  try {
    return (
      (await checkoutExists(env.working_path)) &&
      !(await isWorktreeRegistered(toRepoPath(repoPath), env.working_path))
    );
  } catch (err) {
    // Unknown is no reason to advise a deletion; the sweep still reports its own failure.
    getLog().warn({ err, envId: env.id }, 'cleanup.worktree_registration_check_failed');
    tellOperator(
      `Whether Git still knows the worktree ${env.working_path} could not be checked: ${(err as Error).message}`
    );
    return false;
  }
}
