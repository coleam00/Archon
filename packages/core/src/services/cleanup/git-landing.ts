/**
 * The Git half of "has this work landed": which bases to look at, and whether one of them has
 * the work of every local tip. `merge-verdict.ts` adds the pull requests. Callers that ask no
 * forge (`/status`, a completion without a remote) read it directly.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import {
  commitOf,
  fetchBranch,
  isBranchMerged,
  isPatchEquivalent,
  landingBranchRef,
  localBranchExists,
  toBranchName,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { BranchName, RepoPath, WorktreePath } from '@archon/git';
import { readContentLanding } from '@archon/git/content-landing';
import { readWorktreeBaseBranch, type IsolationEnvironmentRow } from '@archon/isolation';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { getLog } from './log';
import type { RemoteTips } from './run-lock';

/** What judging a worktree reads of its record. */
export type JudgedEnvironment = Pick<
  IsolationEnvironmentRow,
  'branch_name' | 'working_path' | 'codebase_id' | 'metadata'
>;

/** Which local tips of the branch still exist; removal deletes every one of them. */
export interface LocalTips {
  refExists: boolean;
  hasWorktree: boolean;
}

export async function readLocalTips(
  repoPath: RepoPath,
  env: Pick<JudgedEnvironment, 'branch_name' | 'working_path'>
): Promise<LocalTips> {
  return {
    refExists: await localBranchExists(repoPath, toBranchName(env.branch_name)),
    hasWorktree: await worktreeExists(toWorktreePath(env.working_path)),
  };
}

/** A base to compare the work with: the ref an operator knows it by, and the commit compared. */
export interface LandingBase {
  name: string;
  commit: string;
}

/** The bases the work may have landed on, in order, and why one was left out. */
export interface LandingBases {
  found: LandingBase[];
  unread: string[];
}

/** The project's base branch, and how to fix the setting that names it, when one does. */
export interface ProjectBase {
  branch: string;
  fix?: string;
}

/**
 * The base the worktree was cut from, then the project's base: work cut from one branch can
 * land on the other. `remote` is null for a repository that has none, whose bases are local.
 *
 * With `live`, what the remote advertises now, a base is the commit it advertises. The tracking
 * ref is not read: it outlives the remote branch, and a fetch refreshes only the branches the
 * clone's refspec covers. `/status` reads no remote, passes none, and gets the tracking ref.
 */
export async function landingBases(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  from: { remote: string | null; projectBase: ProjectBase | undefined; live?: RemoteTips }
): Promise<LandingBases> {
  const { remote, projectBase, live } = from;
  const bases: LandingBases = { found: [], unread: [] };
  for (const branch of baseBranches(env, remote, projectBase?.branch)) {
    const name = remote === null ? landingBranchRef(null, branch) : `${remote}/${branch}`;
    const read = await readBase(repoPath, { name, branch }, remote, live);
    if ('commit' in read) bases.found.push({ name, commit: read.commit });
    else {
      const fix = read.gone && branch === projectBase?.branch ? projectBase.fix : undefined;
      const problem = `${name} was not compared, because it ${read.problem}`;
      bases.unread.push(fix === undefined ? problem : `${problem}. ${fix}`);
    }
  }
  return bases;
}

/** The branches to read as bases, each once. */
function baseBranches(
  env: JudgedEnvironment,
  remote: string | null,
  projectBase: string | undefined
): string[] {
  const branches = new Set([readWorktreeBaseBranch(env.metadata), projectBase]);
  // The branch is no proof of its own work, except pushed to a remote that has it as its base.
  if (remote === null || projectBase !== env.branch_name) branches.delete(env.branch_name);
  return [...branches].filter(branch => branch !== undefined);
}

/** A base's commit, or why there is none; `gone` when the branch itself does not exist. */
type BaseRead = { commit: string } | { problem: string; gone: boolean };

