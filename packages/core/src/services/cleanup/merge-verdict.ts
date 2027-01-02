/**
 * Whether a worktree's work has landed, and so whether cleanup may remove its branch. This is
 * the one decision, counting pull requests, for the merged sweep, the sweeps by age and
 * `archon isolation complete`. What Git alone shows is in `git-landing.ts`.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import type {
  BranchPullRequests,
  EndedPullRequest,
  ReadBranchPullRequests,
} from '@archon/workflows/pull-request-read';
import {
  commitOf,
  execFileAsync,
  GitFailure,
  getDefaultBranch,
  getDefaultRemote,
  isRevCoveredBy,
  toWorktreePath,
} from '@archon/git';
import type { RepoPath, WorktreePath } from '@archon/git';
import { baseBranchFix } from '@archon/isolation';
import { settingsBase } from '@archon/isolation/worktree-config';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { loadRepoConfig } from '../../config/config-loader';
import { getCodebase } from '../../db/codebases';
import {
  landedByCommits,
  landedByContent,
  landingBases,
  readLocalTips,
  type JudgedEnvironment,
  type LandingBases,
  type LocalTips,
  type ProjectBase,
} from './git-landing';
import { getLog } from './log';
import type { RemoteTips, RemoteTipsReader } from './run-lock';

/** Git context for a repo's cleanup operations, resolved from repo config. */
export interface RepoGitContext {
  /** The project's base branch on `remote` (readProjectBase). */
  projectBase: ProjectBase;
  /** worktree.remote, else origin; with neither, resolveRepoGitContext throws NoMergeRemoteError. */
  remote: string;
}

/** Why cleanup cannot judge merges for a repository, in the sweeps and in status. */
export const NO_MERGE_REMOTE_REASON =
  'repository has no origin remote and worktree.remote is unset; set worktree.remote to judge merges against another remote';

/** The repository has no remote cleanup may judge a merge against. */
export class NoMergeRemoteError extends Error {
  constructor() {
    super(NO_MERGE_REMOTE_REASON);
    this.name = 'NoMergeRemoteError';
  }
}

/**
 * The remote a project's merges are judged against, and the project's base on it. A repository
 * with no merge remote throws NoMergeRemoteError. A config that fails to load throws, and
 * cleanup surfaces that rather than working around it.
 */
export async function resolveRepoGitContext(
  codebaseId: string,
  repoPath: RepoPath
): Promise<RepoGitContext> {
  const remote = await resolveMergeRemote(repoPath, await loadRepoConfig(repoPath));
  if (!remote) throw new NoMergeRemoteError();
  return { projectBase: await readProjectBase(codebaseId, repoPath, remote), remote };
}

/** The base branch the project's settings name; undefined when they name none. */
export async function readSettingsBase(
  codebaseId: string,
  repoPath: RepoPath
): Promise<ProjectBase | undefined> {
  const configured = (await loadRepoConfig(repoPath)).worktree?.baseBranch;
  const project = await getCodebase(codebaseId);
  const named = settingsBase(configured, project?.default_branch);
  return named && { branch: named.branch, fix: baseBranchFix(named.source, project ?? undefined) };
}

/** The base branch the project's settings name, else the default branch `remote` advertises. */
async function readProjectBase(
  codebaseId: string,
  repoPath: RepoPath,
  remote: string
): Promise<ProjectBase> {
  return (
    (await readSettingsBase(codebaseId, repoPath)) ?? {
      branch: await getDefaultBranch(repoPath, remote),
    }
  );
}

/**
 * The remote merge cleanup judges against: worktree.remote, else origin when it exists.
 * Null means neither, and nothing may be removed as merged. A sole non-origin remote is
 * not auto-selected here: the merge judgment trusts local tracking refs, so widening it
 * to a remote nobody named would widen deletion with it.
 */
export async function resolveMergeRemote(
  repoPath: RepoPath,
  repoConfig: Awaited<ReturnType<typeof loadRepoConfig>>
): Promise<string | null> {
  const configured = repoConfig.worktree?.remote;
  if (configured) return configured;
  return (await getDefaultRemote(repoPath)) === 'origin' ? 'origin' : null;
}

/** What was compared for work that was not shown to have landed. */
export interface UnlandedWork {
  /** Where it was looked for: the base refs, and merged pull requests when the forge was asked. */
  lookedIn: string[];
  /** What could not be read, so a landing only it would show is not seen. */
  unread: string[];
  /** `<short id> <subject>` of each commit found in none of them. */
  unlanded: string[];
}

