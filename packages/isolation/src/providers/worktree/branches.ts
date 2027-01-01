/**
 * Branch handling: naming a request's branch, checking out the branch a
 * request needs into a new locked worktree, and deleting branches on destroy.
 */

import { deleteBranchAt } from '@archon/git/delete-branch';
import { GIT_TREE_TIMEOUT_MS } from '@archon/git/git-timeouts';
import { SHORT_LOCK_WAIT_MS, waitOutGitLocks } from '@archon/git/lock-wait';
import { runWorktreeCommand } from '@archon/git/worktree-command';
import { createHash } from 'crypto';

import {
  commitOf,
  execFileAsync,
  fetchBaseBranch,
  fetchWithRetry,
  inspectRemoteBranch,
  landingBranchRef,
  listWorktrees,
  localBranchExists,
  toBranchName,
  toRepoPath,
  type RepoPath,
  type WorktreeInfo,
} from '@archon/git';
import { sameDirectory } from '@archon/paths/canonical-path';
import { ExistingBranchDivergedError, IsolationFailure, recordCleanupFailure } from '../../errors';
import type { DestroyResult, IsolationRequest, PRIsolationRequest, PrHeadFetch } from '../../types';
import { WorktreeAddError, addLockedWorktree, asAddError, rollBackOnFailure } from './setup-lock';
import { getForkReviewBranch, getLog } from './shared';
import type { WorktreeRemote } from './shared';

/**
 * Generate semantic branch name based on workflow type
 *
 * For same-repo PRs: Use the actual PR branch name
 * For fork PRs: Use synthetic pr-N-review branch
 *
 * Thread identifiers are hashed via shortHash() (8 hex chars).
 * Task identifiers use a lowercase slug with a digest when it exceeds 50 chars.
 */
export function generateBranchName(request: IsolationRequest): string {
  switch (request.workflowType) {
    case 'issue':
      return `archon/issue-${request.identifier}`;
    case 'pr':
      // Same-repo PRs use actual branch (already exists on remote), fork PRs use synthetic
      if (!request.isForkPR) {
        return request.prBranch;
      }
      return `archon/pr-${request.identifier}-review`;
    case 'review':
      return `archon/review-${request.identifier}`;
    case 'thread':
      // Use short hash for arbitrary thread IDs (Slack threads)
      return `archon/thread-${shortHash(request.identifier)}`;
    case 'task':
      if (request.taskBranch?.kind === 'existing') {
        return request.taskBranch.branch;
      }
      if (request.taskBranch?.branch) {
        return request.taskBranch.branch;
      }
      return generatedTaskBranch(request.identifier);
  }
}

export function generatedTaskBranch(identifier: string): string {
  const slug = slugify(identifier);
  const suffix =
    slug.length > 50
      ? `${slug.substring(0, 33)}-${createHash('sha256').update(identifier).digest('hex').substring(0, 16)}`
      : slug;
  return `archon/task-${suffix}`;
}

/**
 * True when a task worktree's branch is the one generated for its own identifier,
 * not one its launch named. A named-branch launch uses the branch as its identifier,
 * so the generated name can never equal it.
 */
export function isGeneratedTaskBranch(env: {
  workflow_type: string;
  workflow_id: string;
  branch_name: string;
}): boolean {
  return (
    env.workflow_type === 'task' &&
    env.branch_name !== env.workflow_id &&
    (env.branch_name === generatedTaskBranch(env.workflow_id) ||
      // Existing records retain the branch spelling used before long slugs gained a digest.
      env.branch_name === `archon/task-${slugify(env.workflow_id).substring(0, 50)}`)
  );
}

/**
 * Generate short hash for thread identifiers
 */
function shortHash(input: string): string {
  const hash = createHash('sha256').update(input).digest('hex');
  return hash.substring(0, 8);
}

/**
 * Slugify string for branch names
 */
function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function remoteBranchExists(
  repoPath: string,
  remote: string,
  branchName: string,
  env: NodeJS.ProcessEnv | undefined
): Promise<boolean> {
  const read = await inspectRemoteBranch(
    { kind: 'local', repoPath: toRepoPath(repoPath), remote, env },
    branchName,
    { timeoutMs: GIT_TREE_TIMEOUT_MS }
  );
  if (read.status === 'available') return read.exists;
  throw new Error(
    `Cannot check whether branch '${branchName}' exists on '${remote}': ${read.evidence}. ` +
      'Check your network connection and remote configuration, then retry.',
    { cause: read.failure }
  );
}

