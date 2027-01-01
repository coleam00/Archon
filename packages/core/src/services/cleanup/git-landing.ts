/**
 * The Git half of "has this work landed": which bases to look at, and whether one of them has
 * the work of every local tip. `merge-verdict.ts` adds the pull requests. Callers that ask no
 * forge (`/status`, a completion without a remote) read it directly.
 */
import {
  commitOf,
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

/** The base refs the work may have landed on, in order, and why one was left out. */
export interface LandingBases {
  refs: string[];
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
 * A tracking ref outlives the remote branch it records, so with `live`, what the remote
 * advertises now, only a branch that is still there is a base. `/status` reads no remote and
 * passes none.
 */
export async function landingBases(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  from: { remote: string | null; projectBase: ProjectBase | undefined; live?: RemoteTips }
): Promise<LandingBases> {
  const { remote, projectBase } = from;
  const bases: LandingBases = { refs: [], unread: [] };
  for (const branch of new Set([readWorktreeBaseBranch(env.metadata), projectBase?.branch])) {
    if (branch === undefined) continue;
    const isProjectBase = branch === projectBase?.branch;
    // The branch is no proof of its own work, except pushed to a remote that has it as its base.
    if (branch === env.branch_name && (remote === null || !isProjectBase)) continue;
    const ref = remote === null ? landingBranchRef(null, branch) : `${remote}/${branch}`;
    const problem = await baseProblem(repoPath, { branch, ref }, from);
    if (problem === null) bases.refs.push(ref);
    else bases.unread.push(`${ref} was not compared, because it ${problem}`);
  }
  return bases;
}

/** Why a branch is no base to compare with, with the fix when a setting names it; else null. */
async function baseProblem(
  repoPath: RepoPath,
  { branch, ref }: { branch: string; ref: string },
  { remote, projectBase, live }: Parameters<typeof landingBases>[2]
): Promise<string | null> {
  const fix =
    branch === projectBase?.branch && projectBase.fix !== undefined ? `. ${projectBase.fix}` : '';
  if (live && !live.branches.has(branch)) return `is not on the remote${fix}`;
  if ((await commitOf(repoPath, ref)) !== undefined) return null;
  return remote === null ? `does not exist${fix}` : 'has not been fetched';
}

type Tip =
  | { kind: 'branch'; path: RepoPath; rev: BranchName }
  | { kind: 'worktree'; path: WorktreePath; rev: 'HEAD' };
type TipCheck = (tip: Tip, base: string) => Promise<boolean>;

/**
 * The first base that has the work of every local tip. One base must cover them all, and a
 * branch whose ref is gone proves nothing here.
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
  for (const base of bases.refs) {
    if (!(await covers(branch, base))) continue;
    if (!tips.hasWorktree || (await covers(head, base))) return base;
  }
  return null;
}

const coveredByCommits: TipCheck = async (tip, base) =>
  // `isBranchMerged` looks a branch up by name, so it cannot answer for a HEAD.
  (tip.kind === 'branch' && (await isBranchMerged(tip.path, tip.rev, toBranchName(base)))) ||
  (await isPatchEquivalent(tip.path, tip.rev, base, { throwOnExpectedError: true }));

/** The base that has every commit of the local tips, or an equal patch of it; null when none. */
export function landedByCommits(
  env: JudgedEnvironment,
  repoPath: RepoPath,
  tips: LocalTips,
  bases: LandingBases
): Promise<string | null> {
  return firstCoveringBase(env, repoPath, tips, bases, coveredByCommits);
}

/** The base that has the work, or null and what Git could not tell about the bases. */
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
  const base = await firstCoveringBase(env, repoPath, tips, bases, async (tip, ref) => {
    if (await coveredByCommits(tip, ref)) return true;
    const rev = tip.kind === 'worktree' ? tip.rev : `refs/heads/${tip.rev}`;
    const landing = await readContentLanding(tip.path, rev, ref);
    if (landing === 'conflict')
      unread.add(
        `Git cannot tell whether the work is on ${ref}, because merging it there conflicts`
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