/**
 * What the evidence says about a branch. For `merged` and `pr-closed`, one base or one eligible
 * PR head covers every existing local tip; `proof` says which. `unmerged` is ordinary unmerged
 * work: every tip was found and no open PR was seen. `kept` and `unjudgeable` carry the reason
 * the operator reads; `unjudgeable` alone means that the branch ref is gone and no PR was found.
 */
export type MergeVerdict =
  | { kind: 'merged'; proof: string }
  | { kind: 'pr-closed' }
  | ({ kind: 'unmerged' } & UnlandedWork)
  | { kind: 'unjudgeable'; reason: string }
  | { kind: 'kept'; cause: 'open_pr' | 'pr_unverified'; reason: string }
  /** The forge does not know a local commit. */
  | ({ kind: 'kept'; cause: 'unknown_commit'; reason: string } & UnlandedWork);

interface BranchPrEvidenceInput {
  /** The environment's record. Its project's credential is the one the forge read takes. */
  env: JudgedEnvironment;
  repoPath: RepoPath;
  remote: string;
  readBranchPullRequests: ReadBranchPullRequests;
}

export interface MergeJudgmentInput extends BranchPrEvidenceInput {
  /** Fetches the remote, and lists what it advertises: the bases are read from that. */
  remoteTips: RemoteTipsReader;
  includeClosed?: boolean;
}

/** What the forge says about the branch and its local tips. Only NO_OPEN permits removal. */
type BranchPrEvidence =
  | { state: 'UNAVAILABLE'; reason: string }
  | { state: 'OPEN' }
  | {
      state: 'NO_OPEN';
      /** Merged and closed PRs; each proves something only when its head covers every local tip. */
      candidates: readonly EndedPullRequest[];
      /** Null when nobody serves the remote's host, so nobody was asked. */
      commits: Extract<BranchPullRequests, { state: 'none_open' }>['commits'] | null;
    };

/**
 * Asks the forge on `remote` about the branch and every local tip, through the forge plugin that
 * serves it. An open PR on any of them keeps the environment, whatever proves the work merged,
 * because its review may still need the checkout. A lookup that cannot run keeps it too: it
 * cannot rule an open PR out. The scheduler drops its report, so the log line is what a
 * server's operator reads.
 *
 * A plugin that cannot look up a commit is asked only for an open PR of the branch, so only Git
 * can prove a merge there. With no plugin for the remote's host nobody is asked, and Git alone
 * decides, except on a GitHub host, where a missing plugin is a lookup that cannot run.
 *
 * Boundary: for a tip already on GitHub's default branch, the commit lookup lists only the
 * merged PR that introduced it, so an open PR on another branch containing it (a promotion
 * PR into a release branch, say) is not seen. That is accepted on purpose: such a tip is
 * integrated work that survives on the remote, so removing the local checkout loses nothing
 * that PR needs. A search-based lookup was rejected: its index lags, it is rate-limited, and
 * a standing promotion PR would keep every merged branch.
 */
async function readBranchPrEvidence(
  input: BranchPrEvidenceInput,
  commits: ReadonlySet<string>
): Promise<BranchPrEvidence> {
  const { repoPath, remote } = input;
  const { branch_name: branchName, codebase_id: codebaseId } = input.env;
  let remoteUrl: string;
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, 'remote', 'get-url', remote], {
      timeout: 10000,
    });
    remoteUrl = stdout.trim();
  } catch (error) {
    // The error can hold the remote's credentials; log only its code.
    const { code } = error as { code?: unknown };
    getLog().warn({ codebaseId, branchName, code }, 'cleanup.pr_remote_read_failed');
    return { state: 'UNAVAILABLE', reason: `Git could not read the URL of remote ${remote}` };
  }
  const answer = await input.readBranchPullRequests({
    remote: remoteUrl,
    branch: branchName,
    commits: [...commits],
    codebaseId,
  });
  if ('failure' in answer) {
    const { kind, message } = answer.failure;
    getLog().warn(
      { codebaseId, branchName, kind, reason: message },
      'cleanup.kept_pr_lookup_failed'
    );
    return { state: 'UNAVAILABLE', reason: message };
  }
  switch (answer.state) {
    case 'open':
      getLog().info({ codebaseId, branchName, url: answer.url }, 'cleanup.kept_open_pr');
      return { state: 'OPEN' };
    case 'no_forge':
      return { state: 'NO_OPEN', candidates: [], commits: null };
    case 'none_open':
      return { state: 'NO_OPEN', candidates: answer.ended, commits: answer.commits };
  }
}