/**
 * Create worktree from PR
 *
 * For same-repo PRs: Use the actual branch name so changes push directly to PR
 * For fork PRs: Use synthetic branch (pr-N-review) since we can't push to forks
 *
 * A fork PR's worktree is created at the head commit the forge reported (detached
 * HEAD), then its review branch is created there.
 */
export async function createFromPR(
  request: PRIsolationRequest,
  worktreePath: string,
  setupLockReason: string,
  remote: string
): Promise<{ branchCreated: boolean }> {
  const repoPath = request.canonicalRepoPath;
  const prNumber = request.identifier;

  try {
    if (!request.isForkPR) {
      // Same-repo PR: Use the actual branch so changes push directly to PR
      const branchCreated = await createFromSameRepoPR(
        repoPath,
        worktreePath,
        request.prBranch,
        setupLockReason,
        remote
      );
      return { branchCreated };
    }
    // Fork PR: Use synthetic review branch, which is always (re)created here
    await createFromForkPR(request, worktreePath, setupLockReason, remote);
    return { branchCreated: true };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const wrapped = new Error(`Failed to create worktree for PR #${prNumber}: ${err.message}`, {
      cause: err,
    });
    const { cleanupFailure } = err as Error & { cleanupFailure?: string };
    if (cleanupFailure) recordCleanupFailure(wrapped, cleanupFailure);
    throw wrapped;
  }
}

/**
 * Create worktree for same-repo PR using the actual branch.
 * Returns whether the local branch was created here (false when it already existed).
 */
async function createFromSameRepoPR(
  repoPath: string,
  worktreePath: string,
  prBranch: string,
  setupLockReason: string,
  remote: string
): Promise<boolean> {
  try {
    await fetchBaseBranch(toRepoPath(repoPath), toBranchName(prBranch), { remote });
  } catch (error) {
    const err = error as Error;
    throw new Error(`Fetch ${remote}/${prBranch} failed: ${err.message}`, { cause: err });
  }

  const branchExisted = await localBranchExists(
    toRepoPath(repoPath),
    toBranchName(prBranch),
    GIT_TREE_TIMEOUT_MS
  );
  if (branchExisted) {
    await addLockedWorktree(repoPath, worktreePath, setupLockReason, prBranch);
  } else {
    await addWorktreeOnNewBranch(
      repoPath,
      worktreePath,
      prBranch,
      `refs/remotes/${remote}/${prBranch}`,
      setupLockReason
    );
  }
  await trackRemoteBranch(worktreePath, remote, prBranch);
  return !branchExisted;
}

/**
 * Set the checked-out branch's upstream for push and pull. A failure is logged and the
 * worktree kept: it is usable without one.
 */
async function trackRemoteBranch(
  worktreePath: string,
  remote: string,
  branch: string
): Promise<void> {
  try {
    await waitOutGitLocks(
      () =>
        execFileAsync(
          'git',
          ['-C', worktreePath, 'branch', '--set-upstream-to', `${remote}/${branch}`],
          { timeout: GIT_TREE_TIMEOUT_MS }
        ),
      { event: 'upstream_tracking', path: worktreePath },
      SHORT_LOCK_WAIT_MS
    );
  } catch (err) {
    getLog().warn({ err, worktreePath, branch }, 'upstream_tracking_failed');
  }
}

/**
 * Create `branch` at `startPoint` and add its locked worktree. Returns the commit it was
 * cut from. A failed add leaves no branch of this start's behind.
 *
 * The branch is its own git step because only that step's exit status proves this start
 * created it: a failed `worktree add -b` leaves its branch too, but does not say whether
 * another start made it. `--no-track` keeps the proof whole, since git can create the ref
 * and then fail on writing its upstream. It also prevents gh from resolving the branch to
 * the base branch's PR.
 */
