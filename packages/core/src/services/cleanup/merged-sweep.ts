import type { IsolationEnvironmentRow, PrLookup } from '@archon/isolation';
import { toBranchName, toRepoPath, toWorktreePath } from '@archon/git';
import type { RepoPath } from '@archon/git';
import { loadRepoConfig } from '../../config/config-loader';
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../../platforms/registry';
import * as isolationEnvDb from '../../db/isolation-environments';
import {
  judgeBranchForRemoval,
  NO_MERGE_REMOTE_REASON,
  resolveMergeRemote,
  skipReasonFor,
  type MergeVerdict,
} from './merge-verdict';
import {
  checkOnRemoteRemoval,
  checkRemoval,
  sweepRemoteTips,
  type ReleasedFailedRun,
  type RemoteTipsReader,
} from './run-lock';
import { removeEnvironment, type RemoveEnvironmentResult } from './remove-environment';
import { checkoutExists } from './checkout-presence';
import { reconcileGhosts } from './ghosts';
import { releaseGoneCheckouts, type GoneCheckoutRelease } from './repository-gone';
import { getLog } from './log';

/**
 * Result from cleanup operations with detailed information
 */
export interface CleanupOperationResult {
  errors: { branchName: string; error: string }[];
  removed: string[];
  warnings: { branchName: string; message: string }[];
  skipped: { branchName: string; reason: string }[];
  /** Removed environments that a failed run no longer locked. */
  releasedFailedRuns: ({ branchName: string } & ReleasedFailedRun)[];
}

