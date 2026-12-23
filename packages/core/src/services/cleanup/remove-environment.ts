import {
  getIsolationProvider,
  readWorktreeBranchCreated,
  readWorktreeCreationId,
} from '@archon/isolation';
import {
  heldCheckoutReason,
  holderLogFields,
  type CheckoutRemoval,
  type HeldCheckoutReason,
} from '@archon/isolation/types';
import type { FailedRunRelease, IsolationEnvironmentRow } from '@archon/isolation';
import {
  inspectRemoteBranch,
  readRemovalWork,
  readUncommittedWork,
  removalWorkReason,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { RemovalWork, RepoPath } from '@archon/git';
import { unknownPlatformReason, type UnknownPlatformReason } from '../../platforms/registry';
import * as isolationEnvDb from '../../db/isolation-environments';
import * as codebaseDb from '../../db/codebases';
import { getLog } from './log';
import { readCleanupRemote } from './run-lock';

export interface RemoveEnvironmentOptions {
  /** Removes the checkout even with uncommitted work in it (the provider's force removal). */
  discardUncommittedWork?: boolean;
  /** Skips the lease's holder read: the checkout goes even while something holds it. */
  overrideHolders?: boolean;
  /**
   * Deletes the local branch even when this environment did not create it (an adopted
   * branch). Set by callers whose checks authorize finishing the branch. Remote branches
   * are never deleted.
   */
  deleteLocalBranch?: boolean;
  /** A failed run's hold the caller's content checks released (checkRemoval's `release`). */
  release?: FailedRunRelease;
  /**
   * Untouched `worktree.copyFiles` copies are not work (checkRemoval's
   * `removeUntouchedCopies`, set only once a merge verdict ruled out an open PR). The
   * provider reads the checkout again and lets Git remove them with the checkout.
   */
  removeUntouchedCopies?: boolean;
}

const NON_WORKTREE_CLEANUP_REASON =
  'not a worktree environment; archon isolation cleanup --days 0 only removes eligible containers from registered platforms that do not retain workspaces. Cancel or abandon the owning workflow first if it is live or resumable.';

const INCOMPLETE_REMOVAL_REASON = 'filesystem removal incomplete; environment remains active';

/**
 * What a removal did: the one classification every caller counts and renders from. A
 * closed union, so a caller that switches on it fails type-check when an outcome is added.
 */
export type RemovalOutcome =
  | { kind: 'removed' }
  /** Not this function's to remove; nothing on disk changed. */
  | {
      kind: 'refused';
      reason: 'already destroyed' | typeof NON_WORKTREE_CLEANUP_REASON | UnknownPlatformReason;
    }
  /** Kept for the work removal would discard, worded by `removalWorkReason`; nothing changed. */
  | { kind: 'refused'; work: Exclude<RemovalWork, 'none'>; reason: string }
  /** Something held the checkout when the removal claim read it; nothing on disk changed. */
  | { kind: 'held'; reason: HeldCheckoutReason }
  /** The provider left part of the checkout behind; the registration stays active. */
  | { kind: 'incomplete'; reason: typeof INCOMPLETE_REMOVAL_REASON };

export interface RemoveEnvironmentResult {
  outcome: RemovalOutcome;
  /** Whether the worktree was removed from disk */
  worktreeRemoved: boolean;
  /** Whether the branch was deleted (null if branch cleanup was not attempted) */
  branchDeleted: boolean | null;
  /** Warnings from partial cleanup (e.g., branch couldn't be deleted) */
  warnings: string[];
}

function untouched(outcome: RemovalOutcome): RemoveEnvironmentResult {
  return { outcome, worktreeRemoved: false, branchDeleted: false, warnings: [] };
}

type DestroyResult = Awaited<ReturnType<ReturnType<typeof getIsolationProvider>['destroy']>>;

/**
 * Remove a specific environment through the checkout lease. A checkout something holds when
 * the claim reads it is kept, as `held`. Unexpected failures throw.
 */
export async function removeEnvironment(
  env: IsolationEnvironmentRow,
  options?: RemoveEnvironmentOptions
): Promise<RemoveEnvironmentResult> {
  const refusal = removalRefusal(env);
  if (refusal) return untouched({ kind: 'refused', reason: refusal });

  const canonicalRepoPath = await readCanonicalRepoPath(env);
  // Check if directory exists before attempting removal
  const pathExists = await worktreeExists(toWorktreePath(env.working_path));

  try {
    const work =
      pathExists && !options?.discardUncommittedWork ? await readBlockingWork(env, options) : null;
    if (work) return untouched({ kind: 'refused', work, reason: removalWorkReason(work) });
    const removal = await destroyRegisteredWorktree(env, canonicalRepoPath, options);
    if (removal.kind === 'held') {
      getLog().info({ envId: env.id, ...holderLogFields(removal.holder) }, 'env_removal_held');
      return untouched({ kind: 'held', reason: heldCheckoutReason(removal.holder) });
    }
    return reportRemoval(env, removal.result);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, envId: env.id }, 'env_remove_failed');
    throw err;
  }
}