async function addWorktreeOnNewBranch(
  repoPath: string,
  worktreePath: string,
  branch: string,
  startPoint: string,
  setupLockReason: string
): Promise<string> {
  const commit = await commitOf(toRepoPath(repoPath), startPoint);
  if (!commit) {
    throw new IsolationFailure(
      'start_commit_missing',
      `Cannot create branch '${branch}': '${startPoint}' names no commit in ${repoPath}.`
    );
  }
  try {
    await execFileAsync('git', ['-C', repoPath, 'branch', '--no-track', branch, commit], {
      timeout: GIT_TREE_TIMEOUT_MS,
    });
  } catch (error) {
    throw asAddError(error);
  }
  try {
    await addLockedWorktree(repoPath, worktreePath, setupLockReason, branch);
  } catch (error) {
    const addError = error instanceof Error ? error : new Error(String(error));
    await deleteUnusedBranch(repoPath, branch, commit, addError);
    throw addError;
  }
  return commit;
}

/** Delete the branch this start created at `commit`, or record on `addError` why it stays. */
async function deleteUnusedBranch(
  repoPath: string,
  branch: string,
  commit: string,
  addError: Error
): Promise<void> {
  let kept: string;
  try {
    const outcome = await deleteBranchAt(toRepoPath(repoPath), toBranchName(branch), commit);
    // Checked out: by our own checkout, which the rollback kept and reported, or by
    // another start that took the branch.
    if (outcome !== 'moved') return;
    kept = 'it holds commits made during setup';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    kept = `Archon could not check or delete it: ${message}`;
  }
  getLog().warn({ repoPath, branch, kept }, 'worktree.new_branch_kept');
  recordCleanupFailure(
    addError,
    `The new branch '${branch}' was left behind (${kept}). ` +
      `\`git -C "${repoPath}" log ${commit}..${branch}\` lists the commits added to it since ` +
      `this start created it. Once nothing needs them, \`git -C "${repoPath}" branch -D ${branch}\` ` +
      'deletes the branch and discards them.'
  );
}

/**
 * Bring a pull request's head into the repository: fetch the ref the forge keeps at the
 * head from `remote` unless the commit is already here. A head the fetch does not bring
 * refuses: the pull request moved since its head was read, and checking out anything
 * else would review another commit than the one recorded.
 */
export async function fetchPrHead(
  repoPath: RepoPath,
  remote: string,
  head: PrHeadFetch,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  if (await commitOf(repoPath, head.commit)) return;
  await fetchWithRetry(repoPath, [remote, head.ref], { env });
  if (await commitOf(repoPath, head.commit)) return;
  throw new IsolationFailure(
    'pr_head_missing',
    `Pull request head ${head.commit.slice(0, 12)} is not on ${remote} ${head.ref}: the pull ` +
      'request moved since its head was read. Start the run again.'
  );
}

/**
 * Create worktree for fork PR using synthetic review branch, at the head the forge reported.
 */
async function createFromForkPR(
  request: PRIsolationRequest,
  worktreePath: string,
  setupLockReason: string,
  remote: string
): Promise<void> {
  const repoPath = request.canonicalRepoPath;
  const prNumber = request.identifier;
  const reviewBranch = getForkReviewBranch(prNumber);
  const head = request.head;
  if (!head) {
    throw new IsolationFailure(
      'pr_head_missing',
      `The forge did not report PR #${prNumber}'s head, so its review cannot be checked out.`
    );
  }
  await fetchPrHead(toRepoPath(repoPath), remote, head);
  await addLockedWorktree(repoPath, worktreePath, setupLockReason, head.commit);
  await rollBackOnFailure(toRepoPath(repoPath), worktreePath, setupLockReason, async () => {
    if (
      await localBranchExists(toRepoPath(repoPath), toBranchName(reviewBranch), GIT_TREE_TIMEOUT_MS)
    ) {
      await runWorktreeCommand(repoPath, { run: 'force-delete-branch', branch: reviewBranch });
    }
    await execFileAsync('git', ['-C', worktreePath, 'checkout', '-b', reviewBranch, head.commit], {
      timeout: GIT_TREE_TIMEOUT_MS,
    });
  });
}

/** Materialize an existing local branch without changing its history. */
export async function createFromExistingBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  setupLockReason: string
): Promise<void> {
  try {
    await addLockedWorktree(repoPath, worktreePath, setupLockReason, branchName);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const wrapped = new Error(
      `Failed to check out existing branch '${branchName}': ${err.message}`,
      { cause: err }
    );
    const { cleanupFailure } = err as Error & { cleanupFailure?: string };
    if (cleanupFailure) recordCleanupFailure(wrapped, cleanupFailure);
    throw wrapped;
  }
}

