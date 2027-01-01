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
  isBranchMerged,
  isPatchEquivalent,
  localBranchExists,
  toBranchName,
  worktreeExists,
} from '@archon/git';
import type { BranchName, RepoPath, WorktreePath } from '@archon/git';
import { loadRepoConfig } from '../../config/config-loader';
import { getLog } from './log';

/** Git context for a repo's cleanup operations, resolved from repo config. */
export interface RepoGitContext {
  /** Remote-qualified base ref (e.g. "origin/main"), kept current via `git fetch`. */
  remoteMainRef: BranchName;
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

// Resolve the base branch and remote for a repo, preferring worktree.baseBranch /
// worktree.remote from .archon/config.yaml before falling back to runtime git
// detection. A reachable remote with a known symbolic HEAD is required unless
// worktree.baseBranch is configured. A repository with no merge remote throws
// NoMergeRemoteError.
// A missing config falls back to git detection; a config that fails to load
// throws, and cleanup surfaces that rather than working around it.
export async function resolveRepoGitContext(
  repoPath: RepoPath,
  cwd: string
): Promise<RepoGitContext> {
  const repoConfig = await loadRepoConfig(cwd);
  const remote = await resolveMergeRemote(repoPath, repoConfig);
  if (!remote) throw new NoMergeRemoteError();
  return { remoteMainRef: await remoteBaseRef(repoPath, repoConfig, remote), remote };
}

/** The remote-qualified base ref on an already selected remote. */
async function remoteBaseRef(
  repoPath: RepoPath,
  repoConfig: Awaited<ReturnType<typeof loadRepoConfig>>,
  remote: string
): Promise<BranchName> {
  const branch = repoConfig.worktree?.baseBranch ?? (await getDefaultBranch(repoPath, remote));
  return toBranchName(`${remote}/${branch}`);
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

/**
 * What the evidence says about a branch. For `merged` and `pr-closed`, Git integration or one
 * eligible PR head covers every existing local tip. `unmerged` is ordinary unmerged work: every
 * tip was found and no open PR was seen. `kept` and `unjudgeable` carry the reason the operator
 * reads; `unjudgeable` alone means that the branch ref is gone and no PR was found. `unread` says
 * that the forge plugin could not be asked about the commits, so a merge only it knows is not seen.
 */
export type MergeVerdict =
  | { kind: 'merged' }
  | { kind: 'pr-closed' }
  | { kind: 'unmerged'; unread?: string }
  | { kind: 'unjudgeable'; reason: string }
  | { kind: 'kept'; reason: string };

export interface MergeJudgmentInput extends BranchPrEvidenceInput {
  includeClosed?: boolean;
}

/** Which local tips of the branch still exist; removal deletes every one of them. */
export interface LocalTips {
  refExists: boolean;
  hasWorktree: boolean;
}

export async function readLocalTips(
  repoPath: RepoPath,
  branchName: BranchName,
  worktreePath: WorktreePath
): Promise<LocalTips> {
  return {
    refExists: await localBranchExists(repoPath, branchName),
    hasWorktree: await worktreeExists(worktreePath),
  };
}

/** What the forge says about the branch and its local tips. Only NO_OPEN permits removal. */
export type BranchPrEvidence =
  | { state: 'UNAVAILABLE'; reason: string }
  | { state: 'OPEN' }
  | {
      state: 'NO_OPEN';
      /** Merged and closed PRs; each proves something only when its head covers every local tip. */
      candidates: readonly EndedPullRequest[];
      /** Null when nobody serves the remote's host, so nobody was asked. */
      commits: Extract<BranchPullRequests, { state: 'none_open' }>['commits'] | null;
    };

interface BranchPrEvidenceInput {
  repoPath: RepoPath;
  branchName: BranchName;
  remote: string;
  worktreePath: WorktreePath;
  /** The project whose credential the forge read takes. */
  codebaseId: string;
  readBranchPullRequests: ReadBranchPullRequests;
}

/**
 * Asks the forge on `remote` about the branch and every local tip, through the forge plugin that
 * serves it. An open PR on any of them keeps the environment, whatever proves the work merged,
 * because its review may still need the checkout. A lookup that cannot run keeps it too: it
 * cannot rule an open PR out. Cleanup's verdict and `archon isolation complete` both apply this
 * rule. A tip that cannot be resolved throws. The scheduler drops its report, so the log line is
 * what a server's operator reads.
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
export async function readBranchPrEvidence(
  input: BranchPrEvidenceInput,
  tips: LocalTips
): Promise<BranchPrEvidence> {
  const { repoPath, branchName, remote, codebaseId } = input;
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
    commits: [...(await resolveTips(input, tips))],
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
 * PR evidence (readBranchPrEvidence) is weighed first: an open PR or a lookup that cannot
 * run keeps the worktree whatever else proves it merged. Only then do Git integration and a
 * covering merged (or included closed) PR settle it.
 */
export async function judgeBranchForRemoval(input: MergeJudgmentInput): Promise<MergeVerdict> {
  const tips = await readLocalTips(input.repoPath, input.branchName, input.worktreePath);
  let gitMerged: boolean;
  try {
    gitMerged = await gitProvesMerged(input, tips);
  } catch {
    throw new Error('Git integration check failed');
  }
  const { repoPath, branchName, remote, worktreePath } = input;
  // One pull request must cover both tips by itself. Two that cover one tip each do not add up:
  // neither merge proves the other tip's commits landed.
  async function candidateVerdict(
    candidate: EndedPullRequest
  ): Promise<'merged' | 'pr-closed' | null> {
    if (candidate.state === 'closed' && !input.includeClosed) return null;
    try {
      if (
        tips.hasWorktree &&
        !(await isRevCoveredBy(worktreePath, 'HEAD', candidate.headSha, remote))
      )
        return null;
      if (
        tips.refExists &&
        !(await isRevCoveredBy(repoPath, `refs/heads/${branchName}`, candidate.headSha, remote))
      )
        return null;
      return candidate.state === 'closed' ? 'pr-closed' : 'merged';
    } catch (error) {
      throw coverageError(error);
    }
  }
  const evidence = await readBranchPrEvidence(input, tips);
  if (evidence.state === 'UNAVAILABLE')
    return {
      kind: 'kept',
      reason: `PR state lookup failed (${evidence.reason}) — merge state unverifiable`,
    };
  if (evidence.state === 'OPEN') return { kind: 'kept', reason: 'PR is open (active review)' };
  if (gitMerged) return { kind: 'merged' };
  for (const candidate of evidence.candidates) {
    const kind = await candidateVerdict(candidate);
    if (kind) return { kind };
  }
  return unprovenVerdict(input, tips, evidence);
}

/** The verdict when neither Git nor one PR covers every local tip. */
function unprovenVerdict(
  { codebaseId, branchName }: MergeJudgmentInput,
  tips: LocalTips,
  { candidates, commits }: Extract<BranchPrEvidence, { state: 'NO_OPEN' }>
): MergeVerdict {
  if (commits?.kind === 'answered' && commits.unknown)
    return {
      kind: 'kept',
      reason:
        'no pull request covers all local work — a local commit was not found in the configured repository',
    };
  const unread = commits?.kind === 'unsupported' ? commits.reason : undefined;
  if (unread !== undefined)
    getLog().info({ codebaseId, branchName, reason: unread }, 'cleanup.commit_prs_unread');
  if (candidates.length > 0 || tips.refExists)
    return { kind: 'unmerged', ...(unread === undefined ? {} : { unread }) };
  return {
    kind: 'unjudgeable',
    reason: `branch ref is gone and no PR was found — merge state unverifiable${unread === undefined ? '' : `; ${unread}`}`,
  };
}

async function gitProvesMerged(input: MergeJudgmentInput, tips: LocalTips): Promise<boolean> {
  if (!tips.refExists) return false;
  const { repoPath, branchName, worktreePath, remote } = input;
  const remoteMainRef = await remoteBaseRef(repoPath, await loadRepoConfig(repoPath), remote);
  const branchMerged =
    (await isBranchMerged(repoPath, branchName, remoteMainRef)) ||
    (await isPatchEquivalent(repoPath, branchName, remoteMainRef));
  if (!branchMerged) return false;
  return (
    !tips.hasWorktree ||
    (await isPatchEquivalent(worktreePath, 'HEAD', remoteMainRef, { throwOnExpectedError: true }))
  );
}

async function resolveTips(
  input: Pick<BranchPrEvidenceInput, 'repoPath' | 'branchName' | 'worktreePath'>,
  tips: LocalTips
): Promise<Set<string>> {
  const revisions: { path: RepoPath | WorktreePath; rev: string }[] = [];
  if (tips.hasWorktree) revisions.push({ path: input.worktreePath, rev: 'HEAD' });
  if (tips.refExists)
    revisions.push({ path: input.repoPath, rev: `refs/heads/${input.branchName}` });
  const shas = await Promise.all(
    revisions.map(async ({ path, rev }) => {
      const commit = await commitOf(path, rev);
      if (commit === undefined)
        throw new Error(`${rev} of branch '${input.branchName}' names no commit in ${path}`);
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
