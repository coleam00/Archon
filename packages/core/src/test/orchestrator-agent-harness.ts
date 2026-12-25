/** Shared handleMessage mocks and fixtures; importing registers the suites' module mocks. */
import type { StartActor } from '../operations/run-authorization';
import type { ProviderRegistry } from '@archon/provider-contract';
import { mock, beforeEach } from 'bun:test';
import {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
} from '@archon/isolation/types';
import { createMockLogger } from './mocks/logger';
export * from './orchestrator-agent-db-mocks';
export * from './orchestrator-agent-fixtures';
import {
  MockCodebaseNotFoundError,
  MockSessionNotFoundError,
  MockWorkflowNotResumableError,
  mockAddMessage,
  mockCreateCodebase,
  mockCreateWorkflowEvent,
  mockDeactivateSession,
  mockDeleteCodebase,
  mockListResumableRunsByParentConversation,
  mockFindWorkflowRunsByIdPrefix,
  mockGetActiveSession,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetOrCreateConversation,
  mockGetPausedWorkflowRun,
  mockGetRecentWorkflowResultMessages,
  mockRequireUserAiPrefs,
  mockGetWorkflowRunDb,
  mockListCodebaseClaims,
  mockListDashboardRuns,
  mockProjectKeyOfCodebase,
  mockReadCredential,
  mockSelectCredential,
  mockRegisterFolder,
  mockRegisterRepository,
  mockTransitionSession,
  mockUpdateCodebase,
  mockUpdateConversation,
  conversationsModuleMock,
  mockSelectConversationProject,
  mockUpdateSession,
  mockUpdateWorkflowRun,
  mockCancelWorkflowRun,
  mockCancelResumableRunsForConversation,
} from './orchestrator-agent-db-mocks';
import { makeConfig, makeConversation, makeRun } from './orchestrator-agent-fixtures';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { toBranchName } from '@archon/git';
import type { IAgentProvider, ProviderCapabilities } from '@archon/providers/types';
import type * as Git from '@archon/git';
import type * as ConfigLoader from '../config/config-loader';
import type * as CommandHandler from '../handlers/command-handler';
import type * as WorkflowDiscovery from '@archon/workflows/workflow-discovery';
import type * as WorkflowSourceRoot from '../utils/workflow-source-root';
import type * as TitleGenerator from '../services/title-generator';
import type * as Paths from '@archon/paths';

export const operator: StartActor = { kind: 'operator' };

// ─── Mock setup (ALL mocks must come before the module under test import) ────

export const mockSyncWorkspace = mock<typeof Git.syncWorkspace>(() =>
  Promise.resolve({
    branch: toBranchName('main'),
    synced: true,
    mode: 'fast-forward',
    state: 'in_sync',
    previousHead: 'abc12345',
    newHead: 'abc12345',
    updated: false,
  })
);
// Remote auto-detection defaults to 'origin' (standard repos)
export const mockGetDefaultRemote = mock<typeof Git.getDefaultRemote>(() =>
  Promise.resolve('origin')
);
// Repo config defaults to empty (no worktree.remote configured)
export const mockLoadRepoConfig = mock<typeof ConfigLoader.loadRepoConfig>(() =>
  Promise.resolve({})
);
export const mockSendQuery = mock<IAgentProvider['sendQuery']>(async function* () {
  yield { type: 'agent_message_chunk', text: 'test response' };
  yield { type: 'result', sessionId: 'session-1' };
});
export const mockLoadConfig = mock<typeof ConfigLoader.loadConfig>(() =>
  Promise.resolve(makeConfig())
);

export const mockLogger = createMockLogger();
export const mockEnsureArchonWorkspacesPath = mock(() =>
  Promise.resolve('/home/test/.archon/workspaces')
);
export const mockCaptureChatTurn = mock<typeof Paths.captureChatTurn>(() => undefined);
// The one canonicalizer every `default_cwd` writer resolves through (#2927).
// Tests below derive their expected path from it rather than from a POSIX
// literal: it makes a path absolute, and on Windows `resolve('/path')` is
// drive-qualified (`D:\path`).
export const { getProjectStoragePaths, resolveProjectStorageKey } = await import('@archon/paths');
export const { canonicalPath } = await import('@archon/paths/canonical-path');
mock.module('@archon/paths', () => ({
  BUNDLED_IS_BINARY: false,
  BUNDLED_VERSION: 'test',
  getProjectStoragePaths,
  resolveProjectStorageKey,
  createLogger: mock(() => mockLogger),
  getArchonWorkspacesPath: mock(() => '/home/test/.archon/workspaces'),
  ensureArchonWorkspacesPath: mockEnsureArchonWorkspacesPath,
  getArchonHome: mock(() => '/home/test/.archon'),
  getCredentialKeyPath: mock(() => '/home/test/.archon/credential-key'),
  captureChatTurn: mockCaptureChatTurn,
  captureWorkflowNoMatch: mock(() => undefined),
  captureCodebaseRegistered: mock(() => undefined),
}));

