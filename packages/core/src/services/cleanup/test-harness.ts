/**
 * Shared fixture for the cleanup unit suites: fixtures, the module mocks the cleanup
 * jobs read through, and resetCleanupMocks, which each suite runs before every test.
 * Import it after the module under test. A module mock replaces the exports of a module
 * that is already loaded, but a `const` export of one loaded later keeps its real value.
 */
import { setPlatformPolicies } from '../../platforms/registry';
import { setBranchPullRequestSource } from '../branch-pull-requests';
import { mock } from 'bun:test';
import {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
} from '@archon/isolation/types';
import { createMockLogger } from '../../test/mocks/logger';
import { GitFailure, landingBranchRef, removalWorkReason, toBranchName } from '@archon/git';
import type {
  CheckoutRemoval,
  CheckoutRemovalLease,
  ContainerBackend,
  FailedRunRelease,
  IIsolationProvider,
  IsolationEnvironmentRow,
  WaitingHandoff,
} from '@archon/isolation';
import type {
  BranchPullRequests,
  EndedPullRequest,
  ReadBranchPullRequests,
} from '@archon/workflows/pull-request-read';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { CheckoutHolders } from '../../db/isolation-env-users';
import type { Codebase, Conversation } from '../../types';
import type * as Git from '@archon/git';
import type * as ContentLanding from '@archon/git/content-landing';
import type * as Isolation from '@archon/isolation';
import type * as IsolationEnvironmentDb from '../../db/isolation-environments';
import type * as ConversationDb from '../../db/conversations';
import type * as SessionDb from '../../db/sessions';
import type * as CodebaseDb from '../../db/codebases';
import type * as ConfigLoader from '../../config/config-loader';
import type * as RunRetention from './run-retention';
import type * as WorkflowDb from '../../db/workflows';
import type * as CheckoutPresence from './checkout-presence';
import type { CleanupOperationResult } from './reports';

export const ageBasedPolicies = ['test', 'github', 'slack', 'cli', 'web', 'new-forge'].map(id => ({
  id,
  workspaceRetention: 'age-based' as const,
}));
export const RETAINING_PLATFORM = 'matrix-chat';
export const UNKNOWN_PLATFORM = 'removed-chat';
export const UNKNOWN_PLATFORM_REASON = `platform '${UNKNOWN_PLATFORM}' is not registered; workspace kept (plugin may have been removed)`;

export const DAY_MS = 24 * 60 * 60 * 1000;
export const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);

/** A forge that was asked about the branch and every tip, and has no open pull request. */
export function endedPrs(...ended: EndedPullRequest[]): BranchPullRequests {
  return { state: 'none_open', ended, commits: { kind: 'answered', unknown: false } };
}
export const NO_PR = endedPrs();
export function prAt(state: 'merged' | 'open' | 'closed'): BranchPullRequests {
  return state === 'open'
    ? { state, url: 'https://forge.test/acme/app/pull/7' }
    : endedPrs({ state, headSha: 'pr-head-sha' });
}
export const UNANSWERED: BranchPullRequests = {
  failure: { kind: 'timeout', message: 'forge plugin timed out' },
};
export const UNANSWERED_REASON =
  'PR state lookup failed (forge plugin timed out) — merge state unverifiable';

export function makeEnvironment(
  overrides: Partial<IsolationEnvironmentRow> = {}
): IsolationEnvironmentRow {
  return {
    id: 'env-1',
    codebase_id: 'codebase-123',
    workflow_type: 'task',
    workflow_id: 'task-1',
    provider: 'worktree',
    working_path: '/workspace/worktrees/task-1',
    branch_name: 'task-1',
    status: 'active',
    created_at: new Date(),
    created_by_platform: 'test',
    created_by_user_id: null,
    metadata: {},
    ...overrides,
  };
}

/** An environment named after its branch, checked out under the repo's worktrees. */
export function worktreeEnv(
  branch: string,
  overrides: Partial<IsolationEnvironmentRow> = {}
): IsolationEnvironmentRow {
  return makeEnvironment({
    id: `env-${branch}`,
    branch_name: branch,
    working_path: `/workspace/repo/worktrees/${branch}`,
    ...overrides,
  });
}

