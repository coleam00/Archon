/**
 * What stops an operator from completing a named branch: the checks `isolationComplete` runs
 * before it removes the branch's worktree and local branch. Whether the work has landed is the
 * sweeps' own judgment (`judgeBranchForRemoval`). The rest is stricter than the sweeps'
 * `checkRemoval` on purpose: an explicit completion refuses anything it cannot prove safe, and
 * the operator overrides every blocker at once with `force`.
 *
 * Every check runs, in safety order, and a check that cannot run is itself a blocker.
 */
import {
  execFileAsync,
  getUniqueCommitCount,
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
import { readCheckoutHolders } from '../../db/isolation-env-users';
import { branchPullRequestReads } from '../branch-pull-requests';
import { explainWorktreeLink } from '../worktree-link';
import { landedByContent, landingBases, readLocalTips, type GitLanding } from './git-landing';
import { getLog } from './log';
import {
  judgeBranchForRemoval,
  readSettingsBase,
  type MergeVerdict,
  type UnlandedWork,
} from './merge-verdict';
import { readCleanupRemote, sweepRemoteTips } from './run-lock';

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
    /** Whether the work has landed could not be checked, such as when the remote cannot be read. */
    'landing_unverified',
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

/** The landing judgment the sweeps use; undefined, and a blocker, when it cannot be made. */
async function judgeCompletion(
  env: CompletionEnvironment,
  remote: string,
  check: CompletionCheck
): Promise<MergeVerdict | undefined> {
  try {
    const verdict = await judgeBranchForRemoval({
      env,
      repoPath: toRepoPath(env.codebase_default_cwd),
      remote,
      readBranchPullRequests: branchPullRequestReads(),
      remoteTips: sweepRemoteTips(),
    });
    if (verdict.kind === 'kept' && verdict.cause === 'open_pr')
      check.blockers.push({
        reason: 'open_pull_request',
        message: `open PR on ${remote} for ${env.branch_name} or containing its commits`,
      });
    if (verdict.kind === 'kept' && verdict.cause === 'pr_unverified')
      check.blockers.push({
        reason: 'pull_request_unverified',
        message: `could not check for open PRs on ${remote}: ${verdict.reason}`,
      });
    return verdict;
  } catch (error) {
    landingUnverified(env, error as Error, check);
    return undefined;
  }
}

function landingUnverified(env: CompletionEnvironment, err: Error, check: CompletionCheck): void {
  getLog().warn({ err, branch: env.branch_name }, 'isolation.complete_landing_check_failed');
  check.blockers.push({
    reason: 'landing_unverified',
    message: `could not check whether the work has landed (${err.message}) — refusing to delete unverified`,
  });
}

/** How many unlanded commits a refusal names; the rest are counted. */
const NAMED_COMMITS = 10;

function uniqueCommitsBlocker(count: number, work?: Partial<UnlandedWork>): CompletionBlocker {
  const { lookedIn = [], unlanded = [], unread = [] } = work ?? {};
  const parts = [`${String(count)} commit(s) unique to this branch or its worktree`];
  const places = lookedIn.join(' or ');
  if (unlanded.length > 0) {
    const more = unlanded.length - NAMED_COMMITS;
    parts.push(
      `commits not found in ${places}: ${unlanded.slice(0, NAMED_COMMITS).join(', ')}` +
        (more > 0 ? ` and ${String(more)} more` : '')
    );
  } else if (places) parts.push(`the work was not found in ${places}`);
  return { reason: 'unique_commits', message: [...parts, ...unread].join('; ') };
}

async function checkCompletionUnpushedCommits(
  env: CompletionEnvironment,
  remote: string,
  check: CompletionCheck
): Promise<void> {
  const branch = env.branch_name;
  try {
    // `--ignore-missing` passes a branch that is not on the remote: the unique-commit check
    // covers it. So every failed log is a refusal.
    const { stdout } = await execFileAsync(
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
    const unpushed = stdout.trim().split('\n').filter(Boolean).length;
    if (unpushed > 0)
      check.blockers.push({
        reason: 'unpushed_commits',
        message: `${String(unpushed)} commit(s) not pushed to ${remote}`,
      });
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_unpushed_check_failed');
    check.blockers.push({
      reason: 'commits_unverified',
      message: `could not verify commits not pushed to ${remote} (${err.message}) — refusing to delete unverified`,
    });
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

/** Work that has landed may go; otherwise every commit must survive somewhere else. */
async function checkCompletionWithRemote(
  env: CompletionEnvironment,
  remote: string,
  check: CompletionCheck
): Promise<void> {
  const verdict = await judgeCompletion(env, remote, check);
  if (verdict?.kind === 'merged') {
    check.notes.push(`${env.branch_name} has landed: ${verdict.proof}.`);
    return;
  }
  const uniqueCommitCount = await countUniqueCommits(env, remote, check);
  await checkCompletionUnpushedCommits(env, remote, check);
  if (!uniqueCommitCount) return;
  const work = verdict && 'unlanded' in verdict ? verdict : undefined;
  check.blockers.push(uniqueCommitsBlocker(uniqueCommitCount, work));
}

/**
 * The commit check for a repository with no remote. It has no pull request or push to check,
 * so commits held by another branch or tag, or work that landed on a local base, are the proof
 * that completing loses nothing. Refusing even then would leave only `force`, which also
 * discards uncommitted work.
 */
async function checkCompletionWithoutRemote(
  env: CompletionEnvironment,
  check: CompletionCheck
): Promise<void> {
  const uniqueCommitCount = await countUniqueCommits(env, null, check);
  if (uniqueCommitCount === undefined) return;
  const unchecked = 'the repository has no remote, so no pull request or push check ran; ';
  if (uniqueCommitCount === 0) {
    check.notes.push(
      `${unchecked}every commit on ${env.branch_name} and in its worktree is on another branch or tag.`
    );
    return;
  }
  let lookedIn: string[] = [];
  let landing: GitLanding = { base: null, unread: [] };
  try {
    const repoPath = toRepoPath(env.codebase_default_cwd);
    const projectBase = await readSettingsBase(env.codebase_id, repoPath);
    const local = await landingBases(env, repoPath, { remote: null, projectBase });
    lookedIn = local.found.map(({ name }) => name);
    landing = await landedByContent(env, repoPath, await readLocalTips(repoPath, env), local);
  } catch (error) {
    landingUnverified(env, error as Error, check);
  }
  if (landing.base !== null) {
    check.notes.push(`${unchecked}${env.branch_name} has landed: its work is on ${landing.base}.`);
    return;
  }
  const unread = ['the repository has no remote', ...landing.unread];
  check.blockers.push(uniqueCommitsBlocker(uniqueCommitCount, { lookedIn, unread }));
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
    await checkCompletionWithRemote(env, choice.name, check);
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