mock.module('../db/conversations', () => conversationsModuleMock);
mock.module('../db/codebases', () => ({
  getCodebase: mockGetCodebase,
  listCodebaseClaims: mockListCodebaseClaims,
  listCodebaseRegistrations: async () =>
    (await mockListCodebaseClaims()).map(row => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      stored_default_cwd: row.default_cwd,
    })),
  createCodebase: mockCreateCodebase,
  updateCodebase: mockUpdateCodebase,
  findCodebaseByDefaultCwd: async () => null,
  deleteCodebase: mockDeleteCodebase,
  CodebaseNotFoundError: MockCodebaseNotFoundError,
}));
mock.module('../db/sessions', () => ({
  getActiveSession: mockGetActiveSession,
  deactivateSession: mockDeactivateSession,
  updateSession: mockUpdateSession,
  transitionSession: mockTransitionSession,
  SessionNotFoundError: MockSessionNotFoundError,
}));
mock.module('../handlers/sql-registration', () => ({
  registerFolder: mockRegisterFolder,
  registerRepository: mockRegisterRepository,
}));
// Chat registers through the one local-path rule, which calls these two.
const realClone = await import('../handlers/clone');
mock.module('../handlers/clone', () => ({
  ...realClone,
  registerFolder: (_codebases: unknown, path: string, name?: string) =>
    mockRegisterFolder(path, name),
  registerRepository: (_codebases: unknown, path: string, options?: { name?: string }) =>
    mockRegisterRepository(path, options),
}));
// No project holds these tests' checkouts through Git; ../db tests prove that lookup.
const realResolver = await import('../services/codebase-checkout-resolver');
mock.module('../services/codebase-checkout-resolver', () => ({
  ...realResolver,
  findRegisteredCheckout: async () => null,
}));
// Routing reads the real chat command table, and the real handler runs unless a
// test stubs a reply; only the run-route start is replaced.
const realCommandHandler = await import('../handlers/command-handler');
const realHandleCommand = realCommandHandler.handleCommand;
export const realStartWorkflow = realCommandHandler.startWorkflow;
export const mockHandleCommand = mock(realHandleCommand);
export const mockStartWorkflow = mock<typeof CommandHandler.startWorkflow>(() =>
  Promise.resolve({ success: true, message: 'ok' })
);
mock.module('../handlers/command-handler', () => ({
  ...realCommandHandler,
  handleCommand: mockHandleCommand,
  startWorkflow: mockStartWorkflow,
}));

mock.module('@archon/workflows/utils/tool-formatter', () => ({
  formatToolCall: mock((toolName: string) => `🔧 ${toolName}`),
}));
export const mockDiscoverWorkflowsWithConfig = mock<
  typeof WorkflowDiscovery.discoverWorkflowsWithConfig
>(() => Promise.resolve({ workflows: [], errors: [] }));
mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mockDiscoverWorkflowsWithConfig,
}));
mock.module('@archon/workflows/router', () => ({
  suggestWorkflowNames: mock<typeof import('@archon/workflows/router').suggestWorkflowNames>(
    () => []
  ),
  resolveWorkflowName: mock((name: string, workflows: WorkflowDefinition[]) =>
    workflows.find(w => w.name === name)
  ),
}));
/** Baseline capabilities the mocked registry reports. Tests that narrow this
 *  must restore THIS object, not a hand-written subset — dropping a flag here
 *  leaks into every later test in the file (it is how `effortControl` went
 *  missing for `resolveTitleRequest`). */
export const DEFAULT_PROVIDER_CAPS: ProviderCapabilities = {
  backgroundWork: 'unobserved' as const,
  sessionResume: false,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: false,
  envInjection: true,
  costControl: false,
  costReporting: false,
  effortControl: true,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
  requiresAllPropertiesRequired: false,
};

const mockGetProviderCapabilities = mock(() => ({ ...DEFAULT_PROVIDER_CAPS }));

const providerRegistry: ProviderRegistry = {
  get: id => ({
    id,
    displayName: id,
    builtIn: true,
    capabilities: mockGetProviderCapabilities(),
    parseConfig: raw => raw,
    credentials: {
      kind: 'static',
      specs: [{ vendor: 'anthropic', displayName: 'Anthropic', kinds: ['api_key'] }],
      vendorFor: () => 'anthropic',
    },
  }),
  list: () => [],
};