export function makeCodebase(overrides: Partial<Codebase> = {}): Codebase {
  return {
    id: 'codebase-123',
    name: 'test-repo',
    repository_url: 'https://github.com/test/repo.git',
    default_cwd: '/workspace/repo',
    storage_key: null,
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

export function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    platform_type: 'web',
    platform_conversation_id: 'web-conv-1',
    codebase_id: null,
    cwd: null,
    isolation_env_id: null,
    ai_assistant_type: 'claude',
    title: null,
    hidden: false,
    deleted_at: null,
    last_activity_at: null,
    user_id: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

export type EnvironmentWithCodebase = Awaited<
  ReturnType<typeof IsolationEnvironmentDb.listAllActiveWithCodebase>
>[number];

export function makeEnvironmentWithCodebase(
  overrides: Partial<EnvironmentWithCodebase> = {}
): EnvironmentWithCodebase {
  return {
    ...makeEnvironment(),
    codebase_name: 'test-project',
    codebase_default_cwd: '/workspace/repo',
    codebase_repository_url: 'https://github.com/test/repo.git',
    ...overrides,
  };
}

/** The scheduled sweep's view of `worktreeEnv`. */
export function sweptWorktreeEnv(
  branch: string,
  overrides: Partial<EnvironmentWithCodebase> = {}
): EnvironmentWithCodebase {
  return { ...makeEnvironmentWithCodebase(worktreeEnv(branch)), ...overrides };
}

export function makeEnvironmentWithAge(
  overrides: Partial<IsolationEnvironmentRow & { days_since_activity: number }> = {}
): IsolationEnvironmentRow & { days_since_activity: number } {
  return { ...makeEnvironment(), days_since_activity: 0, ...overrides };
}

export function makeContainerEnvironment(
  overrides: Partial<
    IsolationEnvironmentRow & { codebase_name: string; days_since_created: number }
  > = {}
): IsolationEnvironmentRow & { codebase_name: string; days_since_created: number } {
  return {
    ...makeEnvironment({ provider: 'container' }),
    codebase_name: 'test-repo',
    days_since_created: 30,
    ...overrides,
  };
}

export const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

// Every mock's default is installed by the top-level beforeEach, so no test sees
// another's leftovers.
export const mockExecFileAsync = mock<typeof Git.execFileAsync>();
export const mockReadRemovalWork = mock<typeof Git.readRemovalWork>();
export const mockWorktreeExists = mock<typeof Git.worktreeExists>();
export const mockGetDefaultBranch = mock<typeof Git.getDefaultBranch>();
/** The remote choice; `getDefaultRemote` answers from it, as the real one does. */
export const mockChooseRemote = mock<typeof Git.chooseRemote>();
export const mockIsBranchMerged = mock<typeof Git.isBranchMerged>();
export const mockIsPatchEquivalent = mock<typeof Git.isPatchEquivalent>();
export const mockReadContentLanding = mock<typeof ContentLanding.readContentLanding>();
export const mockCommitOf = mock<typeof Git.commitOf>();
export const mockLocalBranchExists = mock<typeof Git.localBranchExists>();
export const mockGetLastCommitDate = mock<typeof Git.getLastCommitDate>();
export const mockIsRevCoveredBy = mock<typeof Git.isRevCoveredBy>();
export const mockCountCommitsNotReachedBy = mock<typeof Git.countCommitsNotReachedBy>();
export const mockInspectRemoteBranch = mock<typeof Git.inspectRemoteBranch>();
export const mockIsWorktreeRegistered = mock<typeof Git.isWorktreeRegistered>();
mock.module('@archon/git', () => ({
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mockCommitOf,
  landingBranchRef,
  isAncestor: mock(async () => false),
  fetchWithRetry: mock(async () => undefined),
  removeSafeDirectory: mock(async () => undefined),
  GitFailure,
  getGitCheckoutIdentity: async () => ({
    gitDir: '/workspace/repo',
    commonGitDir: '/workspace/repo',
    linkedWorktree: false,
  }),
  countCommitsNotReachedBy: mockCountCommitsNotReachedBy,
  execFileAsync: mockExecFileAsync,
  readRemovalWork: mockReadRemovalWork,
  // The copy-aware read answers as the strict mock does; real git proves the copy rule.
  readUncommittedWork: mockReadRemovalWork,
  removalWorkReason,
  worktreeExists: mockWorktreeExists,
  getDefaultBranch: mockGetDefaultBranch,
  chooseRemote: mockChooseRemote,
  getDefaultRemote: async (repo: Git.RepoPath) => {
    const choice = await mockChooseRemote(repo);
    return choice.kind === 'remote' ? choice.name : null;
  },
  inspectRemoteBranch: mockInspectRemoteBranch,
  isWorktreeRegistered: mockIsWorktreeRegistered,
  isBranchMerged: mockIsBranchMerged,
  isPatchEquivalent: mockIsPatchEquivalent,
  localBranchExists: mockLocalBranchExists,
  isRevCoveredBy: mockIsRevCoveredBy,
  getLastCommitDate: mockGetLastCommitDate,
  toRepoPath: (p: string) => p,
  toBranchName: (b: string) => b,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/git/content-landing', () => ({
  readContentLanding: mockReadContentLanding,
}));

export const mockDestroy = mock<IIsolationProvider['destroy']>();
/** What the host's forge plugins answer about a branch and its commits. */
export const mockReadBranchPullRequests = mock<ReadBranchPullRequests>();
export const mockContainerDestroy = mock<ContainerBackend['destroy']>();
export const mockContainerOptions =
  mock<(options: ConstructorParameters<typeof Isolation.ContainerBackend>[0]) => void>();
export const mockContainerReleaseVerificationImages = mock<
  ContainerBackend['releaseVerificationImages']
>(async () => undefined);
export class MockContainerBackend {
  constructor(options: ConstructorParameters<typeof Isolation.ContainerBackend>[0]) {
    mockContainerOptions(options);
  }
  destroy = mockContainerDestroy;
  releaseVerificationImages = mockContainerReleaseVerificationImages;
}
export const mockReleaseVerificationImages = mock<typeof Isolation.releaseRunVerificationImages>(
  async () => undefined
);
const {
  generatedTaskBranch,
  IsolationFailure,
  MissingLocalBaseError,
  validateWorktreeConfig,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} = await import('@archon/isolation');
const { handoffHolder, runHolder } = await import('@archon/isolation/types');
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
  refuseUnappliedStartPoint: mock(async () => undefined),
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
  releaseRunVerificationImages: mockReleaseVerificationImages,
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
  getIsolationProvider: () => ({
    destroy: mockDestroy,
  }),
  ContainerBackend: MockContainerBackend,
}));