function recordCleanupRemoval(
  result: CleanupOperationResult,
  branchName: string,
  removal: RemoveEnvironmentResult,
  released: ReleasedFailedRun | null
): void {
  result.warnings.push(...removal.warnings.map(message => ({ branchName, message })));
  const { outcome } = removal;
  switch (outcome.kind) {
    case 'removed':
      result.removed.push(branchName);
      if (released) result.releasedFailedRuns.push({ branchName, ...released });
      return;
    case 'refused':
    case 'held':
      result.skipped.push({ branchName, reason: outcome.reason });
      return;
    case 'incomplete':
      result.errors.push({ branchName, error: outcome.reason });
      return;
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled removal outcome ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * One codebase's merged cleanup: swept, or, because its checkout is gone, not checked
 * (`released: false`) or released on the operator's `releaseGone` (`released: true`).
 */
export type MergedCleanupOutcome =
  | { kind: 'swept'; result: CleanupOperationResult }
  | {
      kind: 'repository-gone';
      released: false;
      environments: { branchName: string; workingPath: string }[];
    }
  | { kind: 'repository-gone'; released: true; releases: GoneCheckoutRelease[] };

/** What every environment in one merged sweep is judged against. */
interface MergedSweep {
  repoPath: RepoPath;
  mainRepoPath: string;
  remote: string;
  includeClosed: boolean;
  prStateCache: Map<string, PrLookup>;
  remoteTips: RemoteTipsReader;
  result: CleanupOperationResult;
}

/**
 * Remove a codebase's worktree environments whose branches are merged, keeping any with
 * uncommitted changes or a live workflow run. A run's own worktree whose branch is not
 * merged goes too when every local tip is on a ref of the remote (checkOnRemoteRemoval);
 * its remote branch is kept. Every route into the merged sweep calls this.
 *
 * A checkout directory that does not exist is not swept: every Git check would fail. Its
 * worktree records are reported, and released (releaseGoneCheckouts) only on the
 * operator's explicit `releaseGone`, because code cannot tell a deleted repository from an
 * unmounted disk. `releaseGone` does nothing to a checkout that exists, so no record of an
 * existing repository is released this way. A checkout that exists but cannot be read
 * still fails the sweep.
 * A repository with no merge remote (see resolveMergeRemote) keeps every worktree that
 * reaches merge judgment.
 */
export async function cleanupMergedWorktrees(
  codebaseId: string,
  mainRepoPath: string,
  options: { includeClosed?: boolean; releaseGone?: boolean } = {}
): Promise<MergedCleanupOutcome> {
  getRegisteredPlatformPolicies();
  const listed = (await isolationEnvDb.listByCodebase(codebaseId)).filter(
    env => env.provider === 'worktree'
  );
  if (!(await checkoutExists(mainRepoPath))) {
    getLog().warn(
      { codebaseId, repoPath: mainRepoPath, environments: listed.length },
      'isolation.merged_cleanup_repository_gone'
    );
    if (options.releaseGone) {
      return {
        kind: 'repository-gone',
        released: true,
        releases: await releaseGoneCheckouts(codebaseId, mainRepoPath, listed),
      };
    }
    return {
      kind: 'repository-gone',
      released: false,
      environments: listed.map(env => ({
        branchName: env.branch_name,
        workingPath: env.working_path,
      })),
    };
  }
  // The repository is there, so a worktree whose own directory is missing is a ghost: one
  // nothing holds is retired through the lease here, before merge judgment could keep it.
  const ghosts = await reconcileGhosts(listed);
  const environments = listed.filter(env => !ghosts.has(env.id));
  const result: CleanupOperationResult = {
    errors: [],
    removed: [],
    warnings: [],
    skipped: [],
    releasedFailedRuns: [],
  };
  // No worktree to judge: a folder project with only containers has no Git to ask.
  if (environments.length === 0) return { kind: 'swept', result };
  const sweep = await openMergedSweep(codebaseId, mainRepoPath, environments.length, {
    includeClosed: options.includeClosed ?? false,
    result,
  });

  for (const env of environments) {
    const reason = unknownPlatformReason(env.created_by_platform);
    if (reason || !sweep) {
      result.skipped.push({
        branchName: env.branch_name,
        reason: reason ?? NO_MERGE_REMOTE_REASON,
      });
      continue;
    }
    await sweepMergedEnvironment(env, sweep);
  }

  return { kind: 'swept', result };
}

/** The sweep's shared judgment context, or null when the repository has no merge remote. */
async function openMergedSweep(
  codebaseId: string,
  mainRepoPath: string,
  environments: number,
  shared: Pick<MergedSweep, 'includeClosed' | 'result'>
): Promise<MergedSweep | null> {
  const repoPath = toRepoPath(mainRepoPath);
  const remote = await resolveMergeRemote(repoPath, await loadRepoConfig(mainRepoPath));
  if (!remote) {
    getLog().info(
      { codebaseId, repoPath: mainRepoPath, environments },
      'isolation.merged_cleanup_no_remote'
    );
    return null;
  }
  return {
    repoPath,
    mainRepoPath,
    remote,
    prStateCache: new Map<string, PrLookup>(),
    remoteTips: sweepRemoteTips(),
    ...shared,
  };
}

async function sweepMergedEnvironment(
  env: IsolationEnvironmentRow,
  sweep: MergedSweep
): Promise<void> {
  const verdict = await judgeMergedEnvironment(env, sweep);
  if (verdict === 'merged' || verdict === 'pr-closed') {
    await removeMergedEnvironment(env, verdict, sweep);
    return;
  }
  if (!verdict) return;
  // Only `unmerged`: every tip was found and no open PR was seen. Under `unknown-commit` a
  // commit the repository lacks is on none of its refs, so nothing here could remove it.
  if (verdict === 'unmerged' && (await removeOnRemoteEnvironment(env, sweep))) {
    return;
  }
  const reason =
    verdict === 'unmerged' ? 'no cleanup evidence covers all local tips' : skipReasonFor(verdict);
  if (reason) sweep.result.skipped.push({ branchName: env.branch_name, reason });
}

/**
 * An unmerged run-owned worktree: removed, or skipped with what keeps it. False when the
 * worktree is not run-owned, leaving the merge verdict's reason. Nothing about the branch
 * is merged, so its remote branch is not touched.
 */
async function removeOnRemoteEnvironment(
  env: IsolationEnvironmentRow,
  sweep: MergedSweep
): Promise<boolean> {
  try {
    const check = await checkOnRemoteRemoval(env, sweep.repoPath, sweep.remoteTips);
    if (!check) return false;
    if (check.blocker) {
      sweep.result.skipped.push({ branchName: env.branch_name, reason: check.blocker.display });
      return true;
    }
    const removeResult = await removeEnvironment(env, { release: check.release });
    recordCleanupRemoval(sweep.result, env.branch_name, removeResult, check.released);
  } catch (error) {
    sweep.result.errors.push({ branchName: env.branch_name, error: (error as Error).message });
  }
  return true;
}

/** The environment's merge verdict, or null when the check failed and is recorded as an error. */
async function judgeMergedEnvironment(
  env: IsolationEnvironmentRow,
  sweep: MergedSweep
): Promise<MergeVerdict | null> {
  try {
    // Fetches the remote once per sweep, so the judgment's base is current.
    await sweep.remoteTips(sweep.repoPath);
    return await judgeBranchForRemoval({
      repoPath: sweep.repoPath,
      branchName: toBranchName(env.branch_name),
      prStateCache: sweep.prStateCache,
      remote: sweep.remote,
      includeClosed: sweep.includeClosed,
      worktreePath: toWorktreePath(env.working_path),
    });
  } catch (error) {
    const err = error as Error;
    getLog().warn(
      { err, branchName: env.branch_name, repoPath: sweep.mainRepoPath },
      'cleanup.merge_check_failed'
    );
    sweep.result.errors.push({
      branchName: env.branch_name,
      error: `merge check failed: ${err.message}`,
    });
    return null;
  }
}

async function removeMergedEnvironment(
  env: IsolationEnvironmentRow,
  verdict: 'merged' | 'pr-closed',
  sweep: MergedSweep
): Promise<void> {
  try {
    const check = await checkRemoval(env, sweep.repoPath, { kind: verdict });
    if (check.blocker) {
      sweep.result.skipped.push({ branchName: env.branch_name, reason: check.blocker.display });
      return;
    }
    const removeResult = await removeEnvironment(env, {
      deleteRemoteBranch: true,
      release: check.release,
      removeUntouchedCopies: check.removeUntouchedCopies,
    });
    recordCleanupRemoval(sweep.result, env.branch_name, removeResult, check.released);
  } catch (error) {
    const err = error as Error;
    sweep.result.errors.push({ branchName: env.branch_name, error: err.message });
  }
}
