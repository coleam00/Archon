// One environment's pass through the scheduled cleanup cycle: a missing checkout,
// then a merged branch, then a run's own unmerged one whose tips are all on the remote,
// then a stale one.
import { readWorktreeBranchCreated } from '@archon/isolation';
import { holderLogFields } from '@archon/isolation/types';
import type { RetentionReport } from './reports';
import type { PrLookup } from '@archon/isolation';
import type { ReadOpenPullRequest } from '@archon/workflows/pull-request-read';
import {
  getLastCommitDate,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { RepoPath } from '@archon/git';
import { retainsWorkspace, unknownPlatformReason } from '../../platforms/registry';
import * as isolationEnvDb from '../../db/isolation-environments';
import { readCheckoutHolders } from '../../db/isolation-env-users';
import { loadRepoConfig } from '../../config/config-loader';
import { assertAbsoluteDefaultCwd } from '../../utils/codebase-path';
import { judgeBranchForRemoval, NO_MERGE_REMOTE_REASON, resolveMergeRemote } from './merge-verdict';
import {
  checkOnRemoteRemoval,
  checkRemoval,
  countUnpushedCommits,
  toUnpushedLock,
  type RemoteTipsReader,
  type RemovalBlocker,
} from './run-lock';
import { removeEnvironment, type RemoveEnvironmentResult } from './remove-environment';
import type { ReleasedFailedRun } from './reports';
import { getLog } from './log';

export interface CleanupReport {
  removed: string[];
  skipped: { id: string; reason: string }[];
  errors: { id: string; error: string }[];
  sessionsDeleted: number;
  /** Removed environments that a failed run no longer locked, keyed by env id. */
  releasedFailedRuns: ({ id: string } & ReleasedFailedRun)[];
  /** The run-file retention pass; absent when `retention.days` is false or the pass failed. */
  retention?: RetentionReport;
}

/** State one scheduled cycle shares across every environment it sweeps. */
export interface ScheduledSweep {
  staleDays: number;
  /** Invocation cache shared across every registered repository. */
  prStateCache: Map<string, PrLookup>;
  /** Asks forge plugins, found once per cycle (openPullRequestLookups). */
  readOpenPullRequest: ReadOpenPullRequest;
  /** Each repository's remote tips, listed once per cycle (sweepRemoteTips). */
  remoteTips: RemoteTipsReader;
  report: CleanupReport;
}

type SweptEnvironment = Awaited<
  ReturnType<typeof isolationEnvDb.listAllActiveWithCodebase>
>[number];

type RemovalTrigger = 'path missing' | 'merged' | 'on remote' | 'stale';

function recordRemoval(
  report: CleanupReport,
  envId: string,
  removal: RemoveEnvironmentResult,
  reason: RemovalTrigger,
  released: ReleasedFailedRun | null = null
): void {
  const { outcome } = removal;
  switch (outcome.kind) {
    case 'removed':
      report.removed.push(`${envId} (${reason})`);
      if (released) {
        report.releasedFailedRuns.push({ id: envId, ...released });
        getLog().info({ envId, ...released }, 'failed_run_lock_released');
      }
      return;
    case 'refused':
    case 'held':
      report.skipped.push({ id: envId, reason: outcome.reason });
      return;
    case 'incomplete':
      report.errors.push({ id: envId, error: outcome.reason });
      return;
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled removal outcome ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Sweep one environment. A throw is the caller's to record; it leaves the env for the next cycle. */
export async function sweepScheduledEnvironment(
  env: SweptEnvironment,
  sweep: ScheduledSweep
): Promise<void> {
  // Skip if already processing or destroyed
  if (env.status !== 'active' || env.provider !== 'worktree') return;
  const reason = unknownPlatformReason(env.created_by_platform);
  if (reason) {
    sweep.report.skipped.push({ id: env.id, reason });
    return;
  }

  // Before anything reads the project's checkout or retires a record whose worktree is missing.
  assertAbsoluteDefaultCwd(env.codebase_default_cwd, env.codebase_name);

  const pathExists = await worktreeExists(toWorktreePath(env.working_path));
  if (!pathExists && (await sweepMissingPath(env, sweep))) return;

  const mainRepoPath = toRepoPath(env.codebase_default_cwd);
  const remote = await resolveMergeRemote(
    mainRepoPath,
    await loadRepoConfig(env.codebase_default_cwd)
  );
  // Kept, not handed to the stale sweep, as it was when the judgment below failed
  // against an absent origin: nothing has judged this work unmerged.
  if (!remote) {
    sweep.report.skipped.push({ id: env.id, reason: NO_MERGE_REMOTE_REASON });
    return;
  }
  // A throw here reaches the caller, which records the failure and leaves the
  // environment for the next cycle. It must not fall through to the staleness
  // sweep: an unresolved merge check would then be indistinguishable from
  // confirmed-unmerged work and lose its branch to age.
  // Fetches the remote once per cycle, so the judgment's base is current.
  await sweep.remoteTips(mainRepoPath);
  const verdict = await judgeBranchForRemoval({
    repoPath: mainRepoPath,
    branchName: toBranchName(env.branch_name),
    prStateCache: sweep.prStateCache,
    codebaseId: env.codebase_id,
    readOpenPullRequest: sweep.readOpenPullRequest,
    remote,
    worktreePath: toWorktreePath(env.working_path),
  });

  if (verdict.kind === 'merged' || verdict.kind === 'pr-closed') {
    await sweepMerged(env, mainRepoPath, sweep);
    return;
  }
  if (verdict.kind === 'unmerged' && (await sweepOnRemote(env, mainRepoPath, sweep))) {
    return;
  }

  // The staleness sweep below deletes the branch on age alone, so only work
  // git or the PR settled as unmerged may reach it. An open PR or an
  // unverifiable merge state is reported and kept. The exception is a failed
  // run's environment with both worktree and branch gone: nothing local is
  // left to lose, so only the stale window settles its lock.
  if (verdict.kind === 'kept' || (verdict.kind === 'unjudgeable' && pathExists)) {
    sweep.report.skipped.push({ id: env.id, reason: verdict.reason });
    return;
  }

  if (retainsWorkspace(env.created_by_platform)) return;
  await sweepStale(env, mainRepoPath, sweep);
}

/**
 * The checkout is gone from disk. True when this step settled the environment; false
 * hands a failed run's environment on to the merged and stale checks, which settle its
 * lock and handle a missing worktree.
 */
async function sweepMissingPath(env: SweptEnvironment, sweep: ScheduledSweep): Promise<boolean> {
  // Even with the directory gone, marking the env destroyed invalidates
  // the live run's resume handle.
  const { holder: inUse } = await readCheckoutHolders(env.id);
  if (
    inUse &&
    (inUse.reason === 'pending_handoff' || !isolationEnvDb.isSettleableRunStatus(inUse.runStatus))
  ) {
    sweep.report.skipped.push({ id: env.id, reason: `path missing but ${inUse.display}` });
    getLog().info(
      { envId: env.id, ...holderLogFields(inUse) },
      inUse.reason === 'live_run'
        ? 'skip_path_missing_live_run'
        : 'skip_path_missing_pending_handoff'
    );
    return true;
  }
  if (inUse) return false;
  // Removal deletes a branch this environment created, so a branch holding
  // commits on no remote stays, as it does in the stale sweep.
  const repo = toRepoPath(env.codebase_default_cwd);
  const commits = readWorktreeBranchCreated(env.metadata)
    ? await countUnpushedCommits(env, repo, await sweep.remoteTips(repo))
    : 0;
  if (commits > 0) {
    sweep.report.skipped.push({
      id: env.id,
      reason: `path missing but ${toUnpushedLock(env, null, commits).display}`,
    });
    return true;
  }
  const removeResult = await removeEnvironment(env);
  recordRemoval(sweep.report, env.id, removeResult, 'path missing');
  return true;
}

async function sweepMerged(
  env: SweptEnvironment,
  mainRepoPath: RepoPath,
  sweep: ScheduledSweep
): Promise<void> {
  const check = await checkRemoval(env, mainRepoPath, { kind: 'merged' });
  if (check.blocker) {
    const { blocker } = check;
    sweep.report.skipped.push({ id: env.id, reason: `merged but ${blocker.display}` });
    switch (blocker.reason) {
      case 'live_run':
      case 'pending_handoff':
        getLog().info(
          { envId: env.id, ...holderLogFields(blocker) },
          `skip_merged_${blocker.reason}`
        );
        break;
      default:
        getLog().warn({ envId: env.id }, 'skip_merged_uncommitted_changes');
    }
    return;
  }

  const mergedResult = await removeEnvironment(env, {
    deleteLocalBranch: true,
    release: check.release,
    removeUntouchedCopies: check.removeUntouchedCopies,
  });
  recordRemoval(sweep.report, env.id, mergedResult, 'merged', check.released);
}

/**
 * A run's own unmerged worktree whose every tip is on the remote. True when removal ran;
 * false when the worktree is not run-owned or something keeps it, which leaves it to the
 * checks below. The remote branch is kept: nothing about it is merged.
 */
async function sweepOnRemote(
  env: SweptEnvironment,
  mainRepoPath: RepoPath,
  sweep: ScheduledSweep
): Promise<boolean> {
  const check = await checkOnRemoteRemoval(env, mainRepoPath, sweep.remoteTips);
  if (!check || check.blocker) return false;
  const removal = await removeEnvironment(env, { release: check.release });
  recordRemoval(sweep.report, env.id, removal, 'on remote', check.released);
  return true;
}

async function sweepStale(
  env: SweptEnvironment,
  mainRepoPath: RepoPath,
  sweep: ScheduledSweep
): Promise<void> {
  if (!(await isEnvironmentStale(env, sweep.staleDays))) return;
  const check = await checkRemoval(env, mainRepoPath, {
    kind: 'stale',
    staleDays: sweep.staleDays,
    remoteTips: sweep.remoteTips,
  });
  if (check.blocker) {
    sweep.report.skipped.push({ id: env.id, reason: `stale but ${check.blocker.display}` });
    logStaleBlocker(env.id, check.blocker);
    return;
  }

  const staleResult = await removeEnvironment(env, { release: check.release });
  recordRemoval(sweep.report, env.id, staleResult, 'stale', check.released);
}

function logStaleBlocker(envId: string, blocker: RemovalBlocker): void {
  switch (blocker.reason) {
    case 'live_run':
    case 'pending_handoff':
      getLog().info({ envId, ...holderLogFields(blocker) }, `skip_stale_${blocker.reason}`);
      break;
    case 'unpushed_commits':
      getLog().warn({ envId, runId: blocker.runId }, 'skip_stale_unpushed_commits');
      break;
    case 'uncommitted_changes':
      getLog().warn({ envId }, 'skip_stale_uncommitted_changes');
      break;
  }
}

/**
 * Check if an environment is stale based on activity
 */
async function isEnvironmentStale(env: SweptEnvironment, staleDays: number): Promise<boolean> {
  // Check last commit date in the worktree
  const lastCommit = await getLastCommitDate(toWorktreePath(env.working_path));
  if (lastCommit) {
    const daysSinceCommit = (Date.now() - lastCommit.getTime()) / (1000 * 60 * 60 * 24);
    if (daysSinceCommit < staleDays) {
      return false; // Recent commit activity
    }
  }

  // Check environment creation date as fallback
  const daysSinceCreation =
    (Date.now() - new Date(env.created_at).getTime()) / (1000 * 60 * 60 * 24);
  return daysSinceCreation >= staleDays;
}