async function readBase(
  repoPath: RepoPath,
  { name, branch }: { name: string; branch: string },
  remote: string | null,
  live: RemoteTips | undefined
): Promise<BaseRead> {
  if (remote !== null && live) return advertisedCommit(repoPath, { remote, branch }, live);
  const commit = await commitOf(repoPath, name);
  if (commit !== undefined) return { commit };
  return remote === null
    ? { problem: 'does not exist', gone: true }
    : { problem: 'has not been fetched', gone: false };
}

/** The commit the remote advertises for `branch`, fetched when this clone does not have it. */
async function advertisedCommit(
  repoPath: RepoPath,
  { remote, branch }: { remote: string; branch: string },
  live: RemoteTips
): Promise<BaseRead> {
  const commit = live.branches.get(branch);
  if (commit === undefined) return { problem: 'is not on the remote', gone: true };
  if ((await commitOf(repoPath, commit)) !== undefined) return { commit };
  try {
    await fetchBranch(repoPath, remote, toBranchName(branch));
  } catch (error) {
    const reason = redactCredentialText(error instanceof Error ? error.message : String(error));
    getLog().warn({ repoPath, remote, branch, reason }, 'cleanup.base_fetch_failed');
    tellOperator(`Git could not fetch '${branch}' from remote '${remote}': ${reason}`);
  }
  return (await commitOf(repoPath, commit)) !== undefined
    ? { commit }
    : { problem: 'could not be fetched', gone: false };
}

type Tip =
  | { kind: 'branch'; path: RepoPath; rev: BranchName }
  | { kind: 'worktree'; path: WorktreePath; rev: 'HEAD' };
type TipCheck = (tip: Tip, base: LandingBase) => Promise<boolean>;

/**
 * The name of the first base that has the work of every local tip. One base must cover them
 * all, and a branch whose ref is gone proves nothing here.
 */
async function firstCoveringBase(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  tips: LocalTips,
  bases: LandingBases,
  covers: TipCheck
): Promise<string | null> {
  if (!tips.refExists) return null;
  const branch: Tip = { kind: 'branch', path: repoPath, rev: toBranchName(env.branch_name) };
  const head: Tip = { kind: 'worktree', path: toWorktreePath(env.working_path), rev: 'HEAD' };
  for (const base of bases.found) {
    if (!(await covers(branch, base))) continue;
    if (!tips.hasWorktree || (await covers(head, base))) return base.name;
  }
  return null;
}

const coveredByCommits: TipCheck = async (tip, { commit }) =>
  // `isBranchMerged` looks a branch up by name, so it cannot answer for a HEAD.
  (tip.kind === 'branch' && (await isBranchMerged(tip.path, tip.rev, commit))) ||
  (await isPatchEquivalent(tip.path, tip.rev, commit, { throwOnExpectedError: true }));

/** The name of the base that has every commit of the local tips, or an equal patch of it; null when none. */
export function landedByCommits(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  tips: LocalTips,
  bases: LandingBases
): Promise<string | null> {
  return firstCoveringBase(env, repoPath, tips, bases, coveredByCommits);
}

/** The name of the base that has the work, or null and what Git could not tell about the bases. */
export type GitLanding = { base: string } | { base: null; unread: string[] };

/**
 * `landedByCommits`, and for a tip it does not cover whether merging it into the base would
 * change nothing, which also sees a squash of several commits.
 */
export async function landedByContent(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  tips: LocalTips,
  bases: LandingBases
): Promise<GitLanding> {
  const unread = new Set(bases.unread);
  const base = await firstCoveringBase(env, repoPath, tips, bases, async (tip, base) => {
    if (await coveredByCommits(tip, base)) return true;
    const rev = tip.kind === 'worktree' ? tip.rev : `refs/heads/${tip.rev}`;
    const landing = await readContentLanding(tip.path, rev, base.commit);
    if (landing === 'conflict')
      unread.add(
        `Git cannot tell whether the work is on ${base.name}, because merging it there conflicts`
      );
    if (landing === 'unsupported')
      unread.add(
        'only commits were compared, not content, because this Git has no ' +
          '`git merge-tree --write-tree` (2.38 or newer)'
      );
    return landing === 'landed';
  });
  return base === null ? { base, unread: [...unread] } : { base };
}