// The vendor a chat turn's provider needs; per-test overrides pick another.
export const mockChatVendor = mock((_model?: string): string | undefined => 'anthropic');
export const mockIsRegisteredProvider = mock((_provider: string): boolean => true);
// A realistic subset of the generated Pi backend map: delivery validates vendors against it.
const mockPiEnvVars: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GEMINI_API_KEY'],
  huggingface: ['HF_TOKEN'],
};

const { CODEX_CREDENTIAL_ENV, piRegistration, processScopedProviderSettings, writeFileSync } =
  await import('./orchestrator-real-modules');

mock.module('@archon/providers', () => ({
  processScopedProviderSettings,
  providerRegistry,
  getRegistration: (provider: string) => {
    // The real registry throws for an unknown id.
    if (!mockIsRegisteredProvider(provider)) throw new Error(`Unknown provider: ${provider}`);
    if (provider === piRegistration.id) return piRegistration;
    return {
      parseConfig: (raw: Record<string, unknown>) => raw,
      credentials: {
        kind: 'static',
        specs: ['anthropic', 'openai'].map(vendor => ({
          vendor,
          displayName: vendor,
          kinds: ['api_key', 'subscription'],
        })),
        vendorFor: (model?: string) => mockChatVendor(model),
      },
    };
  },
  getAgentProvider: mock(() => ({
    sendQuery: mockSendQuery,
    getType: mock(() => 'claude'),
    getCapabilities: mock(() => ({})),
  })),
  getProviderCapabilities: mockGetProviderCapabilities,
  isRegisteredProvider: (provider: string) => mockIsRegisteredProvider(provider),
  getRegisteredProviders: mock(() => []),
  CODEX_CREDENTIAL_ENV,
  PI_PROVIDER_ENV_VARS: mockPiEnvVars,
  piEnvVarNames: (vendor: string): readonly string[] => mockPiEnvVars[vendor] ?? [],
  primaryPiEnvVar: (vendor: string): string | undefined => mockPiEnvVars[vendor]?.[0],
  PI_AMBIENT_VENDORS: ['amazon-bedrock', 'google-vertex'],
}));

mock.module('../db/env-vars', () => ({
  getCodebaseEnvVars: mockGetCodebaseEnvVars,
}));
// A member's chat turn mints a credential for its assistant's shell and revokes it when the
// turn ends; the store itself is covered by operator-tokens.sqlite.integration.test.ts.
export const mockMintTurnCredential = mock(async (_userId: string | null) => ({
  id: 'turn-credential-1',
  token: 'archon_turn_test',
}));
export const mockRevokeTurnCredential = mock(async (_id: string) => undefined);
const notUsedHere = mock(async () => {
  throw new Error('not used by a chat turn');
});
mock.module('../db/operator-tokens', () => ({
  OPERATOR_TOKEN_PREFIX: 'archon_op_',
  TURN_CREDENTIAL_PREFIX: 'archon_turn_',
  createOperatorToken: notUsedHere,
  listOperatorTokens: notUsedHere,
  revokeOperatorToken: notUsedHere,
  operatorTokenName: notUsedHere,
  turnCredentialActor: notUsedHere,
  mintTurnCredential: mockMintTurnCredential,
  revokeTurnCredential: mockRevokeTurnCredential,
}));
mock.module('../utils/error-formatter', () => ({
  classifyAndFormatError: mock((err: Error) => `Error: ${err.message}`),
}));

mock.module('../utils/error', () => ({
  toError: mock((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
}));

mock.module('../workflows/store-adapter', () => ({
  registeredGitHubAppAuth: () => null,
  createWorkflowDeps: mock(() => ({
    providers: providerRegistry,
    store: {
      getCodebaseEnvVars: async () => ({}),
      getWorkflowRun: mockGetWorkflowRunDb,
      findWorkflowRunsByIdPrefix: mockFindWorkflowRunsByIdPrefix,
      updateWorkflowRun: mockUpdateWorkflowRun,
      cancelWorkflowRun: mockCancelWorkflowRun,
      listCheckoutPaths: async () => [],
    },
    sealRunConfig: (_layer: unknown, source: unknown) => ({
      version: 1,
      ciphertext: 'sealed',
      source,
      keys: [],
    }),
    getAgentProvider: () => ({
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
    }),
    loadConfig: async () => ({
      assistant: 'claude',
      assistants: { claude: {} },
      aliases: { '@planner': { provider: 'claude', model: 'sonnet' } },
      commands: {},
    }),
  })),
}));

mock.module('../db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getPausedWorkflowRun: mockGetPausedWorkflowRun,
  getWorkflowRun: mockGetWorkflowRunDb,
  getWorkflowRunForAttention: mockGetWorkflowRunDb,
  listResumableRunsByParentConversation: mockListResumableRunsByParentConversation,
  updateWorkflowRun: mockUpdateWorkflowRun,
  cancelWorkflowRun: mockCancelWorkflowRun,
  cancelResumableRunsForConversation: mockCancelResumableRunsForConversation,
  findWorkflowRunsByIdPrefix: mockFindWorkflowRunsByIdPrefix,
  listDashboardRuns: mockListDashboardRuns,
  WorkflowNotResumableError: MockWorkflowNotResumableError,
}));
mock.module('../db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  createWorkflowEvent: mockCreateWorkflowEvent,
}));
mock.module('../config/config-loader', () => ({
  loadConfig: mockLoadConfig,
  loadRepoConfig: mockLoadRepoConfig,
}));

