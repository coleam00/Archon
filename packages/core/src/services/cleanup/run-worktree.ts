// The worktree a workflow run created: assessed and released when the run completes, once
// more when the run that started it completes, and reclaimed when it is abandoned.
import { lstat } from 'node:fs/promises';
import {
  isContainerRun,
  readOwnedWorktree,
  type OwnedWorktree,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { WorktreeDisposition } from '@archon/workflows/schemas/terminal-record';
import {
  claimedOrThrow,
  retireMissingCheckout,
  WORKTREE_BRANCH_REMOVED_AT,
} from '@archon/isolation/types';
import {
  getIsolationProvider,
  isGeneratedTaskBranch,
  readWorktreeBranchCreated,
  readWorktreeCreationId,
  type IIsolationStore,
} from '@archon/isolation';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import {
  commitOf,
  getCurrentBranchStrict,
  isWorktreeRegistered,
  localBranchExists,
  readRemovalWork,
  removalWorkReason,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { BranchName, RepoPath, WorktreePath } from '@archon/git';
import { deleteBranchAt } from '@archon/git/delete-branch';
import { sameDirectory } from '@archon/paths/canonical-path';
import { retainsWorkspace, unknownPlatformReason } from '../../platforms/registry';
import * as codebaseDb from '../../db/codebases';
import type * as envUsersDb from '../../db/isolation-env-users';
import { countUnpushedCommits, listRemoteTips } from './run-lock';
import { getLog } from './log';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  type CompletedWorktree,
} from '@archon/workflows/deps';

export interface ReleasedWorktree {
  path: string;
  branch: string;
  /** True when the branch never moved off the commit it was cut from and went with the worktree. */
  branchDeleted: boolean;
}

export interface RunWorktreeRelease {
  released?: ReleasedWorktree;
  warnings: string[];
}

export interface WorktreeOwnershipReaders {
  getCodebase: typeof codebaseDb.getCodebase;
  /** Completion only: a conversation's checkout is not its run's to release. */
  isConversationCheckout: typeof envUsersDb.isConversationCheckout;
}

/** What removing a run's worktree reads; completion also reads whether a conversation keeps it. */
type RemovalReaders = Pick<WorktreeOwnershipReaders, 'getCodebase'>;

/** Runs before the registration claim; the check it returns runs under the worktree lock. */
type PrepareCheck = (env: IsolationEnvironmentRow, repo: RepoPath) => Promise<() => Promise<void>>;

/** True when the isolation record is the worktree this run's creation proof names. */
function proofMatches(
  env: IsolationEnvironmentRow | null,
  run: WorkflowRun,
  proof: OwnedWorktree
): env is IsolationEnvironmentRow {
  return (
    env?.provider === 'worktree' &&
    env.codebase_id === run.codebase_id &&
    env.working_path === run.working_path &&
    readWorktreeCreationId(env.metadata) === proof.creationId
  );
}

/** The isolation record and repository behind a run's creation proof; throws when they disagree. */
async function resolveOwnedWorktree(
  run: WorkflowRun,
  proof: OwnedWorktree,
  store: IIsolationStore,
  getCodebase: WorktreeOwnershipReaders['getCodebase']
): Promise<{ env: IsolationEnvironmentRow; repo: RepoPath }> {
  const env = await store.getById(proof.envId);
  if (!proofMatches(env, run, proof)) {
    throw new Error('creation proof does not match its isolation record');
  }
  const reason = unknownPlatformReason(env.created_by_platform);
  if (reason) throw new Error(reason);
  const codebase = run.codebase_id ? await getCodebase(run.codebase_id) : null;
  if (!codebase) throw new Error('canonical repository is unavailable');
  return { env, repo: toRepoPath(codebase.default_cwd) };
}

/** The places besides a worktree's own branch that may hold its commits. */
interface CommitHolders {
  /** The commits they are at. The remote's are read once, so this is safe in a claim. */
  tips(): Promise<readonly string[]>;
  /** Where a commit that none of them holds is missing from, in words. */
  none: string;
}

/** Network: never call in a claim. */
type ReadHolders = (repo: RepoPath) => Promise<CommitHolders>;

/** At a run's own end only the remote counts. */
const remoteHolders: ReadHolders = async repo => {
  const tips = await listRemoteTips(repo);
  return { tips: async () => tips, none: 'on no remote' };
};

/**
 * At its parent's end a child's commits are also held by the branch the parent's checkout is
 * on. That tip is read anew each time: a branch reset in between no longer counts. A detached
 * HEAD holds nothing, because its commit is lost with the checkout.
 */
async function parentHolders(parent: WorkflowRun, repo: RepoPath): Promise<CommitHolders> {
  const remote = await remoteHolders(repo);
  const branch = parent.working_path
    ? await getCurrentBranchStrict(toWorktreePath(parent.working_path))
    : null;
  if (!branch) return remote;
  return {
    tips: async () => {
      const tip = await commitOf(repo, `refs/heads/${branch}`);
      return tip ? [...(await remote.tips()), tip] : remote.tips();
    },
    none: `${remote.none} and not on the parent run's branch ${branch}`,
  };
}

async function judgeLocalCompletedWorktree(
  env: IsolationEnvironmentRow,
  repo: RepoPath,
  holders: CommitHolders
): Promise<WorktreeDisposition> {
  const path = toWorktreePath(env.working_path);
  const work = (await worktreeExists(path)) ? await readRemovalWork(path) : 'none';
  if (work !== 'none') {
    return {
      disposition: 'retained',
      reason: 'uncommitted_changes',
      detail: removalWorkReason(work),
    };
  }
  const commits = await countUnpushedCommits(env, repo, await holders.tips());
  if (commits > 0) {
    return {
      disposition: 'retained',
      reason: 'unpushed_commits',
      detail: `${String(commits)} commit(s) ${holders.none}`,
    };
  }
  return { disposition: 'release' };
}

/**
 * Decide what happens to the worktree a completed run created. Null when the run has
 * no creation proof, its launch named the worktree's branch, or a conversation works in it
 * (a chat thread's checkout outlives its runs): only a checkout on the run's own generated
 * branch that no conversation keeps is the run's to remove. A failed check is reported as a
 * retention, never thrown.
 */
export async function assessCompletedRunWorktree(
  run: WorkflowRun,
  store: IIsolationStore,
  readers: WorktreeOwnershipReaders
): Promise<WorktreeDisposition | null> {
  const proof = readOwnedWorktree(run.metadata);
  if (!proof || isContainerRun(run)) return null;
  try {
    const { env, repo } = await resolveOwnedWorktree(run, proof, store, readers.getCodebase);
    return await judgeCompletedRun(run, env, repo, store, readers, remoteHolders);
  } catch (err) {
    return checkFailed(run, err);
  }
}

function checkFailed(run: WorkflowRun, err: unknown): WorktreeDisposition {
  getLog().warn({ err, workflowRunId: run.id }, 'completed_worktree_assess_failed');
  return { disposition: 'retained', reason: 'check_failed', detail: (err as Error).message };
}

async function judgeCompletedRun(
  run: WorkflowRun,
  env: IsolationEnvironmentRow,
  repo: RepoPath,
  store: IIsolationStore,
  readers: WorktreeOwnershipReaders,
  readHolders: ReadHolders
): Promise<WorktreeDisposition | null> {
  if (!isGeneratedTaskBranch(env) || (await readers.isConversationCheckout(env.id))) return null;
  if (retainsWorkspace(env.created_by_platform)) {
    return { disposition: 'retained', reason: 'workspace_retained' };
  }
  // A completing run is still claimable here, and its own hand-off is written with its
  // completion, after this: keepHandedOff in the engine keeps what that hand-off takes.
  const holder = await store.readCheckoutHolder(env.id, { excludeRunId: run.id });
  if (holder) {
    return {
      disposition: 'retained',
      reason: 'in_use',
      detail: holder.display,
    };
  }
  return judgeLocalCompletedWorktree(env, repo, await readHolders(repo));
}

/**
 * Judge the completed children of a completing run once more, now that the run's own branch
 * may hold their commits. Lists each child with something left to remove or to report: a
 * worktree, or the local branch of one already removed. The remote is read once for all, and
 * only when a child needs it. A failed check is that child's retention, never thrown.
 */
export async function assessChildWorktrees(
  parent: WorkflowRun,
  children: readonly WorkflowRun[],
  store: IIsolationStore,
  readers: WorktreeOwnershipReaders
): Promise<CompletedWorktree[]> {
  let holders: Promise<CommitHolders> | undefined;
  const readHolders: ReadHolders = repo => (holders ??= parentHolders(parent, repo));
  const assessed: CompletedWorktree[] = [];
  for (const child of children) {
    const worktree = await assessChildWorktree(child, store, readers, readHolders);
    if (worktree) assessed.push(worktree);
  }
  return assessed;
}

async function assessChildWorktree(
  child: WorkflowRun,
  store: IIsolationStore,
  readers: WorktreeOwnershipReaders,
  readHolders: ReadHolders
): Promise<CompletedWorktree | null> {
  const proof = readOwnedWorktree(child.metadata);
  const path = child.working_path;
  if (!proof || !path || isContainerRun(child)) return null;
  let present = true;
  try {
    present = await pathExists(toWorktreePath(path));
    const { env, repo } = await resolveOwnedWorktree(child, proof, store, readers.getCodebase);
    // An active record without a checkout here may be another host's: not this run's to settle.
    if (present !== (env.status === 'active')) return null;
    if (!present && !(await localBranchExists(repo, toBranchName(env.branch_name)))) return null;
    const disposition = await judgeCompletedRun(child, env, repo, store, readers, readHolders);
    if (!disposition) return null;
    if (!present && disposition.disposition === 'retained') {
      getLog().info({ workflowRunId: child.id, disposition }, 'child_branch_kept');
      return null;
    }
    return {
      path,
      disposition,
      release: async () => {
        if (present) await releaseCompletedRunWorktree(child, store, readers, readHolders);
        await removeHeldBranch(env, repo, store, readHolders);
      },
    };
  } catch (err) {
    const disposition = checkFailed(child, err);
    // Without a checkout only a branch is left, and no worktree to report as kept.
    if (!present) return null;
    const release = (): Promise<void> => Promise.reject(err as Error);
    return { path, disposition, release };
  }
}

/**
 * Delete the local branch of a removed worktree when other refs hold all its commits. The tip
 * is read before the count and the delete names it, so a commit that lands in between makes
 * Git refuse. It is recorded before the delete, so an interrupted one leaves no branch missing
 * without the commit that brings it back. The worktree is gone by then: a failure is logged,
 * never thrown.
 */
async function removeHeldBranch(
  env: IsolationEnvironmentRow,
  repo: RepoPath,
  store: IIsolationStore,
  readHolders: ReadHolders
): Promise<void> {
  const branch = createdBranch(env);
  if (!branch) return;
  try {
    const tip = await commitOf(repo, `refs/heads/${branch}`);
    if (!tip) return;
    const holders = await readHolders(repo);
    const commits = await countUnpushedCommits(env, repo, await holders.tips());
    if (commits > 0) {
      getLog().info({ envId: env.id, branch, commits }, 'held_branch_kept');
      return;
    }
    await store.updateMetadata(env.id, { [WORKTREE_BRANCH_REMOVED_AT]: tip });
    const result = await deleteBranchAt(repo, branch, tip);
    if (result !== 'deleted') getLog().info({ envId: env.id, branch, result }, 'held_branch_kept');
  } catch (err) {
    getLog().warn({ err, envId: env.id, branch }, 'held_branch_delete_failed');
  }
}

/**
 * Remove a completed run's worktree. Its branch goes too when it holds no commit of its
 * own (see `unusedBranch`); a branch with work is kept here, and a child's goes at its parent's
 * end once its commits are held elsewhere (see `removeHeldBranch`). Remote tips are read
 * before the claim; local checks rerun under the lock against them.
 */
export async function releaseCompletedRunWorktree(
  run: WorkflowRun,
  store: IIsolationStore,
  readers: RemovalReaders,
  readHolders: ReadHolders = remoteHolders
): Promise<void> {
  const result = await reclaimOwnedWorktree(run, store, readers, async (env, repo) => {
    const holders = await readHolders(repo);
    return async () => {
      const disposition = await judgeLocalCompletedWorktree(env, repo, holders);
      if (disposition.disposition !== 'release') {
        throw new Error(`worktree is no longer releasable: ${disposition.reason}`);
      }
    };
  });
  if (result.warnings.length > 0) {
    getLog().warn(
      { workflowRunId: run.id, warnings: result.warnings },
      'completed_worktree_release_warnings'
    );
  }
}

async function reclaimOwnedWorktree(
  run: WorkflowRun,
  store: IIsolationStore,
  readers: RemovalReaders,
  prepareCheck?: PrepareCheck
): Promise<RunWorktreeRelease> {
  const proof = readOwnedWorktree(run.metadata);
  if (!proof) return unprovenCheckoutRelease(run, readers);
  const { env, repo } = await resolveOwnedWorktree(run, proof, store, readers.getCodebase);
  const path = toWorktreePath(env.working_path);
  if (!(await pathExists(path))) return settleAbsentCheckout(env, repo, path, store);
  if (env.status === 'destroyed') refuse('a path exists for an already destroyed environment');
  const beforeRemove = await prepareCheck?.(env, repo);
  // The lease reads every holder inside its claim: another run, a start this checkout
  // was handed to, or open asks or waits (this run's own included) that will hand it on.
  const removal = await store.withCheckoutRemoval(env, {}, async markDestroyed => {
    const result = await getIsolationProvider().destroy(path, {
      canonicalRepoPath: repo,
      guardedRemoval: {
        creationId: proof.creationId,
        beforeRemove: async () => {
          await beforeRemove?.();
          await markDestroyed();
        },
      },
    });
    if (!result.worktreeRemoved || !result.directoryClean) {
      // The provider's warnings say what was left on disk and that it needs inspection.
      refuse(['filesystem removal incomplete', ...result.warnings].join('; '));
    }
    const warnings = [...result.warnings];
    const unused = unusedBranch(run, env);
    let branchDeleted = false;
    if (unused) {
      // The worktree is already removed and recorded destroyed: a failed delete is a
      // warning, never a failed release.
      try {
        branchDeleted = (await deleteBranchAt(repo, unused.branch, unused.cutFrom)) === 'deleted';
      } catch (err) {
        getLog().warn({ err, workflowRunId: run.id }, 'run_branch_delete_failed');
        warnings.push(`Kept branch ${unused.branch} for run ${run.id}: ${(err as Error).message}`);
      }
    }
    return { released: { path, branch: env.branch_name, branchDeleted }, warnings };
  });
  return claimedOrThrow(removal);
}

/** The record's branch when it is Archon's to delete: generated for the run and made by it. */
function createdBranch(env: IsolationEnvironmentRow): BranchName | null {
  return isGeneratedTaskBranch(env) && readWorktreeBranchCreated(env.metadata)
    ? toBranchName(env.branch_name)
    : null;
}

/**
 * The run's branch when deleting it at its start point is safe to try: the engine
 * generated it for the run, this creation made it, and the run recorded the commit it
 * was cut from. Without a recorded start point the branch is kept, because a kept
 * branch costs one `git branch -d` and a deleted one may cost work.
 */
function unusedBranch(
  run: WorkflowRun,
  env: IsolationEnvironmentRow
): { branch: BranchName; cutFrom: string } | null {
  const cutFrom =
    run.checkout_baseline?.kind === 'git' ? run.checkout_baseline.cutFromCommit : undefined;
  if (cutFrom === undefined) return null;
  const branch = createdBranch(env);
  return branch && { branch, cutFrom };
}

function refuse(reason: string): never {
  throw new Error(reason);
}

async function pathExists(path: WorktreePath): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return false;
  }
}