/**
 * Judges a worktree's branch. An open PR or a lookup that cannot run (readBranchPrEvidence)
 * keeps the worktree whatever else proves it merged. Then a base that has the commits, or a
 * covering merged (or included closed) PR, settles it. Landed content is asked last, and only
 * when no merged PR exists: one that does not cover the tips says which commits did not land.
 *
 * A remote that cannot be fetched or listed throws, like every check that could not run.
 */
export async function judgeBranchForRemoval(input: MergeJudgmentInput): Promise<MergeVerdict> {
  const { env, repoPath } = input;
  const live = await input.remoteTips(repoPath);
  const tips = await readLocalTips(repoPath, env);
  const bases = await gitCheck(env, 'read the base branches the work may have landed on', () =>
    readBases(input, live)
  );
  const baseNames = bases.found.map(({ name }) => name);
  const compare = `find out whether the work is on ${baseNames.join(' or ') || 'a base'}`;
  const base = await gitCheck(env, compare, () => landedByCommits(env, repoPath, tips, bases));
  const commits = await resolveTips(input, tips);
  const evidence = await readBranchPrEvidence(input, commits);
  if (evidence.state === 'UNAVAILABLE')
    return {
      kind: 'kept',
      cause: 'pr_unverified',
      reason: `PR state lookup failed (${evidence.reason}) — merge state unverifiable`,
    };
  if (evidence.state === 'OPEN')
    return { kind: 'kept', cause: 'open_pr', reason: 'PR is open (active review)' };
  if (base !== null) return landedOn(base);
  for (const candidate of evidence.candidates) {
    if (candidate.state === 'closed' && !input.includeClosed) continue;
    if (!(await candidateCovers(input, tips, candidate))) continue;
    return candidate.state === 'closed'
      ? { kind: 'pr-closed' }
      : { kind: 'merged', proof: 'a merged pull request has every commit' };
  }
  const mergedHeads = evidence.candidates.flatMap(({ state, headSha }) =>
    state === 'merged' ? [headSha] : []
  );
  return gitCheck(env, compare, async () => {
    const landing =
      mergedHeads.length === 0
        ? await landedByContent(env, repoPath, tips, bases)
        : { base: null, unread: bases.unread };
    if (landing.base !== null) return landedOn(landing.base);
    const unlanded = await unlandedCommits(repoPath, [...commits], bases, mergedHeads);
    return unprovenVerdict(input, tips, evidence, {
      lookedIn: baseNames,
      unread: landing.unread,
      unlanded,
    });
  });
}

function landedOn(base: string): MergeVerdict {
  return { kind: 'merged', proof: `its work is on ${base}` };
}

/** The bases to compare with. A project base that is not there is left out and named. */
async function readBases(
  { env, repoPath, remote }: MergeJudgmentInput,
  live: RemoteTips
): Promise<LandingBases> {
  let projectBase: ProjectBase | undefined;
  try {
    projectBase = await readProjectBase(env.codebase_id, repoPath, remote);
  } catch (error) {
    if (!(error instanceof GitFailure && error.kind === 'default_branch_missing')) throw error;
  }
  const bases = await landingBases(env, repoPath, { remote, projectBase, live });
  if (!projectBase)
    bases.unread.push(
      `${remote} names no default branch to compare with; set worktree.baseBranch in .archon/config.yaml`
    );
  return bases;
}

/**
 * Runs a Git step of the judgment, and says what could not be done when it fails. What Git said
 * may hold a remote's address, so it is only logged and told, redacted.
 */
async function gitCheck<T>(
  { codebase_id: codebaseId, branch_name: branchName }: JudgedEnvironment,
  what: string,
  step: () => Promise<T>
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const reason = redactCredentialText(error instanceof Error ? error.message : String(error));
    getLog().warn({ codebaseId, branchName, what, reason }, 'cleanup.landing_check_failed');
    tellOperator(`Git could not ${what} for branch '${branchName}': ${reason}`);
    throw new Error(`could not ${what}`);
  }
}