export const mockGenerateAndSetTitle = mock<typeof TitleGenerator.generateAndSetTitle>(() =>
  Promise.resolve()
);
mock.module('../services/title-generator', () => ({
  generateAndSetTitle: mockGenerateAndSetTitle,
}));

mock.module('../orchestrator/prompt-builder', () => ({
  buildOrchestratorPrompt: mock(() => 'orchestrator system prompt'),
  buildProjectScopedPrompt: mock(() => 'project scoped system prompt'),
  buildOrchestratorSystemAppend: mock(() => 'orchestrator system append'),
  formatWorkflowContextSection: mock((results: unknown[]) =>
    results.length > 0 ? '## Recent Workflow Results\n\n...' : ''
  ),
}));

mock.module('../db/isolation-environments', () => ({
  withCheckoutRemoval: mock(),
  // Project deletion lists the project's environments; these projects have none.
  listByCodebase: mock(async () => []),
}));
mock.module('../db/messages', () => ({
  addMessage: mockAddMessage,
  listMessages: mock(() => Promise.resolve([])),
  getRecentWorkflowResultMessages: mockGetRecentWorkflowResultMessages,
}));
const {
  generatedTaskBranch,
  IsolationFailure,
  validateWorktreeConfig,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  baseBranchFix: mock(() => ''),
  IsolationFailure,
  checkWorktreeStartable: mock(async () => undefined),
  dockerPreflight: mock(async () => undefined),
  readWorktreeBaseBranch: () => undefined,
  generatedTaskBranch,
  validateWorktreeConfig,
  resolveWorktreeBase: mock(async () => {
    throw new Error('resolveWorktreeBase is not mocked here');
  }),
  getPrsForCommit: mock<typeof import('@archon/isolation').getPrsForCommit>(async () => ({
    state: 'NONE',
  })),
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
  releaseRunVerificationImages: mock(async () => undefined),
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
  refuseUnappliedStartPoint: mock(async () => undefined),
  // The cleanup services the operator table loads destroy checkouts through it.
  getIsolationProvider: mock(() => ({})),
  classifyIsolationError: (err: Error) => err.message,
}));

export const mockResolveWorkflowSourceRoot = mock<
  typeof WorkflowSourceRoot.resolveWorkflowSourceRoot
>(() => Promise.resolve(undefined));
mock.module('../utils/workflow-source-root', () => ({
  resolveWorkflowSourceRoot: mockResolveWorkflowSourceRoot,
}));

mock.module('@archon/git', () => ({
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  removeSafeDirectory: mock(async () => undefined),
  verifyWorktreeOwnership: mock(async () => {}),
  getDefaultRemote: mockGetDefaultRemote,
  syncWorkspace: mockSyncWorkspace,
  // Registration marks a path whose findRepoRoot root is non-null as kind: 'repo'.
  findRepoRoot: mock((p: string) => Promise.resolve(p)),
  trustRegisteredPath: mock(async () => {}),
  // post-message-reminder (via orchestrator-agent): null/0/false makes it emit nothing.
  getCurrentBranch: mock(() => Promise.resolve(null)),
  countCommitsAhead: mock(() => Promise.resolve(0)),
  hasUncommittedChanges: mock(() => Promise.resolve(false)),
}));

// Hoisted so individual tests can make a specific path report as missing (the
// conversation-cwd guard in handleMessage). Default: everything exists.
export const mockExistsSync = mock((_path: string) => true);

const realFs = await import('node:fs');

