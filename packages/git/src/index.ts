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
  GitCheckoutIdentity,
  WorktreeLock,
} from './worktree';

// Branch operations
export {
  getDefaultBranch,
  getUniqueCommitCount,
  getCurrentBranch,
  getCurrentBranchStrict,
  localBranchExists,
  countCommitsAhead,
  countCommitsNotReachedBy,
  hasUncommittedChanges,
  hasUncommittedChangesStrict,
  hasIndexHidingChanges,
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
export type { UncommittedWork } from './copy-record';

export { GITHUB_COM_HOST, parseGitHubHost, readGitHubHost, resolveGitHubHost } from './github-host';
export type { GitHubHost } from './github-host';

// Repository operations
export {
  findRepoRoot,
  getDefaultRemote,
  listChildRepos,
  syncWorkspace,
  fetchWithRetry,
  cloneRepository,
  validateCloneUrl,
  syncRepository,
} from './repo';
export { addSafeDirectory, removeSafeDirectory } from './safe-directory';
export type { CloneCredentials, CloneRepositoryOptions } from './repo';
export { trustRegisteredPath } from './registration-trust';

export {
  inspectRemoteBranches,
  validateBranchName,
  ConfiguredBaseBranchNotFoundError,
  InvalidBaseBranchError,
} from './remote-branches';
export type { RemoteBranchTarget, RemoteBranches } from './remote-branches';

export { githubTokenCredentials } from './credentials';
export {
  appendGitConfigParameters,
  archonCredentialHelperEnv,
  archonCredentialHelperPath,
  credentialHelperCommand,
  engineGitEnv,
  GH_TOKEN_HELPER,
  gitConfigParameter,
} from './credential-helper-env';
