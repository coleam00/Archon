import { getPrState, getPrsForCommit } from '@archon/isolation';
import type { PrLookup } from '@archon/isolation';
import {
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

/** Git integration or one eligible PR head must cover every existing local tip. */
export type MergeVerdict =
  | 'merged'
  | 'pr-closed'
  | 'open-pr'
  | 'unmerged'
  | 'unjudgeable'
  | 'pr-unavailable'
  | 'unknown-commit';

export interface MergeJudgmentInput {
  repoPath: RepoPath;
  branchName: BranchName;
  prStateCache: Map<string, PrLookup>;
  remote: string;
  includeClosed?: boolean;
  worktreePath: WorktreePath;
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
  | { state: 'UNAVAILABLE' }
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
}

/**
 * Asks the forge on `remote` about the branch and every local tip. An open PR on any of
 * them keeps the environment, whatever proves the work merged, because its review may still
 * need the checkout. A lookup that cannot run keeps it too: it cannot rule an open PR out.
 * Cleanup's verdict and `archon isolation complete` both apply this rule. A tip that cannot be
 * resolved throws.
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
  const { repoPath, branchName, prStateCache, remote } = input;
  const branchPr = await getPrState(branchName, repoPath, prStateCache, remote);
  if (branchPr.state === 'UNAVAILABLE') return { state: 'UNAVAILABLE' };
  const candidates: AnsweredPrLookup[] = [branchPr];
  let hasUnknownCommit = false;
  for (const sha of await resolveTips(input, tips)) {
    const found = await getPrsForCommit(sha, repoPath, remote);
    switch (found.state) {
      case 'UNAVAILABLE':
        return { state: 'UNAVAILABLE' };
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
  if (evidence.state === 'UNAVAILABLE') return 'pr-unavailable';
  if (evidence.state === 'OPEN') return 'open-pr';
  if (gitMerged) return 'merged';
  for (const candidate of evidence.candidates) {
    const verdict = await candidateVerdict(candidate);
    if (verdict) return verdict;
  }
  if (evidence.hasUnknownCommit) return 'unknown-commit';
  const hasClosedPr = evidence.candidates.some(candidate => candidate.state === 'CLOSED');
  return hasClosedPr || evidence.branchPr.state !== 'NONE' || tips.refExists
    ? 'unmerged'
    : 'unjudgeable';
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
  const revisions: { path: string; rev: string }[] = [];
  if (tips.hasWorktree) revisions.push({ path: input.worktreePath, rev: 'HEAD' });
  if (tips.refExists)
    revisions.push({ path: input.repoPath, rev: `refs/heads/${input.branchName}` });
  const shas = await Promise.all(
    revisions.map(async ({ path, rev }) => {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', path, 'rev-parse', '--verify', `${rev}^{commit}`],
        { timeout: 10000 }
      );
      return stdout.trim();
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

/** The operator-facing reason a kept environment is worth reporting, or null when it is ordinary unmerged work. */
export function skipReasonFor(
  verdict: Exclude<MergeVerdict, 'merged' | 'pr-closed'>
): string | null {
  switch (verdict) {
    case 'open-pr':
      return 'PR is open (active review)';
    case 'unjudgeable':
      return 'branch ref is gone and no PR was found — merge state unverifiable';
    case 'unknown-commit':
      return 'no pull request covers all local work — a local commit was not found in the configured repository';
    case 'pr-unavailable':
      return 'PR state lookup failed — merge state unverifiable';
    case 'unmerged':
      return null;
  }
}
