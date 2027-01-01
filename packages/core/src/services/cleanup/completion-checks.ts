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
import type { RemoteChoice } from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { z } from 'zod';
import { loadRepoConfig } from '../../config/config-loader';
import { readCheckoutHolders } from '../../db/isolation-env-users';
import { branchPullRequestReads } from '../branch-pull-requests';
import { explainWorktreeLink } from '../worktree-link';
import { getLog } from './log';
import { readBranchPrEvidence, readLocalTips } from './merge-verdict';
import { readCleanupRemote } from './run-lock';

export const completionBlockerSchema = z.object({
  reason: z.enum([
    'uncommitted_work',
    'uncommitted_unverified',
    /** A run, or another holder, owns the checkout. */
    'held',
    'holder_unverified',
    /** Several remotes, no `origin` among them, and `worktree.remote` does not choose one. */
    'remote_ambiguous',
    /** The repo config or the remotes could not be read, so no remote was checked. */
    'remote_unverified',
    'open_pull_request',
    'pull_request_unverified',
    /** No remote branch, and its content is not on the remote base branch. */
    'remote_branch_missing',
    'remote_branch_unverified',
    'unpushed_commits',
    'unique_commits',
    /** The unique or unpushed commits could not be counted. */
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

/** Why a read of the environment's worktree failed, with the fix when its link is broken. */
async function worktreeReadFailure(env: CompletionEnvironment, error: unknown): Promise<string> {
  const explained = await explainWorktreeLink(error, toWorktreePath(env.working_path), {
    id: env.codebase_id,
    default_cwd: env.codebase_default_cwd,
  });
  return explained instanceof Error ? explained.message : String(explained);
}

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
      message: `could not verify uncommitted changes (${await worktreeReadFailure(env, error)})`,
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
      {
        repoPath,
        branchName,
        remote,
        worktreePath,
        codebaseId: env.codebase_id,
        readBranchPullRequests: branchPullRequestReads(),
      },
      await readLocalTips(repoPath, branchName, worktreePath)
    );
    // NO_OPEN's `commits` is not a blocker here: the unique-commit and unpushed
    // checks already refuse local-only work.
    if (evidence.state === 'OPEN') {
      check.blockers.push({
        reason: 'open_pull_request',
        message: `open PR on ${remote} for ${branch} or containing its commits`,
      });
    } else if (evidence.state === 'UNAVAILABLE') {
      check.blockers.push({
        reason: 'pull_request_unverified',
        message: `could not check for open PRs on ${remote} (${evidence.reason}) — refusing to delete unverified`,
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
  check: CompletionCheck
): Promise<void> {
  const branch = env.branch_name;
  try {
    const repoPath = toRepoPath(env.codebase_default_cwd);
    const worktreePath = toWorktreePath(env.working_path);
    const configuredBase = (await loadRepoConfig(env.codebase_default_cwd)).worktree?.baseBranch;
    const baseBranch = configuredBase
      ? toBranchName(configuredBase)
      : await getDefaultBranch(repoPath, remote);
    const remoteBaseRef = `${remote}/${baseBranch}`;
    const strict = { throwOnExpectedError: true };
    // Both tips `countUniqueCommits` counts must be on the base: a detached HEAD can hold
    // commits the branch does not.
    if (
      (await isPatchEquivalent(repoPath, toBranchName(branch), remoteBaseRef, strict)) &&
      (!(await worktreeExists(worktreePath)) ||
        (await isPatchEquivalent(worktreePath, 'HEAD', remoteBaseRef, strict)))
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
        `could not verify whether ${branch}'s content is already on the base branch of ${remote} ` +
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
  return {
    reason: 'unique_commits',
    message: `${String(count)} commit(s) unique to this branch or its worktree`,
  };
}

async function checkCompletionUnpushedCommits(
  env: CompletionEnvironment,
  remote: string,
  uniqueCommitCount: number | undefined,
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
        message: `${String(unpushedLines.length)} commit(s) not pushed to ${remote}`,
      });
    }
    if (uniqueCommitCount === undefined || uniqueCommitCount === 0) return;
    if (await isCompletionRemoteRefMissing(env, remote)) {
      await checkMissingRemoteBranch(env, remote, check);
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
      message: `could not verify commits not pushed to ${remote} (${err.message}) — refusing to delete unverified`,
    });
    getLog().warn({ err, branch }, 'isolation.complete_unpushed_check_failed');
  }
}

/** Count the commits only this branch and its worktree hold; undefined, and a blocker, when Git cannot. */
async function countUniqueCommits(
  env: CompletionEnvironment,
  remote: string | null,
  check: CompletionCheck
): Promise<number | undefined> {
  const branch = env.branch_name;
  try {
    const worktreePath = toWorktreePath(env.working_path);
    return await getUniqueCommitCount(
      toRepoPath(env.codebase_default_cwd),
      toBranchName(branch),
      remote,
      (await worktreeExists(worktreePath)) ? worktreePath : null
    );
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_unique_commit_check_failed');
    check.blockers.push({
      reason: 'commits_unverified',
      message: `could not determine unique commits (${await worktreeReadFailure(env, error)}) — refusing to delete unverified`,
    });
    return undefined;
  }
}

/** The remote cleanup reads for this repository; null, and a blocker, when it cannot be read. */
async function readCompletionRemote(
  env: CompletionEnvironment,
  check: CompletionCheck
): Promise<RemoteChoice | null> {
  try {
    return await readCleanupRemote(toRepoPath(env.codebase_default_cwd));
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch: env.branch_name }, 'isolation.complete_remote_read_failed');
    check.blockers.push({
      reason: 'remote_unverified',
      message: `could not read which remote to check (${err.message}) — refusing to delete unverified`,
    });
    return null;
  }
}