export const mockListAllActiveWithCodebase =
  mock<typeof IsolationEnvironmentDb.listAllActiveWithCodebase>();
/** Observes the registration a removal claim retires. */
export const mockMarkDestroyed = mock((_observed: IsolationEnvironmentRow) => Promise.resolve());
/**
 * The holder read's run arm: the newest run that holds the environment, and with a
 * release, the newest left once it applies. The released owner is asked for only behind a
 * failed owner, as the database read would find it.
 */
export const mockLiveRunOwner =
  mock<
    (
      envId: string,
      release?: FailedRunRelease
    ) => Promise<{ id: string; status: WorkflowRunStatus } | null>
  >();
export const mockGetById = mock<typeof IsolationEnvironmentDb.getById>();
export const mockListByCodebase = mock<typeof IsolationEnvironmentDb.listByCodebase>();
export const mockListByCodebaseWithAge =
  mock<typeof IsolationEnvironmentDb.listByCodebaseWithAge>();
export const mockListActiveContainerEnvironments =
  mock<typeof IsolationEnvironmentDb.listActiveContainerEnvironments>();
// The real settlement list, read before the module is mocked, so the mocks below cannot
// drift from the statuses production derives from the workflow-run schema.
const isolationEnvUsers = { ...(await import('../../db/isolation-env-users')) };
const isSettleable = (status: string): boolean =>
  (isolationEnvUsers.SETTLEABLE_WORKFLOW_STATUSES as readonly string[]).includes(status);

export const mockGetWaitingHandoffOfEnv = mock<() => Promise<WaitingHandoff | null>>();
async function readCheckoutHolders(
  envId: string,
  options: { release?: FailedRunRelease } = {}
): Promise<CheckoutHolders> {
  const owner = await mockLiveRunOwner(envId);
  const holdingRun =
    options.release && owner && isSettleable(owner.status)
      ? await mockLiveRunOwner(envId, options.release)
      : owner;
  const handoff = await mockGetWaitingHandoffOfEnv();
  return {
    holder: holdingRun ? runHolder(holdingRun) : handoff ? handoffHolder(handoff) : null,
    releasedRun: holdingRun ? null : owner,
  };
}
mock.module('../../db/isolation-env-users', () => ({
  ...isolationEnvUsers,
  readCheckoutHolders,
  readClaimableRunPaths: mock(async () => []),
}));