mock.module('fs', () => ({
  // The real module first, so an export this mock does not name keeps its implementation.
  ...realFs,
  existsSync: mockExistsSync,
  // token-crypto.ts imports these from node:fs for the auto-provisioned credential
  // key. readFileSync returns a valid 64-hex key, so getEncryptionKey() finds a key
  // and never creates one on disk when the stored-credential path is exercised.
  readFileSync: mock(() => 'a'.repeat(64)),
  writeFileSync,
  mkdirSync: mock(() => undefined),
  chmodSync: mock(() => undefined),
}));

mock.module('../credentials/selection', () => ({
  selectCredential: mockSelectCredential,
  projectKeyOfCodebase: mockProjectKeyOfCodebase,
  installCredentialKinds: mock(async () => []),
  readCredentialChoices: mock(async () => {
    throw new Error('no chat test reads admission credential choices');
  }),
}));
mock.module('../db/named-credentials', () => ({
  // Reads the vendor's credential from the fixture again, as the real reader reads the
  // store: a test that changes the fixture mid-turn sees the change.
  storedCredentialReader: () => async (vendor: string) => {
    const stored = await mockReadCredential(vendor);
    if (stored.state !== 'usable') throw new Error(`No usable stored '${vendor}' credential.`);
    return stored.credential;
  },
  readCredential: mockReadCredential,
  getCredentialStatus: mock(async () => ({ state: 'usable', source: 'archon' })),
  saveCredential: mock(() => Promise.resolve()),
  removeCredential: mock(() => Promise.resolve(false)),
  listCredentials: mock(() => Promise.resolve([])),
  findCredential: mock(() => Promise.resolve(null)),
  findDefault: mock(() => Promise.resolve(null)),
  listDefaults: mock(() => Promise.resolve([])),
  setDefault: mock(() => Promise.reject(new Error('no chat test sets a default'))),
  clearDefault: mock(() => Promise.resolve(false)),
}));
mock.module('../db/user-ai-prefs-store', () => ({
  getUserAiPrefs: mock(() => Promise.resolve({})),
  getUserAiPrefsWithProblems: mock(() => Promise.resolve({})),
  requireUserAiPrefs: mockRequireUserAiPrefs,
  setUserTiers: mock(() => Promise.resolve()),
  setUserAliases: mock(() => Promise.resolve()),
  setUserDefault: mock(() => Promise.resolve()),
  clearUserAiPrefs: mock(() => Promise.resolve()),
}));
// Reset the shared filesystem predicate across all suites, including project
// commands, so a dispatch test cannot leak its filesystem assumptions.
beforeEach(() => {
  mockExistsSync.mockImplementation(() => true);
});

// ─── Helpers for handleMessage tests ─────────────────────────────────────────

export function chatDispatchLogs(): Record<string, unknown>[] {
  return mockLogger.info.mock.calls
    .filter(c => c[1] === 'orchestrator.chat_dispatch_started')
    .map(c => c[0] as Record<string, unknown>);
}

const resumableRuns = new Map<string, WorkflowRun>();

export function makeResumableRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const run = makeRun({
    id: 'resumable-run-1',
    origin: { conversationId: 'conv-1', parentConversationId: 'conv-1' },
    parent_conversation_id: 'conv-1',
    status: 'failed',
    user_message: 'old failed prompt',
    working_path: '/repos/test-repo/worktrees/feature',
    ...overrides,
  });
  resumableRuns.set(run.id, run);
  return run;
}

/** Mock resets shared by the dispatch-routing and typed-chat-tool suites. */
export function resetDispatchMocks(): void {
  resumableRuns.clear();
  mockGetWorkflowRunDb.mockReset();
  mockGetWorkflowRunDb.mockImplementation(async id => resumableRuns.get(id) ?? null);
  mockListResumableRunsByParentConversation.mockClear();
  mockUpdateWorkflowRun.mockClear();
  mockUpdateWorkflowRun.mockImplementation(() => Promise.resolve());
  mockCancelWorkflowRun.mockClear();
  mockCancelResumableRunsForConversation.mockClear();
  mockHandleCommand.mockReset();
  mockHandleCommand.mockImplementation(realHandleCommand);
  mockGetOrCreateConversation.mockReset();
  mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
  mockGetCodebase.mockReset();
  mockGetCodebase.mockImplementation(() => Promise.resolve(null));
  mockUpdateConversation.mockClear();
  mockSelectConversationProject.mockClear();
  mockResolveWorkflowSourceRoot.mockClear();
  mockResolveWorkflowSourceRoot.mockResolvedValue(undefined);
  mockDiscoverWorkflowsWithConfig.mockReset();
  mockDiscoverWorkflowsWithConfig.mockResolvedValue({
    workflows: [makeTestWorkflowWithSource({ name: 'test-workflow' })],
    errors: [],
  });
}