/** Why the environment is not this function's to remove, before anything touches disk. */
function removalRefusal(
  env: IsolationEnvironmentRow
): Exclude<Extract<RemovalOutcome, { kind: 'refused' }>, { work: unknown }>['reason'] | null {
  if (env.status === 'destroyed') {
    getLog().debug({ envId: env.id }, 'env_already_destroyed');
    return 'already destroyed';
  }
  if (env.provider !== 'worktree') return NON_WORKTREE_CLEANUP_REASON;
  return unknownPlatformReason(env.created_by_platform) ?? null;
}

/** The codebase's main checkout, which branch cleanup runs against. */
async function readCanonicalRepoPath(env: IsolationEnvironmentRow): Promise<RepoPath | undefined> {
  if (!env.codebase_id) return undefined;
  const codebase = await codebaseDb.getCodebase(env.codebase_id);
  return codebase?.default_cwd ? toRepoPath(codebase.default_cwd) : undefined;
}

/** The work that keeps the checkout, or null when removal would discard nothing. */
async function readBlockingWork(
  env: IsolationEnvironmentRow,
  options: RemoveEnvironmentOptions | undefined
): Promise<Exclude<RemovalWork, 'none'> | null> {
  const path = toWorktreePath(env.working_path);
  const work = options?.removeUntouchedCopies
    ? await readUncommittedWork(path)
    : await readRemovalWork(path);
  if (work === 'none' || work === 'untouched-copies') return null;
  getLog().warn(
    { envId: env.id, workingPath: env.working_path, work },
    'env_has_uncommitted_changes'
  );
  return work;
}

async function destroyRegisteredWorktree(
  env: IsolationEnvironmentRow,
  canonicalRepoPath: RepoPath | undefined,
  options: RemoveEnvironmentOptions | undefined
): Promise<CheckoutRemoval<DestroyResult>> {
  // The lease reads holders inside its claim; starts read the claim (claimCheckoutReleased),
  // so a start and this removal never both proceed.
  const lease = options?.overrideHolders ? { force: true as const } : { release: options?.release };
  return isolationEnvDb.withCheckoutRemoval(env, lease, async markDestroyed => {
    const provider = getIsolationProvider();
    // A branch this environment did not create (an existing branch it checked out)
    // may hold the only copy of someone's commits, so local deletion requires
    // `deleteLocalBranch`, which the cleanup policy or an operator's explicit
    // `archon isolation complete` sets.
    const deleteBranch = readWorktreeBranchCreated(env.metadata) || options?.deleteLocalBranch;
    const destroyResult = await provider.destroy(env.working_path, {
      force: options?.discardUncommittedWork ?? false,
      creationId: readWorktreeCreationId(env.metadata) ?? undefined,
      ...(deleteBranch ? { branchName: toBranchName(env.branch_name) } : {}),
      ...(options?.removeUntouchedCopies ? { removeUntouchedCopies: true } : {}),
      canonicalRepoPath,
    });

    if (destroyResult.worktreeRemoved && destroyResult.directoryClean) await markDestroyed();
    return destroyResult;
  });
}

function reportRemoval(
  env: IsolationEnvironmentRow,
  destroyResult: DestroyResult
): RemoveEnvironmentResult {
  const removed = destroyResult.worktreeRemoved && destroyResult.directoryClean;
  if (destroyResult.warnings.length > 0) {
    getLog().warn({ envId: env.id, warnings: destroyResult.warnings }, 'env_partial_cleanup');
  }
  if (removed) getLog().info({ envId: env.id, workingPath: env.working_path }, 'env_removed');
  return {
    outcome: removed
      ? { kind: 'removed' }
      : { kind: 'incomplete', reason: INCOMPLETE_REMOVAL_REASON },
    worktreeRemoved: destroyResult.worktreeRemoved,
    branchDeleted: destroyResult.branchDeleted,
    warnings: destroyResult.warnings,
  };
}

/**
 * The note for the remote branch a finished removal kept, read live from the cleanup
 * remote: null when there is no remote or the branch is not on it. A remote-tracking ref
 * is not evidence, since it outlives a branch the forge deleted after merge. The removal
 * has already happened when this runs, so a failed read never throws: it becomes a note
 * that the remote could not be checked.
 */
export async function readRetainedRemoteBranch(
  repoPath: RepoPath,
  branch: string
): Promise<string | null> {
  let remote: string | null = null;
  try {
    const choice = await readCleanupRemote(repoPath);
    if (choice.kind !== 'remote') return null;
    remote = choice.name;
    const read = await inspectRemoteBranch({ kind: 'local', repoPath, remote }, branch);
    if (read.status === 'unavailable') return uncheckedRemoteNote(remote, branch, read.evidence);
    if (!read.exists) return null;
    // A remote OID cannot prove registration ownership after the claim commits:
    // a replacement may publish the same commit before a delayed push executes.
    return `Remote branch '${remote}/${branch}' kept: Archon never deletes remote branches, because registration ownership cannot be verified after local cleanup. Delete it yourself once nothing uses it (see "Recovering remote branch cleanup" in the CLI reference).`;
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch, repoPath }, 'isolation.retained_remote_branch_read_failed');
    return uncheckedRemoteNote(remote, branch, err.message);
  }
}

function uncheckedRemoteNote(remote: string | null, branch: string, evidence: string): string {
  const where = remote ? `remote '${remote}'` : 'the remote';
  return `Could not check ${where} for branch '${branch}' (${evidence}); Archon never deletes remote branches, so anything there was kept.`;
}