// The lease as the database runs it: the holder read inside the claim, unless forced.
mock.module('../../db/isolation-environments', () => ({
  listAllActiveWithCodebase: mockListAllActiveWithCodebase,
  updateStatus: mock(() => Promise.resolve()),
  withCheckoutRemoval: async <T>(
    env: IsolationEnvironmentRow,
    lease: CheckoutRemovalLease,
    remove: (markDestroyed: () => Promise<void>) => Promise<T>
  ): Promise<CheckoutRemoval<T>> => {
    const { holder } = lease.force
      ? { holder: null }
      : await readCheckoutHolders(env.id, { release: lease.release });
    if (holder) return { kind: 'held', holder };
    return { kind: 'claimed', result: await remove(() => mockMarkDestroyed(env)) };
  },
  isSettleableRunStatus: isSettleable,
  getById: mockGetById,
  listByCodebase: mockListByCodebase,
  listByCodebaseWithAge: mockListByCodebaseWithAge,
  countActiveByCodebase: mock(() => Promise.resolve(0)),
  listActiveContainerEnvironments: mockListActiveContainerEnvironments,
  createIsolationStore: () => ({}),
}));

export const mockGetWorkflowRun = mock<typeof WorkflowDb.getWorkflowRun>(async () => null);
export const mockGetRunIdsByIsolationEnvId = mock<typeof WorkflowDb.getRunIdsByIsolationEnvId>();
export const mockGetRunByIsolationEnvId = mock<typeof WorkflowDb.getRunByIsolationEnvId>();
mock.module('../../db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getWorkflowRun: mockGetWorkflowRun,
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  getRunByIsolationEnvId: mockGetRunByIsolationEnvId,
  getRunIdsByIsolationEnvId: mockGetRunIdsByIsolationEnvId,
}));

export const mockGetConversationByPlatformId =
  mock<typeof ConversationDb.getConversationByPlatformId>();
export const mockUpdateConversation = mock<typeof ConversationDb.updateConversation>();
mock.module('../../db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  getConversationByPlatformId: mockGetConversationByPlatformId,
  updateConversation: mockUpdateConversation,
}));

export const mockGetActiveSession = mock<typeof SessionDb.getActiveSession>();
export const mockDeactivateSession = mock<typeof SessionDb.deactivateSession>();
export const mockDeleteOldSessions = mock<typeof SessionDb.deleteOldSessions>();
mock.module('../../db/sessions', () => ({
  getActiveSession: mockGetActiveSession,
  deactivateSession: mockDeactivateSession,
  deleteOldSessions: mockDeleteOldSessions,
}));

export const mockGetCodebase = mock<typeof CodebaseDb.getCodebase>();
mock.module('../../db/codebases', () => ({
  getCodebase: mockGetCodebase,
}));

// cleanup-service consults .archon/config.yaml worktree.baseBranch / worktree.remote
// before falling back to git detection.
export const mockLoadRepoConfig = mock<typeof ConfigLoader.loadRepoConfig>();
mock.module('../../config/config-loader', () => ({
  loadRepoConfig: mockLoadRepoConfig,
}));

// The scheduled cycle's retention pass reads the global config and the workflow store;
// neither may be the real one here. Retention defaults to off.
export const mockRunConfiguredRetention = mock<typeof RunRetention.runConfiguredRetention>();
mock.module('./run-retention', () => ({
  runRetentionPass: mock(),
  runConfiguredRetention: mockRunConfiguredRetention,
}));

// The fixtures' checkout paths are fake, so the merged sweep's presence check is mocked;
// it defaults to present.
export const mockCheckoutExists = mock<typeof CheckoutPresence.checkoutExists>();
mock.module('./checkout-presence', () => ({
  checkoutExists: mockCheckoutExists,
}));

// Default for the merge judgment: the branch is not patch-equivalent, and the
// worktree's HEAD (checked once a git signal proves the branch merged) sits at the
// branch tip, so it is covered by whatever proved the merge.
export const branchUnmergedHeadAtTip: typeof Git.isPatchEquivalent = (_path, rev) =>
  Promise.resolve(rev === 'HEAD');

/** The commits `ls-remote` advertises for the base branches these suites use. */
export const MAIN_COMMIT = 'a'.repeat(40);
export const DEV_COMMIT = 'd'.repeat(40);

/** The advertised bases to `ls-remote`, and a commit to any other Git call. */
export const gitAnswers: typeof Git.execFileAsync = async (_file, args) => {
  const refs = `${MAIN_COMMIT}\trefs/heads/main\n${DEV_COMMIT}\trefs/heads/dev\n`;
  return { stdout: args.includes('ls-remote') ? refs : MAIN_COMMIT, stderr: '' };
};