/**
 * A run without a creation proof: nothing is removed, and a checkout it may have used is
 * reported, unless it is the project's own, which is meant to stay.
 */
async function unprovenCheckoutRelease(
  run: WorkflowRun,
  readers: RemovalReaders
): Promise<RunWorktreeRelease> {
  if (isContainerRun(run)) return { warnings: [] };
  const codebase = run.codebase_id ? await readers.getCodebase(run.codebase_id) : null;
  if (codebase?.kind === 'folder') return { warnings: [] };
  // A path whose canonical form cannot be read (a link loop, an unreadable parent) is not known
  // to be the project's own checkout, so the warning stays.
  if (
    codebase &&
    run.working_path &&
    (await sameDirectory(run.working_path, codebase.default_cwd).catch(() => false))
  ) {
    return { warnings: [] };
  }
  return {
    warnings: run.working_path
      ? [
          `Retained checkout ${run.working_path} for run ${run.id}: no valid proof this run created it. Inspect it and use explicit isolation cleanup if appropriate.`,
        ]
      : [],
  };
}

/**
 * True when the worktree a run created has nothing left to release: its isolation record
 * matches the creation proof and says destroyed, the checkout is gone from disk, and Git no
 * longer registers it. This is the read side of what reclaimOwnedWorktree's markDestroyed and
 * settleAbsentCheckout write. Any other state is reclaimRunWorktree's to release or report,
 * so this answers false for it. A failed read (store, filesystem, Git) throws.
 */
