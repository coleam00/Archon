/**
 * Finding an existing checkout for a request and handing it to a run, once it
 * is proven to belong to the same repository and to be finished.
 */

import { canonicalPath } from '@archon/paths/canonical-path';
import {
  addSafeDirectory,
  commitOf,
  getCurrentBranchStrict,
  isAncestor,
  listWorktrees,
  mergeBase,
  toRepoPath,
  toWorktreePath,
  verifyWorktreeOwnership,
  worktreeExists,
} from '@archon/git';
import type { BranchName, RepoPath, WorktreePath } from '@archon/git';
import { IsolationFailure } from '../../errors';
import type { IsolationRequest, WorktreeCreationEnvironment } from '../../types';
import { requestedStartPoint } from './branches';
import { markSafeDirectoryGrant, refuseUnfinishedWorktree } from './setup-lock';
import { getLog } from './shared';

/**
 * Find existing worktree for adoption
 */
export async function findExisting(
  request: IsolationRequest,
  branchName: BranchName,
  worktreePath: string
): Promise<WorktreeCreationEnvironment | null> {
  // Check if worktree already exists at expected path
  if (await worktreeExists(toWorktreePath(worktreePath))) {
    return adoptAtPath(request, branchName, toWorktreePath(worktreePath));
  }

  // A request that continues an existing branch also searches Git's registered worktrees
  // because an external tool may have created the checkout at a non-Archon path.
  if (request.taskBranch?.kind === 'existing') {
    return findRegisteredWorktree(request, branchName);
  }

  return null;
}

async function adoptAtPath(
  request: IsolationRequest,
  branchName: BranchName,
  worktreePath: WorktreePath
): Promise<WorktreeCreationEnvironment> {
  // Under the canonical path, the form destroy removes the entry by.
  const addedSafeDirectory = await addSafeDirectory(toRepoPath(await canonicalPath(worktreePath)));
  // Two clones of the same remote resolve to the same worktree base dir, so a
  // worktree created from clone A is visible from clone B. Refusing it is safer
  // than falling through to createNewBranch (which would report a confusing
  // "branch already exists" cascade) or silently adopting.
  await verifySameRepository(request, branchName, worktreePath);
  if (addedSafeDirectory) await markSafeDirectoryGrant(worktreePath);

  // Only a branch the request names is checked: a checkout of a generated name may be
  // detached at a pull request's head.
  if (request.taskBranch?.branch) {
    const actualBranch = await getCurrentBranchStrict(worktreePath);
    if (actualBranch !== branchName) {
      throw new IsolationFailure(
        'adoption_refused',
        `Cannot adopt worktree at '${worktreePath}': expected branch ` +
          `'${branchName}', found '${actualBranch ?? 'detached HEAD'}'.`
      );
    }
  }
  const fromBranch = requestedStartPoint(request);
  if (fromBranch) {
    await refuseUnappliedStartPoint(
      request.canonicalRepoPath,
      worktreePath,
      branchName,
      fromBranch
    );
  }

  return adoptWorktree(worktreePath, branchName, request);
}

/**
 * Refuse to hand an existing checkout to a request that named a start point the
 * checkout's history does not contain: the run would start from a different base
 * than asked. A start point at or behind HEAD is accepted, so later stages that
 * pass the same start point keep working once the branch has its own commits.
 * The start point resolves in the canonical repository, where creation resolves
 * it; resolved inside the worktree, `HEAD` or `HEAD~1` would name the worktree's
 * own commits and always pass. Only reads; the operator owns the worktree and branch.
 */
export async function refuseUnappliedStartPoint(
  repoPath: RepoPath,
  worktreePath: WorktreePath,
  branch: string,
  fromBranch: string
): Promise<void> {
  const fromCommit = await commitOf(repoPath, fromBranch);
  if (fromCommit === undefined)
    throw new IsolationFailure(
      'start_commit_missing',
      `Cannot continue branch '${branch}' in the worktree at ${worktreePath}: --from ` +
        `'${fromBranch}' names no commit in ${repoPath}. Pass an existing commit or branch, ` +
        'or omit --from to continue in this worktree.'
    );
  if (await isAncestor(worktreePath, fromCommit, 'HEAD')) return;

  const base = await mergeBase(worktreePath, 'HEAD', fromCommit);
  throw new IsolationFailure(
    'branch_exists',
    `Branch "${branch}" already has a worktree at ${worktreePath}, ` +
      (base ? `based on ${base.slice(0, 12)}. ` : 'which shares no history with --from. ') +
      `--from ${fromBranch} (${fromCommit.slice(0, 12)}) is not in its history, ` +
      'so the run would start from a different base. Choose a different --branch, ' +
      'omit --from to continue in this worktree, or remove the worktree and delete the ' +
      `branch to start fresh from ${fromBranch}.`
  );
}

async function findRegisteredWorktree(
  request: IsolationRequest,
  branchName: BranchName
): Promise<WorktreeCreationEnvironment | null> {
  const listedPath = (await listWorktrees(request.canonicalRepoPath)).find(
    worktree => worktree.branch === branchName
  )?.path;
  if (!listedPath) {
    return null;
  }
  // The form the record stores (`canonicalPath`), whatever spelling Git printed it in.
  const worktreePath = toWorktreePath(await canonicalPath(listedPath));

  const addedSafeDirectory = await addSafeDirectory(toRepoPath(worktreePath));
  await verifySameRepository(request, branchName, worktreePath);
  if (addedSafeDirectory) await markSafeDirectoryGrant(worktreePath);
  return adoptWorktree(worktreePath, branchName, request, 'branch');
}

/**
 * Throws on a checkout of another repository root, or one whose ownership
 * cannot be verified.
 */
async function verifySameRepository(
  request: IsolationRequest,
  branchName: string,
  worktreePath: WorktreePath
): Promise<void> {
  try {
    await verifyWorktreeOwnership(worktreePath, request.canonicalRepoPath);
  } catch (err) {
    getLog().warn(
      {
        worktreePath,
        branchName,
        codebaseId: request.codebaseId,
        canonicalRepoPath: request.canonicalRepoPath,
        err: (err as Error).message,
      },
      'worktree.adoption_refused_cross_checkout'
    );
    throw err;
  }
}

/**
 * Hand an existing checkout to a run, once it is proven usable.
 *
 * An existing checkout may still belong to a setup in progress or a failed
 * setup attempt, so it must pass the setup completeness check first.
 */
async function adoptWorktree(
  path: string,
  branchName: BranchName,
  request: IsolationRequest,
  adoptedFrom?: 'branch'
): Promise<WorktreeCreationEnvironment> {
  await refuseUnfinishedWorktree(path);
  getLog().warn(
    {
      worktreePath: path,
      branchName,
      codebaseId: request.codebaseId,
      identifier: request.identifier,
    },
    'worktree_adopted'
  );
  return {
    id: path,
    provider: 'worktree',
    workingPath: path,
    branchName,
    status: 'active',
    createdAt: new Date(),
    metadata: {
      provenance: 'adopted',
      adopted: true,
      ...(adoptedFrom ? { adoptedFrom } : {}),
      request,
    },
  };
}
