import { getPrState, getPrsForCommit, githubRemote } from '@archon/isolation';
import type { PrLookup } from '@archon/isolation';
import type { ReadOpenPullRequest } from '@archon/workflows/pull-request-read';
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
 * reads; `unjudgeable` alone means that the branch ref is gone and no PR was found.
 */
export type MergeVerdict =
  | { kind: 'merged' }
  | { kind: 'pr-closed' }
  | { kind: 'unmerged' }
  | { kind: 'unjudgeable'; reason: string }
  | { kind: 'kept'; reason: string };

export interface MergeJudgmentInput extends BranchPrEvidenceInput {
  prStateCache: Map<string, PrLookup>;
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

type AnsweredPrLookup = Exclude<PrLookup, { state: 'UNAVAILABLE' }>;

/** What the forge says about the branch and its local tips. Only NO_OPEN permits removal. */
export type BranchPrEvidence =
  /** `reason` says why a forge plugin could not answer; null when the GitHub lookup could not. */
  | { state: 'UNAVAILABLE'; reason: string | null }
  | { state: 'OPEN' }
  | {
      state: 'NO_OPEN';
      branchPr: AnsweredPrLookup;
      candidates: AnsweredPrLookup[];
      hasUnknownCommit: boolean;
    };

interface BranchPrEvidenceInput {
  repoPath: RepoPath;
  branchName: BranchName;
  remote: string;
  worktreePath: WorktreePath;
  prStateCache?: Map<string, PrLookup>;
  /** The project whose credential a forge plugin's read takes. */
  codebaseId: string;
  readOpenPullRequest: ReadOpenPullRequest;
}

/** What keeps the branch by a forge plugin's answer; null leaves it to GitHub and Git. */
type PluginPrEvidence = Exclude<BranchPrEvidence, { state: 'NO_OPEN' }> | null;

/**
 * Asks the forge plugin that serves `remote` for the branch's open pull request, unless the
 * remote is on a GitHub host, which `getPrState` and `getPrsForCommit` answer for. The scheduler
 * drops its report, so the log line is what a server's operator reads.
 */
async function readPluginPrEvidence(input: BranchPrEvidenceInput): Promise<PluginPrEvidence> {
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
    return { state: 'UNAVAILABLE', reason: null };
  }
  if (githubRemote(remoteUrl).kind !== 'none') return null;
  const answer = await input.readOpenPullRequest(remoteUrl, branchName, codebaseId);
  if ('failure' in answer) {
    const { kind, message } = answer.failure;
    getLog().warn(
      { codebaseId, branchName, kind, reason: message },
      'cleanup.kept_pr_lookup_failed'
    );
    return { state: 'UNAVAILABLE', reason: message };
  }
  if (answer.state !== 'open') return null;
  getLog().info({ codebaseId, branchName, url: answer.url }, 'cleanup.kept_open_pr');
  return { state: 'OPEN' };
}

/**
 * Asks the forge on `remote` about the branch and, on GitHub, every local tip. An open PR on
 * any of them keeps the environment, whatever proves the work merged, because its review may
 * still need the checkout. A lookup that cannot run keeps it too: it cannot rule an open PR out.
 * Cleanup's verdict and `archon isolation complete` both apply this rule. A tip that cannot be
 * resolved throws.
 *
 * On another forge the plugin is asked only for an open PR of the branch, so only Git can prove
 * a merge there. With no plugin for the remote's host nobody is asked, and Git alone decides.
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
  const pluginEvidence = await readPluginPrEvidence(input);
  if (pluginEvidence) return pluginEvidence;
  const { repoPath, branchName, prStateCache, remote } = input;
  const branchPr = await getPrState(branchName, repoPath, prStateCache, remote);
  if (branchPr.state === 'UNAVAILABLE') return { state: 'UNAVAILABLE', reason: null };
  const candidates: AnsweredPrLookup[] = [branchPr];
  let hasUnknownCommit = false;
  for (const sha of await resolveTips(input, tips)) {
    const found = await getPrsForCommit(sha, repoPath, remote);
    switch (found.state) {
      case 'UNAVAILABLE':
        return { state: 'UNAVAILABLE', reason: null };
      case 'UNKNOWN_COMMIT':
        hasUnknownCommit = true;
        break;
      case 'NONE':
        break;
      case 'FOUND':
        candidates.push(...found.prs);
        break;
    }
  }
  if (candidates.some(candidate => candidate.state === 'OPEN')) return { state: 'OPEN' };
  return { state: 'NO_OPEN', branchPr, candidates, hasUnknownCommit };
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
  async function candidateVerdict(candidate: PrLookup): Promise<'merged' | 'pr-closed' | null> {
    if (candidate.state !== 'MERGED' && !(candidate.state === 'CLOSED' && input.includeClosed))
      return null;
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
      return candidate.state === 'CLOSED' ? 'pr-closed' : 'merged';
    } catch (error) {
      throw coverageError(error);
    }
  }
  const evidence = await readBranchPrEvidence(input, tips);
  if (evidence.state === 'UNAVAILABLE') {
    const why = evidence.reason === null ? '' : ` (${evidence.reason})`;
    return { kind: 'kept', reason: `PR state lookup failed${why} — merge state unverifiable` };
  }
  if (evidence.state === 'OPEN') return { kind: 'kept', reason: 'PR is open (active review)' };
  if (gitMerged) return { kind: 'merged' };
  for (const candidate of evidence.candidates) {
    const kind = await candidateVerdict(candidate);
    if (kind) return { kind };
  }
  if (evidence.hasUnknownCommit)
    return {
      kind: 'kept',
      reason:
        'no pull request covers all local work — a local commit was not found in the configured repository',
    };
  const hasClosedPr = evidence.candidates.some(candidate => candidate.state === 'CLOSED');
  return hasClosedPr || evidence.branchPr.state !== 'NONE' || tips.refExists
    ? { kind: 'unmerged' }
    : {
        kind: 'unjudgeable',
        reason: 'branch ref is gone and no PR was found — merge state unverifiable',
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
