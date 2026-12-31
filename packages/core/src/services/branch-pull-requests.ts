import type { ReadBranchPullRequests } from '@archon/workflows/pull-request-read';

let source: (() => ReadBranchPullRequests) | undefined;

/**
 * Says how this install asks a forge for the pull requests of a branch and its commits: through
 * the forge plugins, which core does not import. Hosts call this before they can clean up
 * worktrees. `open` starts a set of reads that share one plugin search.
 */
export function setBranchPullRequestSource(open: () => ReadBranchPullRequests): void {
  source = open;
}

/**
 * The reads for one cleanup pass. A host that set no source has not asked anyone, so every read
 * fails and cleanup keeps the worktree. This is unlike `installRemoteAliases`, where no source
 * means no aliases: here "none" would let cleanup remove a checkout under review.
 */
export function branchPullRequestReads(): ReadBranchPullRequests {
  if (source) return source();
  return async () => ({
    failure: { kind: 'no_forge_reader', message: 'this host cannot ask forge plugins' },
  });
}

/** Test reset: returns to no source. */
export function clearBranchPullRequestSource(): void {
  source = undefined;
}
