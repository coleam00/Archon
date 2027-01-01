// Whether age may remove a worktree: the one rule the server's schedule and
// `isolation cleanup --days` share. The branch's evidence is judged first, then its age.
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { getLastCommitDate, toBranchName, toWorktreePath, worktreeExists } from '@archon/git';
import type { RepoPath } from '@archon/git';
import type { ReadBranchPullRequests } from '@archon/workflows/pull-request-read';
import { loadRepoConfig } from '../../config/config-loader';
import {
  judgeBranchForRemoval,
  NO_MERGE_REMOTE_REASON,
  resolveMergeRemote,
  type MergeVerdict,
} from './merge-verdict';
import type { RemoteTipsReader } from './run-lock';

/** What one sweep by age reads once and shares across every environment. */
export interface SweepReads {
  /** Asks forge plugins, found once per sweep (branchPullRequestReads). */
  readBranchPullRequests: ReadBranchPullRequests;
  /** Each repository's remote tips, listed once per sweep (sweepRemoteTips). */
  remoteTips: RemoteTipsReader;
}

/**
 * What git and the forge say about a swept environment's branch. A throw is the caller's to
 * report as a failure. It must not fall through to age: an unresolved merge check would then
 * be indistinguishable from confirmed-unmerged work and lose its branch.
 */
export async function judgeSweptBranch(
  env: IsolationEnvironmentRow,
  repoPath: RepoPath,
  { readBranchPullRequests, remoteTips }: SweepReads
): Promise<MergeVerdict> {
  const remote = await resolveMergeRemote(repoPath, await loadRepoConfig(repoPath));
  // Kept, not left to age: nothing has judged this work unmerged.
  if (!remote) return { kind: 'kept', reason: NO_MERGE_REMOTE_REASON };
  // Fetches the remote once per sweep, so the judgment's base is current.
  await remoteTips(repoPath);
  return judgeBranchForRemoval({
    repoPath,
    branchName: toBranchName(env.branch_name),
    codebaseId: env.codebase_id,
    readBranchPullRequests,
    remote,
    worktreePath: toWorktreePath(env.working_path),
  });
}

/** `kept`: the branch's evidence keeps it at any age. `recent`: it is not old enough yet. */
export type StaleVerdict = { kind: 'stale' } | { kind: 'kept' | 'recent'; reason: string };

/**
 * Whether `staleDays` of age may remove an environment whose branch was judged `verdict`. An
 * open PR or an unverifiable merge state keeps it. The exception is an environment with both
 * worktree and branch gone: nothing local is left to lose, so age alone settles it.
 */
export async function judgeStaleness(
  env: IsolationEnvironmentRow,
  verdict: MergeVerdict,
  staleDays: number
): Promise<StaleVerdict> {
  const worktreePath = toWorktreePath(env.working_path);
  const present = await worktreeExists(worktreePath);
  if (verdict.kind === 'kept' || (verdict.kind === 'unjudgeable' && present))
    return { kind: 'kept', reason: verdict.reason };

  const isRecent = (date: Date): boolean =>
    (Date.now() - date.getTime()) / (1000 * 60 * 60 * 24) < staleDays;
  // Only a present worktree has a commit of its own: in a directory that lost its .git, Git
  // answers from the repository around it.
  const lastCommit = present ? await getLastCommitDate(worktreePath) : null;
  if (lastCommit && isRecent(lastCommit))
    return { kind: 'recent', reason: `its last commit is newer than ${staleDays} day(s)` };
  if (isRecent(new Date(env.created_at)))
    return { kind: 'recent', reason: `it was created less than ${staleDays} day(s) ago` };
  return { kind: 'stale' };
}