export function resetCleanupMocks(): void {
  setPlatformPolicies([
    ...ageBasedPolicies,
    { id: RETAINING_PLATFORM, workspaceRetention: 'retain' },
  ]);
  mockLogger.warn.mockClear();
  mockRunConfiguredRetention.mockReset().mockResolvedValue(undefined);
  mockReadRemovalWork.mockReset().mockResolvedValue('none');
  mockWorktreeExists.mockReset().mockResolvedValue(false);
  mockGetDefaultBranch.mockReset().mockResolvedValue(toBranchName('main'));
  mockChooseRemote.mockReset().mockResolvedValue({ kind: 'remote', name: 'origin' });
  mockInspectRemoteBranch.mockReset().mockResolvedValue({ status: 'available', exists: false });
  mockIsWorktreeRegistered.mockReset().mockResolvedValue(true);
  mockIsBranchMerged.mockReset().mockResolvedValue(false);
  mockIsPatchEquivalent.mockReset().mockImplementation(branchUnmergedHeadAtTip);
  mockReadContentLanding.mockReset().mockResolvedValue('not_landed');
  mockCommitOf.mockReset().mockResolvedValue('a'.repeat(40));
  mockLocalBranchExists.mockReset().mockResolvedValue(true);
  mockGetLastCommitDate.mockReset().mockResolvedValue(null);
  // Default: the local branch tip is the PR's head commit (or behind it).
  mockIsRevCoveredBy.mockReset().mockResolvedValue(true);
  mockCountCommitsNotReachedBy.mockReset().mockResolvedValue(0);
  mockDestroy.mockReset().mockResolvedValue({
    worktreeRemoved: true,
    branchDeleted: true,
    directoryClean: true,
    warnings: [],
  });
  mockExecFileAsync.mockReset().mockImplementation(gitAnswers);
  mockReadBranchPullRequests.mockReset().mockResolvedValue(NO_PR);
  setBranchPullRequestSource(() => mockReadBranchPullRequests);
  mockContainerDestroy.mockReset().mockResolvedValue(undefined);
  mockContainerOptions.mockReset();
  mockListAllActiveWithCodebase.mockReset().mockResolvedValue([]);
  mockMarkDestroyed.mockReset().mockResolvedValue(undefined);
  mockLiveRunOwner.mockReset().mockResolvedValue(null);
  mockGetWaitingHandoffOfEnv.mockReset().mockResolvedValue(null);
  mockGetById.mockReset().mockResolvedValue(null);
  mockListByCodebase.mockReset().mockResolvedValue([]);
  mockListByCodebaseWithAge.mockReset().mockResolvedValue([]);
  mockListActiveContainerEnvironments.mockReset().mockResolvedValue([]);
  mockReleaseVerificationImages.mockClear();
  mockContainerReleaseVerificationImages.mockReset().mockResolvedValue(undefined);
  mockGetWorkflowRun.mockReset().mockResolvedValue(null);
  mockGetRunIdsByIsolationEnvId.mockReset().mockResolvedValue([]);
  mockGetRunByIsolationEnvId.mockReset().mockResolvedValue(null);
  mockGetConversationByPlatformId.mockReset().mockResolvedValue(null);
  mockUpdateConversation.mockReset().mockResolvedValue(undefined);
  mockGetActiveSession.mockReset().mockResolvedValue(null);
  mockDeactivateSession.mockReset().mockResolvedValue(undefined);
  mockDeleteOldSessions.mockReset().mockResolvedValue(0);
  mockGetCodebase.mockReset().mockResolvedValue(makeCodebase());
  mockLoadRepoConfig.mockReset().mockResolvedValue({});
  mockCheckoutExists.mockReset().mockResolvedValue(true);
}

/** Runs the merged sweep on a present checkout and returns what it swept. */
export async function sweepMerged(
  ...args: Parameters<typeof import('./merged-sweep').cleanupMergedWorktrees>
): Promise<CleanupOperationResult> {
  const { cleanupMergedWorktrees } = await import('./merged-sweep');
  const outcome = await cleanupMergedWorktrees(...args);
  if (outcome.kind !== 'swept') throw new Error(`Expected a swept outcome, got ${outcome.kind}`);
  return outcome.result;
}

/** Lets removal read each environment back by id, as the database would. */
export function storeHolds(envs: readonly IsolationEnvironmentRow[]): void {
  mockGetById.mockImplementation(id => Promise.resolve(envs.find(env => env.id === id) ?? null));
}

export function scheduledSweepFinds(...envs: EnvironmentWithCodebase[]): void {
  mockListAllActiveWithCodebase.mockResolvedValue(envs);
  storeHolds(envs);
}

export function mergedSweepFinds(...envs: IsolationEnvironmentRow[]): void {
  mockListByCodebase.mockResolvedValue(envs);
  storeHolds(envs);
}

export async function selectedEnvironment(): Promise<IsolationEnvironmentRow> {
  const env = await mockGetById('env-1');
  if (!env) throw new Error('Missing selected environment fixture');
  return env;
}
