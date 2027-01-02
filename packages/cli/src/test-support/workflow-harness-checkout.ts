/** Fakes for the checkout a run works in: `@archon/isolation` and `@archon/git`. */
import { mock } from 'bun:test';
import {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
} from '@archon/isolation/types';

export const mockRefuseUnappliedStartPoint = mock(
  async (_worktreePath: string, _branch: string, _fromBranch: string) => undefined
);

// Mock @archon/isolation (getIsolationProvider moved here from @archon/core)
const {
  worktreeRegistrationMetadata,
  generatedTaskBranch,
  IsolationFailure,
  MissingLocalBaseError,
  validateWorktreeConfig,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  baseBranchFix: mock(() => ''),
  IsolationFailure,
  MissingLocalBaseError,
  refuseMissingStartPoint: mock(async () => undefined),
  dockerPreflight: mock(async () => undefined),
  readWorktreeBaseBranch: () => undefined,
  generatedTaskBranch,
  validateWorktreeConfig,
  resolveWorktreeBase: mock(async () => {
    throw new Error('resolveWorktreeBase is not mocked here');
  }),
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
  releaseRunVerificationImages: mock(async () => undefined),
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
  worktreeRegistrationMetadata,
  configureIsolation: mock(() => undefined),
  // Marked rather than reimplemented: what the real classifier produces is the
  // isolation package's own test.
  classifyIsolationError: (error: Error) => `classified: ${error.message}`,
  getIsolationProvider: mock(() => ({
    create: mock(() =>
      Promise.resolve({
        provider: 'worktree',
        id: '/test/path',
        workingPath: '/test/path',
        branchName: 'test-branch',
        status: 'active',
        createdAt: new Date(),
        metadata: {
          provenance: 'created',
          adopted: false,
          creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
          branchCreated: true,
        },
      })
    ),
    healthCheck: mock(() => Promise.resolve(true)),
  })),
  resolveFolderBackend: mock(() => {
    throw new Error('resolveFolderBackend is not mocked here');
  }),
  refuseUnappliedStartPoint: mockRefuseUnappliedStartPoint,
}));

class MockCanonicalRepoPathUnavailableError extends Error {
  constructor(
    readonly checkoutPath: string,
    readonly commonGitDir: string
  ) {
    super(`Cannot determine the primary checkout for ${checkoutPath}`);
    this.name = 'CanonicalRepoPathUnavailableError';
  }
}

export const mockGetCurrentBranchStrict = mock(
  async (): Promise<string | null> => 'feature/adopted'
);
mock.module('@archon/git', () => ({
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  removeSafeDirectory: mock(async () => undefined),
  getCurrentBranchStrict: mockGetCurrentBranchStrict,
  verifyWorktreeOwnership: mock(async () => undefined),
  findRepoRoot: mock(() => Promise.resolve(null)),
  trustRegisteredPath: mock(async () => undefined),
  getCanonicalRepoPath: mock((path: string) => Promise.resolve(path)),
  getGitCheckoutIdentity: mock((path: string) =>
    Promise.resolve({
      gitDir: `${path}/.git`,
      commonGitDir: `${path}/.git`,
      linkedWorktree: false,
    })
  ),
  CanonicalRepoPathUnavailableError: MockCanonicalRepoPathUnavailableError,
  toRepoPath: mock((path: string) => path),
  toWorktreePath: mock((path: string) => path),
  toBranchName: mock((branch: string) => branch),
  getDefaultBranch: mock(() => Promise.resolve('dev')),
  getDefaultRemote: mock(() => Promise.resolve('origin')),
  isAncestor: mock(() => Promise.resolve(true)),
}));
