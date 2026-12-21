/**
 * What stops an operator from completing a named branch: the checks `isolationComplete` runs
 * before it removes the branch's worktree and local branch. They are stricter than the sweeps'
 * `checkRemoval` on purpose: an explicit completion refuses anything it cannot prove safe, and
 * the operator overrides every blocker at once with `force`.
 *
 * Every check runs, in safety order, and a check that cannot run is itself a blocker.
 */
import {
  execFileAsync,
  getDefaultBranch,
  getUniqueCommitCount,
  isPatchEquivalent,
  readRemovalWork,
  removalWorkReason,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { z } from 'zod';
import { loadRepoConfig } from '../../config/config-loader';
import { readCheckoutHolders } from '../../db/isolation-env-users';
import { getLog } from './log';
import { readBranchPrEvidence, readLocalTips } from './merge-verdict';

export const completionBlockerSchema = z.object({
  reason: z.enum([
    'uncommitted_work',
    'uncommitted_unverified',
    /** A run, or another holder, owns the checkout. */
    'held',
    'holder_unverified',
    'open_pull_request',
    'pull_request_unverified',
    /** No remote branch, and its content is not on the remote base branch. */
    'remote_branch_missing',
    'remote_branch_unverified',
    'unpushed_commits',
    'unique_commits',
    /** The unique or unpushed commits could not be counted, or the repo config did not load. */
    'commits_unverified',
  ]),
  message: z.string(),
});
export type CompletionBlocker = z.infer<typeof completionBlockerSchema>;

/** An environment to complete, with its project's checkout. */
export type CompletionEnvironment = IsolationEnvironmentRow & { codebase_default_cwd: string };

/** What the checks found: the blockers, and notes on what they let through. */
export interface CompletionCheck {
  blockers: CompletionBlocker[];
  notes: string[];
}

type RepoConfig = Awaited<ReturnType<typeof loadRepoConfig>>;

async function checkCompletionWorktree(
  env: CompletionEnvironment,
  check: CompletionCheck
): Promise<void> {
  try {
    const workingPath = toWorktreePath(env.working_path);
    const work = (await worktreeExists(workingPath)) ? await readRemovalWork(workingPath) : 'none';
    if (work !== 'none') {
      check.blockers.push({
        reason: 'uncommitted_work',
        message: `worktree ${removalWorkReason(work)}`,
      });
    }
  } catch (error) {
    getLog().warn(
      { err: error as Error, branch: env.branch_name },
      'isolation.complete_uncommitted_check_failed'
    );
    check.blockers.push({
      reason: 'uncommitted_unverified',
      message: 'could not verify uncommitted changes (worktree path may be missing)',
    });
  }
}

async function checkCompletionLiveRun(
  env: CompletionEnvironment,
  check: CompletionCheck
): Promise<void> {
  try {
    const { holder } = await readCheckoutHolders(env.id);
    if (holder) check.blockers.push({ reason: 'held', message: holder.display });
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch: env.branch_name }, 'isolation.complete_live_run_check_failed');
    check.blockers.push({
      reason: 'holder_unverified',
      message: `could not check for a run that owns this environment (${err.message})`,
    });
  }
}

async function checkCompletionPullRequests(
  env: CompletionEnvironment,
  remote: string,
  check: CompletionCheck
): Promise<void> {
  const branch = env.branch_name;
  try {
    const repoPath = toRepoPath(env.codebase_default_cwd);
    const branchName = toBranchName(branch);
    const worktreePath = toWorktreePath(env.working_path);
    const evidence = await readBranchPrEvidence(
      { repoPath, branchName, remote, worktreePath },
      await readLocalTips(repoPath, branchName, worktreePath)
    );
    // NO_OPEN's hasUnknownCommit is not a blocker here: the unique-commit and unpushed
    // checks already refuse local-only work.
    if (evidence.state === 'OPEN') {
      check.blockers.push({
        reason: 'open_pull_request',
        message: `open PR on ${remote} for ${branch} or containing its commits`,
      });
    } else if (evidence.state === 'UNAVAILABLE') {
      check.blockers.push({
        reason: 'pull_request_unverified',
        message: `could not check for open PRs on ${remote} — refusing to delete unverified`,
      });
    }
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_pr_check_failed');
    check.blockers.push({
      reason: 'pull_request_unverified',
      message: `could not check for open PRs on ${remote} (${err.message}) — refusing to delete unverified`,
    });
  }
}