export async function isOwnedWorktreeReleased(
  run: WorkflowRun,
  store: IIsolationStore,
  getCodebase: (id: string) => Promise<{ default_cwd: string } | null>
): Promise<boolean> {
  const proof = readOwnedWorktree(run.metadata);
  if (!proof) return false;
  const env = await store.getById(proof.envId);
  if (!proofMatches(env, run, proof) || env.status !== 'destroyed') return false;
  const path = toWorktreePath(env.working_path);
  if (await pathExists(path)) return false;
  const codebase = run.codebase_id ? await getCodebase(run.codebase_id) : null;
  if (!codebase) return false;
  return !(await isWorktreeRegistered(toRepoPath(codebase.default_cwd), path));
}

/**
 * The branch `isolationComplete` finds the worktree this run created by, or undefined when no
 * active isolation record matches its creation proof. A failed read throws.
 */
export async function readOwnedWorktreeBranch(
  run: WorkflowRun,
  store: IIsolationStore
): Promise<string | undefined> {
  const proof = readOwnedWorktree(run.metadata);
  if (!proof) return undefined;
  const env = await store.getById(proof.envId);
  return proofMatches(env, run, proof) && env.status === 'active' ? env.branch_name : undefined;
}

/**
 * The checkout is already gone from disk: record that, unless Git still tracks it.
 * isOwnedWorktreeReleased reads the state this leaves.
 */
