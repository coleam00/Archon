/**
 * Destroying a worktree: prove the checkout is the one Archon created, remove
 * it, confirm Git no longer tracks it, then delete its branches best-effort.
 */

import {
  removalStoppedPartway,
  runWorktreeCommand,
  type RemovalForce,
  type WorktreeCommand,
} from '@archon/git/worktree-command';
import { chmod, readdir, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { canonicalPath } from '@archon/paths/canonical-path';

import {
  execFileAsync,
  getGitCheckoutIdentity,
  isWorktreeRegistered,
  readRemovalWork,
  readUncommittedWork,
  removeSafeDirectory,
  toRepoPath,
  toWorktreePath,
  unlockWorktree,
  verifyWorktreeOwnership,
} from '@archon/git';
import type { RepoPath, WorktreePath } from '@archon/git';
import { IsolationFailure, WorktreeUncommittedChangesError } from '../../errors';
import type { DestroyResult, WorktreeDestroyOptions } from '../../types';
import { deleteBranchTracked } from './branches';
import {
  CREATION_MARKER,
  RELEASE_LOCK_REASON,
  SAFE_DIRECTORY_MARKER,
  getGitCommandAnchors,
  getLog,
  pathExists,
} from './shared';

type GuardedRemoval = NonNullable<WorktreeDestroyOptions['guardedRemoval']>;

/**
 * `WorktreeProvider.destroy()`. `envId` is the worktree path.
 *
 * Cleanup behavior:
 * - Present checkout: requires repository registration and matching creation proof
 * - A removal Git refuses propagates; one Git stopped partway is finished (`removeWithGit`)
 * - A directory that is still there afterwards is reported, and its branch is kept
 * - Branch deletion: Best-effort, logs but doesn't fail
 *
 * Throws on unproven ownership, permissions, and Git removal failures.
 */
export async function destroyWorktree(
  envId: string,
  options?: WorktreeDestroyOptions
): Promise<DestroyResult> {
  const worktreePath = envId;
  if (options?.guardedRemoval) {
    return releaseGuarded(worktreePath, options, options.guardedRemoval);
  }
  const result: DestroyResult = {
    worktreeRemoved: false,
    branchDeleted: null,
    directoryClean: false,
    warnings: [],
  };

  // Filesystem presence is distinct from a valid Git checkout: replacements must be retained.
  const present = await pathExists(worktreePath);
  let addedSafeDirectory = false;
  if (present) {
    addedSafeDirectory = await verifyOwnedCheckout(worktreePath, options);
  } else {
    getLog().debug({ worktreePath }, 'worktree_path_already_removed');
    result.worktreeRemoved = true; // Already gone counts as removed
    result.directoryClean = true;
  }

  // A present checkout has already required an independently supplied repository.
  if (!options?.canonicalRepoPath) {
    // Path doesn't exist and no canonicalRepoPath provided - can't clean up branch
    // This is expected when worktree was already fully cleaned up externally
    if (options?.branchName) {
      const warning = `Cannot delete branch '${options.branchName}': worktree path gone and no canonicalRepoPath provided`;
      getLog().warn({ worktreePath, branchName: options.branchName }, 'branch_cleanup_skipped');
      result.warnings.push(warning);
    }
    return result;
  }
  const repoPath = (await getGitCommandAnchors(options.canonicalRepoPath)).durable;

  if (present) await removeCheckout(repoPath, worktreePath, options, result);
  await pruneWorktrees(repoPath);
  if (result.worktreeRemoved) await confirmUnregistered(repoPath, worktreePath, result);
  if (!result.worktreeRemoved || !result.directoryClean) return result;
  if (addedSafeDirectory) await dropSafeDirectory(worktreePath, result.warnings);

  // Delete associated branch if provided (best-effort cleanup)
  if (options.branchName) {
    result.branchDeleted = await deleteBranchTracked(repoPath, options.branchName, result);
  }

  return result;
}

/** Remove an abandoned run's checkout under Archon's release lock. */
async function releaseGuarded(
  worktreePath: string,
  options: WorktreeDestroyOptions,
  guardedRemoval: GuardedRemoval
): Promise<DestroyResult> {
  if (!options.canonicalRepoPath || options.branchName) {
    throw new Error(
      'Guarded worktree release requires the canonical repository and checkout-only removal'
    );
  }
  const repoPath = options.canonicalRepoPath;
  const path = toWorktreePath(worktreePath);
  const addedSafeDirectory = await verifyCreation(path, repoPath, guardedRemoval.creationId);
  // `lock` fails on an already locked worktree, so an operator's lock or an
  // unfinished setup refuses release. Adoption refuses this lock, so no new
  // run can pick the checkout up while beforeRemove checks for claimants.
  await runWorktreeCommand(repoPath, { run: 'lock', path, reason: RELEASE_LOCK_REASON });
  try {
    await guardedRemoval.beforeRemove();
  } catch (error) {
    const refusal = error instanceof Error ? error : new Error(String(error));
    await unlockWorktree(repoPath, path).catch((unlockError: unknown) => {
      throw new Error(
        `${refusal.message}; the release lock on ${path} could not be removed: ${(unlockError as Error).message}`,
        { cause: refusal }
      );
    });
    throw refusal;
  }
  // Abandon discards the checkout, uncommitted work and initialized submodules included,
  // and the removal has to pass our own lock.
  const warnings: string[] = [];
  let directoryClean: boolean;
  try {
    directoryClean = await removeWithGit(repoPath, path, 'locked', warnings);
  } catch (error) {
    // Drop the release lock so a retry can take it again.
    await unlockWorktree(repoPath, path).catch((unlockError: unknown) => {
      getLog().error(
        { err: unlockError, worktreePath: path },
        'isolation.release_lock_drop_failed'
      );
      if (error instanceof Error)
        error.message += `; the release lock on ${path} could not be removed: ${(unlockError as Error).message}`;
    });
    throw error;
  }
  if (directoryClean && addedSafeDirectory) await dropSafeDirectory(worktreePath, warnings);
  return {
    worktreeRemoved: true,
    directoryClean,
    branchDeleted: null,
    warnings,
  };
}

/**
 * Remove the global safe.directory entry Archon added for a checkout that is now
 * gone. Creation added it under the checkout's canonical path (`canonicalPath`),
 * which a removed path keeps, so the entry is found from any spelling of it. The
 * checkout is already removed, so a failure is reported, not thrown.
 */
async function dropSafeDirectory(worktreePath: string, warnings: string[]): Promise<void> {
  let entry = worktreePath;
  try {
    entry = await canonicalPath(worktreePath);
    await removeSafeDirectory(toRepoPath(entry));
  } catch (error) {
    warnings.push(
      `Removed the worktree at ${worktreePath} but not the safe.directory entry Archon added for it ` +
        `(${(error as Error).message}); remove it with ` +
        `\`git config --global --fixed-value --unset-all safe.directory "${entry}"\``
    );
  }
}

/**
 * A present checkout is removed only with its repository and creation proof; every way the
 * proof fails is an `ownership_unverified` failure, which a caller can refuse by type.
 * Returns whether Archon added the checkout's global safe.directory entry.
 */
async function verifyOwnedCheckout(
  worktreePath: string,
  options: WorktreeDestroyOptions | undefined
): Promise<boolean> {
  if (!options?.canonicalRepoPath || !options.creationId) {
    throw new IsolationFailure(
      'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: canonical repository and creation proof are required; retained for operator inspection`
    );
  }
  const addedSafeDirectory = await verifyCreation(
    toWorktreePath(worktreePath),
    options.canonicalRepoPath,
    options.creationId
  );
  if (!(await isWorktreeRegistered(options.canonicalRepoPath, worktreePath))) {
    throw new IsolationFailure(
      'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: not registered with the expected repository`
    );
  }
  return addedSafeDirectory;
}

/** Prove Archon created the checkout; returns whether it also added its safe.directory entry. */
async function verifyCreation(
  path: WorktreePath,
  repo: RepoPath,
  creationId: string
): Promise<boolean> {
  try {
    await verifyWorktreeOwnership(path, repo);
    const identity = await getGitCheckoutIdentity(path);
    const marker = await readFile(join(identity.gitDir, CREATION_MARKER), 'utf8');
    if (marker !== creationId) throw new Error('Worktree creation identity changed');
    // Read now: removing the checkout removes its Git directory and this marker with it.
    return await pathExists(join(identity.gitDir, SAFE_DIRECTORY_MARKER));
  } catch (error) {
    throw new IsolationFailure(
      'ownership_unverified',
      `Cannot verify worktree ownership at ${path}: ${(error as Error).message}`,
      error
    );
  }
}

/**
 * How much force the caller's options allow this removal, or a
 * `WorktreeUncommittedChangesError` when the checkout holds work they do not give up.
 */
async function removalForce(
  worktreePath: string,
  options: WorktreeDestroyOptions
): Promise<RemovalForce> {
  if (options.removeLocked) return 'locked';
  if (options.force) return 'uncommitted';
  if (options.removeUntouchedCopies) {
    const work = await readUncommittedWork(toWorktreePath(worktreePath));
    if (work === 'status' || work === 'flagged_file') {
      throw new WorktreeUncommittedChangesError(worktreePath, work);
    }
    // Git counts every untracked file as a change; this read has just proven they are
    // untouched copies and that the index hides nothing. This force still leaves a lock
    // to refuse the removal, and nothing in the checkout moves before Git decides.
    return work === 'untouched-copies' ? 'uncommitted' : 'none';
  }
  // A caller that did not opt in never opens a copy: any untracked file is work.
  const work = await readRemovalWork(toWorktreePath(worktreePath));
  if (work !== 'none') throw new WorktreeUncommittedChangesError(worktreePath, work);
  return 'none';
}

async function removeCheckout(
  repoPath: RepoPath,
  worktreePath: string,
  options: WorktreeDestroyOptions,
  result: DestroyResult
): Promise<void> {
  result.directoryClean = await removeWithGit(
    repoPath,
    worktreePath,
    () => removalForce(worktreePath, options),
    result.warnings
  );
  result.worktreeRemoved = true;
}

/**
 * Remove a checkout proven ours earlier in this call; returns whether its path is gone.
 *
 * Git unregisters a worktree even when it cannot delete every file (a read-only directory
 * does this), and no later call can prove what is left is ours. So a removal Git stopped
 * partway is finished here. Its exit code shows that this command did the unregistering:
 * after any other failure, or while Git still lists the worktree, nothing is deleted.
 */
async function removeWithGit(
  repoPath: RepoPath,
  path: string,
  force: Extract<WorktreeCommand, { run: 'remove' }>['force'],
  warnings: string[]
): Promise<boolean> {
  try {
    await runWorktreeCommand(repoPath, { run: 'remove', path, force });
  } catch (error) {
    if (!removalStoppedPartway(error)) throw error;
    const registered = await isWorktreeRegistered(repoPath, path).catch((checkError: unknown) => {
      throw new Error(
        `Could not check whether Git still tracks ${path} after its removal failed: ${(checkError as Error).message}`,
        { cause: error }
      );
    });
    if (registered) throw error;
    try {
      // Git may have deleted the whole checkout and failed on its own admin entry.
      if (await pathExists(path)) {
        await makeTreeWritable(path);
        await rm(path, { recursive: true, force: true });
      }
    } catch (deleteError) {
      warnings.push(
        `Git unregistered the worktree at ${path} but stopped partway (${(error as Error).message.trim()}), ` +
          `and Archon could not delete the rest (${(deleteError as Error).message}); delete ${path} by hand`
      );
      return false;
    }
  }
  return leftPathGone(path, warnings);
}

/**
 * After Git removed a checkout, report whether its path is gone. Anything left
 * there, a dangling link included, is retained for the operator and warned about.
 */
async function leftPathGone(worktreePath: string, warnings: string[]): Promise<boolean> {
  if (!(await pathExists(worktreePath))) return true;
  warnings.push(
    `Retained directory at ${worktreePath}: Git removal left a path on disk; inspect it before removing it manually`
  );
  return false;
}

/**
 * Prune stale worktree references — runs even when path is already gone,
 * because git may still have a stale ref for a manually-deleted worktree.
 */
async function pruneWorktrees(repoPath: string): Promise<void> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], { timeout: 15000 });
  } catch (_error) {
    // Best-effort — pruning failure is not critical
    getLog().debug({ repoPath }, 'worktree_prune_failed');
  }
}

/**
 * Confirm the worktree is actually gone from git. A list that fails is no
 * evidence of removal, so it is not reported as removed.
 */
async function confirmUnregistered(
  repoPath: string,
  worktreePath: string,
  result: DestroyResult
): Promise<void> {
  let warning: string | undefined;
  try {
    if (await isWorktreeRegistered(toRepoPath(repoPath), worktreePath))
      warning = `Worktree at ${worktreePath} was reported removed but is still registered in git`;
  } catch (error) {
    warning = `Could not confirm the worktree at ${worktreePath} was removed: ${(error as Error).message}`;
  }
  if (warning) {
    result.worktreeRemoved = false;
    getLog().warn({ worktreePath, repoPath }, 'worktree_removal_verification_failed');
    result.warnings.push(warning);
  }
}

/** Give the owner write access to every directory below `path`, without following symlinks. */
async function makeTreeWritable(path: string): Promise<void> {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeTreeWritable(join(path, entry.name));
  }
}