async function checkMissingRemoteBranch(
  env: CompletionEnvironment,
  remote: string,
  repoConfig: RepoConfig | undefined,
  check: CompletionCheck
): Promise<void> {
  const branch = env.branch_name;
  try {
    const configuredBase = repoConfig?.worktree?.baseBranch;
    const baseBranch = configuredBase
      ? toBranchName(configuredBase)
      : await getDefaultBranch(toRepoPath(env.codebase_default_cwd), remote);
    const remoteBaseRef = `${remote}/${baseBranch}`;
    if (
      await isPatchEquivalent(
        toRepoPath(env.codebase_default_cwd),
        toBranchName(branch),
        remoteBaseRef,
        { throwOnExpectedError: true }
      )
    ) {
      check.notes.push(
        `no ${remote}/${branch} on the remote; content is already on ` +
          `${remoteBaseRef} (squash-merged, or merged locally and never pushed).`
      );
    } else {
      check.blockers.push({
        reason: 'remote_branch_missing',
        message:
          `no ${remote}/${branch} on the remote (deleted or never pushed) ` +
          `and content not found on ${remoteBaseRef}`,
      });
    }
  } catch (patchCheckError) {
    const patchCheckErr = patchCheckError as Error;
    getLog().warn(
      { err: patchCheckErr, branch },
      'isolation.complete_remote_deleted_branch_check_failed'
    );
    check.blockers.push({
      reason: 'remote_branch_unverified',
      message:
        `could not verify whether ${branch}'s content is already on the base branch ` +
        `(${patchCheckErr.message})`,
    });
  }
}

async function isCompletionRemoteRefMissing(
  env: CompletionEnvironment,
  remote: string
): Promise<boolean> {
  const branch = env.branch_name;
  try {
    await execFileAsync(
      'git',
      [
        '-C',
        env.codebase_default_cwd,
        'show-ref',
        '--verify',
        '--quiet',
        `refs/remotes/${remote}/${branch}`,
      ],
      { timeout: 15000 }
    );
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return true;
    getLog().warn({ err: error, branch }, 'isolation.complete_remote_ref_check_failed');
    return false;
  }
}

function uniqueCommitsBlocker(count: number): CompletionBlocker {
  return { reason: 'unique_commits', message: `${String(count)} commit(s) unique to this branch` };
}

async function checkCompletionUnpushedCommits(
  env: CompletionEnvironment,
  remote: string,
  uniqueCommitCount: number | undefined,
  repoConfig: RepoConfig | undefined,
  check: CompletionCheck
): Promise<void> {
  const branch = env.branch_name;
  try {
    // Missing revisions are handled below, so every failed log remains a refusal.
    const unpushedResult = await execFileAsync(
      'git',
      [
        '-C',
        env.codebase_default_cwd,
        'log',
        '--ignore-missing',
        `${remote}/${branch}..${branch}`,
        '--oneline',
      ],
      { timeout: 15000 }
    );
    const unpushedLines = unpushedResult.stdout.trim().split('\n').filter(Boolean);
    if (unpushedLines.length > 0) {
      check.blockers.push({
        reason: 'unpushed_commits',
        message: `${String(unpushedLines.length)} commit(s) not pushed to remote`,
      });
    }
    if (uniqueCommitCount === undefined || uniqueCommitCount === 0) return;
    if (await isCompletionRemoteRefMissing(env, remote)) {
      await checkMissingRemoteBranch(env, remote, repoConfig, check);
      return;
    }
    check.blockers.push(uniqueCommitsBlocker(uniqueCommitCount));
  } catch (error) {
    const err = error as Error;
    if (uniqueCommitCount !== undefined && uniqueCommitCount > 0) {
      check.blockers.push(uniqueCommitsBlocker(uniqueCommitCount));
    }
    check.blockers.push({
      reason: 'commits_unverified',
      message: `could not verify unpushed commits (${err.message}) — refusing to delete unverified`,
    });
    getLog().warn({ err, branch }, 'isolation.complete_unpushed_check_failed');
  }
}

async function checkCompletionCommits(
  env: CompletionEnvironment,
  remote: string,
  config: { repoConfig?: RepoConfig; error?: Error },
  check: CompletionCheck
): Promise<void> {
  let uniqueCommitCount: number | undefined;
  try {
    if (config.error) throw config.error;
    uniqueCommitCount = await getUniqueCommitCount(
      toRepoPath(env.codebase_default_cwd),
      toBranchName(env.branch_name),
      remote
    );
  } catch (error) {
    // A config load failure is reported here, as a commit check it could not run.
    const err = error as Error;
    getLog().warn(
      { err, branch: env.branch_name },
      'isolation.complete_unique_commit_check_failed'
    );
    check.blockers.push({
      reason: 'commits_unverified',
      message: `could not determine unique commits (${err.message}) — refusing to delete unverified`,
    });
  }

  await checkCompletionUnpushedCommits(env, remote, uniqueCommitCount, config.repoConfig, check);
}

/** Run every completion check on `env`, in safety order, and return what they found. */
export async function readCompletionBlockers(env: CompletionEnvironment): Promise<CompletionCheck> {
  const check: CompletionCheck = { blockers: [], notes: [] };
  // A config that fails to load is reported by the commit check; the other checks use origin.
  const config: { repoConfig?: RepoConfig; error?: Error } = {};
  try {
    config.repoConfig = await loadRepoConfig(env.codebase_default_cwd);
  } catch (error) {
    config.error = error as Error;
  }
  const remote = config.repoConfig?.worktree?.remote ?? 'origin';
  await checkCompletionWorktree(env, check);
  await checkCompletionLiveRun(env, check);
  await checkCompletionPullRequests(env, remote, check);
  await checkCompletionCommits(env, remote, config, check);
  return check;
}