/**
 * The commit check for a repository with no remote. It has no pull request or push to check,
 * so commits held by another branch or tag are the proof that completing loses nothing.
 * Refusing even then would leave only `force`, which also discards uncommitted work.
 */
async function checkCompletionWithoutRemote(
  env: CompletionEnvironment,
  check: CompletionCheck
): Promise<void> {
  const uniqueCommitCount = await countUniqueCommits(env, null, check);
  if (uniqueCommitCount === undefined) return;
  if (uniqueCommitCount > 0) {
    const { reason, message } = uniqueCommitsBlocker(uniqueCommitCount);
    check.blockers.push({ reason, message: `${message}, and the repository has no remote` });
    return;
  }
  check.notes.push(
    'the repository has no remote, so no pull request or push check ran; ' +
      `every commit on ${env.branch_name} and in its worktree is on another branch or tag.`
  );
}

/** Run every completion check on `env`, in safety order, and return what they found. */
export async function readCompletionBlockers(env: CompletionEnvironment): Promise<CompletionCheck> {
  const check: CompletionCheck = { blockers: [], notes: [] };
  await checkCompletionWorktree(env, check);
  await checkCompletionLiveRun(env, check);
  const choice = await readCompletionRemote(env, check);
  if (choice?.kind === 'none') {
    await checkCompletionWithoutRemote(env, check);
    return check;
  }
  if (choice?.kind === 'remote') {
    const remote = choice.name;
    await checkCompletionPullRequests(env, remote, check);
    const uniqueCommitCount = await countUniqueCommits(env, remote, check);
    await checkCompletionUnpushedCommits(env, remote, uniqueCommitCount, check);
    return check;
  }
  if (choice?.kind === 'ambiguous') {
    check.blockers.push({
      reason: 'remote_ambiguous',
      message:
        `several remotes (${choice.remotes.join(', ')}) and none chosen; set worktree.remote in ` +
        '.archon/config.yaml to the remote this branch is pushed to',
    });
  }
  // No remote to check against. The refusal still counts the commits it would lose.
  const uniqueCommitCount = await countUniqueCommits(env, null, check);
  if (uniqueCommitCount) check.blockers.push(uniqueCommitsBlocker(uniqueCommitCount));
  return check;
}