/** The explicit start point (`--from`, a hand-off commit) a request cuts its branch from. */
function requestedStartPoint(request: IsolationRequest): string | undefined {
  return request.workflowType === 'task' && request.taskBranch?.kind === 'new'
    ? request.taskBranch.fromBranch
    : undefined;
}

/**
 * Refuse a start whose explicit start point names no commit, before it is admitted.
 * `launchCheckout` can be another clone than the registered `repoPath`: the base was just
 * fetched there, and creation may fetch it into `repoPath` before the cut. A name only that
 * clone has, such as `origin/<base>`, is therefore left to the cut to decide.
 */
export async function refuseMissingStartPoint(
  repoPath: RepoPath,
  startPoint: string,
  launchCheckout: RepoPath
): Promise<void> {
  if (await commitOf(repoPath, startPoint)) return;
  if (await commitOf(launchCheckout, startPoint)) return;
  throw new IsolationFailure(
    'start_commit_missing',
    `Start point '${startPoint}' does not exist in ${repoPath}. Create or fetch it there, or ` +
      'start from an existing commit or branch (on the CLI: `--from <ref>`).'
  );
}

/**
 * Create a worktree for a named branch. A branch that exists nowhere yet is cut from
 * the start point: the request's `fromBranch`, else its `startCommit`, else the base on
 * the remote, or the local base when the repository has no remote. A branch that already exists, locally
 * or on the remote, is checked out at its current head and never moved backwards: its
 * commits may exist nowhere else. Returns the cut-from commit (only for a branch cut
 * here) and whether the local branch was created here.
 */
export async function createNewBranch(
  request: IsolationRequest,
  repoPath: string,
  worktreePath: string,
  branchName: string,
  baseBranch: string,
  setupLockReason: string,
  remote: WorktreeRemote
): Promise<{ cutFromCommit?: string; resolvedBaseBranch?: string; branchCreated: boolean }> {
  const held = await branchHolderFailure(repoPath, worktreePath, branchName);
  if (held) throw held;

  try {
    return await checkOutNewBranch(
      request,
      repoPath,
      worktreePath,
      branchName,
      baseBranch,
      setupLockReason,
      remote
    );
  } catch (error) {
    if (!(error instanceof WorktreeAddError)) throw error;
    let held: IsolationFailure | undefined;
    try {
      held = await branchHolderFailure(repoPath, worktreePath, branchName, error);
    } catch (inspectionError) {
      getLog().warn(
        { repoPath, branchName, err: inspectionError },
        'worktree.branch_holder_inspection_failed'
      );
    }
    if (held) {
      const { cleanupFailure } = error as Error & { cleanupFailure?: string };
      if (cleanupFailure) recordCleanupFailure(held, cleanupFailure);
      throw held;
    }
    throw error;
  }
}

async function branchHolderFailure(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  cause?: Error
): Promise<IsolationFailure | undefined> {
  let holder: WorktreeInfo | undefined;
  for (const w of await listWorktrees(toRepoPath(repoPath)))
    if (w.branch === branchName && !(await sameDirectory(w.path, worktreePath))) {
      holder = w;
      break;
    }
  if (!holder) return undefined;
  return new IsolationFailure(
    'branch_checked_out',
    `Branch '${branchName}' is checked out at ${holder.path}. ` +
      `Run \`git switch --detach\` in that checkout, ` +
      'or remove it after preserving any changes, then retry. ' +
      'If the holder path no longer exists, run `git worktree unlock <path>` if locked, ' +
      'then `git worktree remove <path>` from the main repository and retry.',
    cause
  );
}