async function settleAbsentCheckout(
  env: IsolationEnvironmentRow,
  repo: RepoPath,
  path: WorktreePath,
  store: IIsolationStore
): Promise<RunWorktreeRelease> {
  if (await isWorktreeRegistered(repo, path)) {
    refuse('checkout is absent but still registered with Git');
  }
  if (env.status !== 'destroyed') {
    claimedOrThrow(await retireMissingCheckout(store, env));
  }
  return { warnings: [] };
}

/**
 * Remove the worktree an abandoned run created, discarding uncommitted work.
 * A branch with commits of its own is kept, so committed work stays recoverable; a
 * generated branch still at its start point goes with the worktree.
 */
export async function reclaimRunWorktree(
  run: WorkflowRun,
  store: IIsolationStore,
  readers: RemovalReaders = { getCodebase: codebaseDb.getCodebase }
): Promise<RunWorktreeRelease> {
  try {
    return await reclaimOwnedWorktree(run, store, readers);
  } catch (err) {
    const proof = readOwnedWorktree(run.metadata);
    throw new Error(
      `Could not release worktree for run ${run.id}, environment ${proof?.envId ?? '(unaccounted)'}, checkout ${run.working_path ?? '(missing)'}: ${(err as Error).message}. Fix the cause and retry ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}.`,
      { cause: err }
    );
  }
}
