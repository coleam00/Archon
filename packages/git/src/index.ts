export { GitFailure } from './errors';
export type { GitFailureKind } from './errors';
// Types
export type {
  RepoPath,
  BranchName,
  WorktreePath,
  GitResult,
  GitError,
  WorkspaceSyncMode,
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
  findWorktreeByBranch,
  isWorktreePath,
  removeWorktree,
  worktreeRemovalBlocker,
  type WorktreeRemovalBlocker,
  unlockWorktree,
  readWorktreeLock,
  refreshWorktreeIndex,
  getCanonicalRepoPath,
  getGitCheckoutIdentity,
  CanonicalRepoPathUnavailableError,
  verifyWorktreeOwnership,
  isWorktreeRegistered,
  readWorktreeRegistration,
  isSameWorktreePath,
  toNativeWorktreePath,
} from './worktree';
export type {
  WorktreeLayout,
  WorktreeBaseOverride,
  WorktreeProject,
  GitCheckoutIdentity,
  WorktreeLock,
} from './worktree';

// Branch operations
export {
  getDefaultBranch,
  landingBranchRef,
  getUniqueCommitCount,
  getCurrentBranch,
  getCurrentBranchStrict,
  localBranchExists,
  countCommitsAhead,
  countCommitsNotReachedBy,
  hasUncommittedChanges,
  readRemovalWork,
  removalWorkReason,
  readIndexHiding,
  isBranchMerged,
  isPatchEquivalent,
  isAncestorOf,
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

export {
  PREVIOUS_REMOTE,
  holdPreviousRemote,
  listRemoteUrls,
  previousRemote,
  releasePreviousRemote,
  replaceRemoteUrl,
} from './remote-urls';

// Repository operations
export {
  findRepoRoot,
  chooseRemote,
  getDefaultRemote,
  listChildRepos,
  syncWorkspace,
  fetchBranch,
  cloneRepository,
  validateCloneUrl,
  syncRepository,
} from './repo';
export { addSafeDirectory, removeSafeDirectory } from './safe-directory';
export type { CloneCredentials, CloneRepositoryOptions, RemoteChoice } from './repo';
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