async function checkOutNewBranch(
  request: IsolationRequest,
  repoPath: string,
  worktreePath: string,
  branchName: string,
  baseBranch: string,
  setupLockReason: string,
  remote: WorktreeRemote
): Promise<{ cutFromCommit?: string; resolvedBaseBranch?: string; branchCreated: boolean }> {
  const fromBranch = requestedStartPoint(request);
  const remoteEnv = request.remoteEnv;
  const startCommit = request.workflowType === 'task' ? request.startCommit : undefined;
  const startPoint =
    fromBranch ??
    startCommit?.commit ??
    landingBranchRef(remote.kind === 'remote' ? remote.name : null, baseBranch);

  const localExists = await localBranchExists(
    toRepoPath(repoPath),
    toBranchName(branchName),
    GIT_TREE_TIMEOUT_MS
  );
  const remoteExists =
    remote.kind === 'remote' &&
    (await remoteBranchExists(repoPath, remote.name, branchName, remoteEnv));
  if (!localExists && !remoteExists) {
    const cutFromCommit = await addWorktreeOnNewBranch(
      repoPath,
      worktreePath,
      branchName,
      startPoint,
      setupLockReason
    );
    return { cutFromCommit, branchCreated: true, resolvedBaseBranch: baseBranch };
  }

  if (fromBranch) {
    throw new IsolationFailure(
      'branch_exists',
      `Branch "${branchName}" already exists. Cannot create it from "${fromBranch}". ` +
        'Either choose a different --branch name or omit --from.'
    );
  }

  const source =
    remoteExists && remote.kind === 'remote'
      ? await catchUpWithRemote(repoPath, remote.name, branchName, localExists, remoteEnv)
      : 'local';

  getLog().info({ branchName, source, repoPath }, 'worktree.existing_branch_checked_out');
  if (source === 'remote' && remote.kind === 'remote') {
    await addWorktreeOnNewBranch(
      repoPath,
      worktreePath,
      branchName,
      `refs/remotes/${remote.name}/${branchName}`,
      setupLockReason
    );
    await trackRemoteBranch(worktreePath, remote.name, branchName);
    return { branchCreated: true };
  }
  await addLockedWorktree(repoPath, worktreePath, setupLockReason, branchName);
  return { branchCreated: false };
}

/**
 * Bring the local branch level with a branch that exists on the remote, and
 * say where the checkout comes from. A diverged pair is refused.
 */
async function catchUpWithRemote(
  repoPath: string,
  remote: string,
  branchName: string,
  localExists: boolean,
  env: NodeJS.ProcessEnv | undefined
): Promise<'local' | 'remote' | 'fast_forwarded'> {
  const localRefName = `refs/heads/${branchName}`;
  const remoteRefName = `refs/remotes/${remote}/${branchName}`;
  await fetchWithRetry(toRepoPath(repoPath), [remote, `+${localRefName}:${remoteRefName}`], {
    env,
  });
  if (!localExists) return 'remote';

  const { stdout: counts } = await execFileAsync(
    'git',
    ['-C', repoPath, 'rev-list', '--left-right', '--count', `${localRefName}...${remoteRefName}`],
    { timeout: GIT_TREE_TIMEOUT_MS }
  );
  const [localOnly, remoteOnly] = counts.trim().split(/\s+/).map(Number);
  if (localOnly > 0 && remoteOnly > 0) {
    throw new ExistingBranchDivergedError(
      branchName,
      `${remote}/${branchName}`,
      localOnly,
      remoteOnly
    );
  }
  if (remoteOnly === 0) return 'local';
  // A local-repo fetch without `+` only fast-forwards, and git refuses it for a
  // branch checked out in another worktree, so it cannot discard or move work
  // that changed after the commit count.
  await fetchWithRetry(toRepoPath(repoPath), ['.', `${remoteRefName}:${localRefName}`]);
  return 'fast_forwarded';
}

/**
 * Delete a branch and track the result. Never throws - branch deletion is best-effort.
 * Returns true if branch was deleted or already gone, false if deletion failed.
 */
export async function deleteBranchTracked(
  repoPath: string,
  branchName: string,
  result: DestroyResult
): Promise<boolean> {
  try {
    await runWorktreeCommand(repoPath, { run: 'force-delete-branch', branch: branchName });
    getLog().debug({ repoPath, branchName }, 'branch_deleted');
    return true;
  } catch (error) {
    const err = error as Error;
    try {
      if (
        !(await localBranchExists(
          toRepoPath(repoPath),
          toBranchName(branchName),
          GIT_TREE_TIMEOUT_MS
        ))
      )
        return true;
      const checkedOut = (await listWorktrees(toRepoPath(repoPath))).some(
        w => w.branch === branchName
      );
      if (checkedOut) {
        result.warnings.push(
          `Cannot delete branch '${branchName}': branch is checked out elsewhere`
        );
        return false;
      }
    } catch (inspectionError) {
      getLog().warn(
        { err: inspectionError, repoPath, branchName },
        'branch_delete_inspection_failed'
      );
    }
    result.warnings.push(`Unexpected error deleting branch '${branchName}': ${err.message}`);
    getLog().error({ err, repoPath, branchName }, 'branch_delete_failed');
    return false;
  }
}