/**
 * Whether one pull request covers every local tip by itself. Two that cover one tip each do not
 * add up: neither merge proves the other tip's commits landed.
 */
async function candidateCovers(
  { env, repoPath, remote }: MergeJudgmentInput,
  tips: LocalTips,
  { headSha }: EndedPullRequest
): Promise<boolean> {
  try {
    return (
      (!tips.hasWorktree ||
        (await isRevCoveredBy(toWorktreePath(env.working_path), 'HEAD', headSha, remote))) &&
      (!tips.refExists ||
        (await isRevCoveredBy(repoPath, `refs/heads/${env.branch_name}`, headSha, remote)))
    );
  } catch (error) {
    throw coverageError(error);
  }
}

/**
 * The commits of the local tips on no base and not in the merged pull request that leaves the
 * fewest. The coverage check has fetched every merged head by now. None when there is neither: the
 * list would be the whole history.
 */
async function unlandedCommits(
  repoPath: RepoPath,
  tips: readonly string[],
  bases: LandingBases,
  mergedHeads: readonly string[]
): Promise<string[]> {
  const baseCommits = bases.found.map(({ commit }) => commit);
  if (tips.length === 0 || baseCommits.length + mergedHeads.length === 0) return [];
  const without = async (landed: readonly string[]): Promise<string[]> => {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        repoPath,
        'log',
        '--no-show-signature',
        '--format=%h %s',
        ...tips,
        '--not',
        ...landed,
        '--',
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    return stdout.split('\n').filter(Boolean);
  };
  const heads = mergedHeads.length > 0 ? mergedHeads.map(head => [head]) : [[]];
  const lists = await Promise.all(heads.map(head => without([...baseCommits, ...head])));
  return lists.reduce((fewest, list) => (list.length < fewest.length ? list : fewest));
}

/** The verdict when neither Git nor one PR covers every local tip. */
function unprovenVerdict(
  { env, remote }: MergeJudgmentInput,
  tips: LocalTips,
  { candidates, commits }: Extract<BranchPrEvidence, { state: 'NO_OPEN' }>,
  compared: UnlandedWork
): MergeVerdict {
  const work = { ...compared };
  if (commits?.kind === 'answered') work.lookedIn = [...work.lookedIn, 'a merged pull request'];
  else {
    const reason =
      commits?.reason ??
      `pull requests were not checked, because no forge plugin serves the host of ${remote}`;
    work.unread = [...work.unread, reason];
    getLog().info(
      { codebaseId: env.codebase_id, branchName: env.branch_name, reason },
      'cleanup.commit_prs_unread'
    );
  }
  const because = (reason: string): string => [reason, ...work.unread].join('; ');
  if (commits?.kind === 'answered' && commits.unknown)
    return {
      kind: 'kept',
      cause: 'unknown_commit',
      reason: because(
        'no pull request covers all local work — a local commit was not found in the configured repository'
      ),
      ...work,
    };
  if (candidates.length > 0 || tips.refExists) return { kind: 'unmerged', ...work };
  return {
    kind: 'unjudgeable',
    reason: because('branch ref is gone and no PR was found — merge state unverifiable'),
  };
}

async function resolveTips(
  { env, repoPath }: MergeJudgmentInput,
  tips: LocalTips
): Promise<Set<string>> {
  const revisions: { path: RepoPath | WorktreePath; rev: string }[] = [];
  if (tips.hasWorktree) revisions.push({ path: toWorktreePath(env.working_path), rev: 'HEAD' });
  if (tips.refExists) revisions.push({ path: repoPath, rev: `refs/heads/${env.branch_name}` });
  const shas = await Promise.all(
    revisions.map(async ({ path, rev }) => {
      const commit = await commitOf(path, rev);
      if (commit === undefined)
        throw new Error(`${rev} of branch '${env.branch_name}' names no commit in ${path}`);
      return commit;
    })
  );
  return new Set(shas);
}

function coverageError(error: unknown): Error {
  let diagnostic = 'PR coverage check failed';
  if (error instanceof GitFailure) {
    if (error.kind === 'coverage_fetch') diagnostic += ' during fetch';
    else if (error.kind === 'coverage_ancestry') diagnostic += ' during ancestry inspection';
    if (typeof error.code === 'number' && Number.isSafeInteger(error.code))
      diagnostic += ` (exit code ${error.code})`;
  }
  return new Error(diagnostic);
}
