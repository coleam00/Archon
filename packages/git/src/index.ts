export { CheckoutNotMovedError, GitFailure, RemoteUnreadableError } from './errors';
export type { GitFailureKind } from './errors';
// Types
export type {
  RepoPath,
  BranchName,
  WorktreePath,
  GitResult,
  GitError,
  WorkspaceSyncState,
  WorkspaceSyncResult,
  WorktreeInfo,
} from './types';
export { toRepoPath, toBranchName, toWorktreePath } from './types';

// Process and filesystem wrappers
export { execFileAsync, mkdirAsync, resolveBashPath } from './exec';

// Worktree operations
export {
  getWorktreeBase,
  worktreeExists,
  listWorktrees,
  isWorktreePath,
  removeWorktree,
  worktreeRemovalBlocker,
  type WorktreeRemoval,
  type WorktreeRemovalBlocker,
  unlockWorktree,
  unlockWorktreeCommand,
  removeWorktreeCommand,
  readWorktreeLock,
  refreshWorktreeIndex,
  getCanonicalRepoPath,
  getGitCheckoutIdentity,
  CanonicalRepoPathUnavailableError,
  isWorktreeRegistered,
  readWorktreeRegistration,
  isSameWorktreePath,
  toNativeWorktreePath,
} from './worktree';
export { verifyWorktreeOwnership } from './worktree-link';
export type {
  WorktreeLayout,
  WorktreeBaseOverride,
  WorktreeProject,
  GitCheckoutIdentity,
  WorktreeLock,
} from './worktree';

// Commit lookups
export { commitOf, isAncestor } from './commits';

// Branch operations
export {
  cachedDefaultBranch,
  getDefaultBranch,
  landingBranchRef,
  getUniqueCommitCount,
  getCurrentBranch,
  getCurrentBranchStrict,
  localBranchExists,
  countCommitsNotReachedBy,
  countCommitsOnNoRemoteBranch,
  hasUncommittedChanges,
  readRemovalWork,
  removalWorkReason,
  readIndexHiding,
  isBranchMerged,
  isPatchEquivalent,
  isRevCoveredBy,
  getLastCommitDate,
} from './branch';
export {
  readUncommittedWork,
  recordUntrackedCopies,
} from './copy-record';
export type { IndexHiding, RemovalWork } from './branch';
export type { UncommittedWork } from './copy-record';

export { GITHUB_COM_HOST, parseGitHubHost, readGitHubHost, resolveGitHubHost } from './github-host';
export type { GitHubHost } from './github-host';

export { fetchWithRetry } from './fetch';
export { lastFetchedAt } from './fetch-time';

// Repository operations
export {
  findRepoRoot,
  chooseRemote,
  getDefaultRemote,
  listChildRepos,
  fetchBaseBranch,
  syncWorkspace,
  readLocalWork,
  fetchBranch,
  mergeBase,
  cloneRepository,
  validateCloneUrl,
  syncRepository,
} from './repo';
export { addSafeDirectory, removeSafeDirectory } from './safe-directory';
export type { CloneCredentials, CloneRepositoryOptions, LocalWork, RemoteChoice } from './repo';
export { trustRegisteredPath } from './registration-trust';

export {
  inspectRemoteBranch,
  inspectRemoteDefaultBranch,
  validateBranchName,
  ConfiguredBaseBranchNotFoundError,
  InvalidBaseBranchError,
} from './remote-branches';
export type {
  RemoteBranchPresence,
  RemoteBranchTarget,
  RemoteDefaultBranch,
  RemoteReadOptions,
  RemoteUnavailable,
} from './remote-branches';

export { githubTokenCredentials } from './credentials';
