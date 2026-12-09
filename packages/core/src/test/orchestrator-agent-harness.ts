import type * as WorkflowRunSource from '@archon/workflows/run-source';
/** Shared handleMessage mocks and fixtures; importing registers the suites' module mocks. */
import type { StartActor } from '../operations/run-authorization';
import type { HandleMessageContext } from '../types';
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
  mockAdoptedEnvironment,
  mockAdoptionMetadata,
  mockCreateCodebase,
  mockCreateWorkflowEvent,
  mockDeactivateSession,
  mockDeleteCodebase,
  mockDetachConversationProject,
  mockListResumableRunsByParentConversation,
  mockFindWorkflowRunsByIdPrefix,
  mockGetActiveSession,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetConversationByPlatformId,
  mockGetOrCreateConversation,
  mockGetPausedWorkflowRun,
  mockGetRecentWorkflowResultMessages,
  mockRequireUserAiPrefs,
  mockGetWorkflowRunDb,
  mockListCodebases,
  mockListDashboardRuns,
  mockListUserProviderKeys,
  mockRegisterFolder,
  mockRegisterRepository,
  mockRepairCodebaseRegistration,
  mockResolveAndCancelApprovalGate,
  mockResolveApprovalGate,
  mockResumedEnvironment,
  mockStoredProviderCredentials,
  mockTransitionSession,
  mockUpdateCodebase,
  mockUpdateConversation,
  mockUpdateSession,
  mockUpdateWorkflowRun,
  mockCancelWorkflowRun,
  mockCancelResumableRunsForConversation,
} from './orchestrator-agent-db-mocks';
import { makeConfig, makeConversation, makeRun } from './orchestrator-agent-fixtures';
import {
  makeTestWorkflowWithSource,
  withObservableCapturedSource,
} from '@archon/workflows/test-utils';
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { toBranchName } from '@archon/git';
import type { IAgentProvider, ProviderCapabilities } from '@archon/providers/types';
import type * as Git from '@archon/git';
import type * as ConfigLoader from '../config/config-loader';
import type * as CommandHandler from '../handlers/command-handler';
import type * as WorkflowDiscovery from '@archon/workflows/workflow-discovery';
import type * as WorkflowExecutor from '@archon/workflows/executor';
import type * as WorkflowRunResume from '@archon/workflows/run-resume';
import type * as WorkflowAdoption from '../operations/workflow-adoption';
import type * as IsolationResolver from '../orchestrator/dispatch/isolation-resolver';
import type * as WorkflowSourceRoot from '../utils/workflow-source-root';
import type * as TitleGenerator from '../services/title-generator';
import type * as Paths from '@archon/paths';
import type * as UserProviderKeyStore from '../db/user-provider-key-store';
export * from './run-live-owner-mock';
import {
  mockCloseRunLiveOwner,
  mockStartRunLiveOwner,
  mockWithRunLiveOwner,
} from './run-live-owner-mock';

mock.module('../workflows/branch-launch-source', () => ({
  withBranchLaunchSource: async (
    _repo: string,
    _branch: string,
    prepare: (path: string) => Promise<unknown>
  ) => prepare('/adopted/snapshot'),
}));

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
// Simulates the rename-then-adopt order real `executeWorkflow` runs (#2690): adoption
// happens INSIDE the executor at the rename success site, not from the caller. The
// rename (and therefore the adopt) only runs for a non-continuation with a prepared
// source — a continuation re-uses the capture its own row recorded and never re-adopts
// here. Tests that observe `capturedSourceOwnerCalls` see the wrap finally behave the
// same way the real one would.
export const mockExecuteWorkflow = mock<typeof WorkflowExecutor.executeWorkflow>((...args) => {
  const opts = args[7];
  if (opts?.preparedSource) {
    opts.capturedSourceOwner?.adopt();
  }
  return Promise.resolve({ success: true, workflowRunId: 'run-1' });
});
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
export const mockCaptureWorkflowNoMatch = mock<typeof Paths.captureWorkflowNoMatch>(
  () => undefined
);
export const mockCaptureChatTurn = mock<typeof Paths.captureChatTurn>(() => undefined);
export const mockCaptureApprovalResolved = mock(() => undefined);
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
  captureApprovalResolved: mockCaptureApprovalResolved,
  createLogger: mock(() => mockLogger),
  getArchonWorkspacesPath: mock(() => '/home/test/.archon/workspaces'),
  ensureArchonWorkspacesPath: mockEnsureArchonWorkspacesPath,
  getArchonHome: mock(() => '/home/test/.archon'),
  getCredentialKeyPath: mock(() => '/home/test/.archon/credential-key'),
  captureChatTurn: mockCaptureChatTurn,
  captureWorkflowNoMatch: mockCaptureWorkflowNoMatch,
  captureCodebaseRegistered: mock(() => undefined),
}));

mock.module('../db/conversations', () => ({
  getOrCreateConversation: mockGetOrCreateConversation,
  getConversationByPlatformId: mockGetConversationByPlatformId,
  getConversationById: async (id: string) => makeConversation({ id }),
  detachConversationProject: mockDetachConversationProject,
  updateConversation: mockUpdateConversation,
  touchConversation: mock(() => Promise.resolve()),
}));
mock.module('../db/codebases', () => ({
  getCodebase: mockGetCodebase,
  listCodebases: mockListCodebases,
  listCodebaseRegistrations: async () =>
    (await mockListCodebases()).map(row => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      stored_default_cwd: row.default_cwd,
    })),
  createCodebase: mockCreateCodebase,
  updateCodebase: mockUpdateCodebase,
  repairCodebaseRegistration: mockRepairCodebaseRegistration,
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
export const mockParseCommand = mock<typeof CommandHandler.parseCommand>(() => ({
  command: 'help',
  args: [],
}));
export const mockStartWorkflow = mock<typeof CommandHandler.startWorkflow>(() =>
  Promise.resolve({ success: true, message: 'ok' })
);
// Routing reads the real chat command table, and the real handler runs unless a
// test stubs a reply; only parsing and the run-route start are replaced.
const realCommandHandler = await import('../handlers/command-handler');
const realHandleCommand = realCommandHandler.handleCommand;
export const mockHandleCommand = mock(realHandleCommand);
mock.module('../handlers/command-handler', () => ({
  ...realCommandHandler,
  parseCommand: mockParseCommand,
  handleCommand: mockHandleCommand,
  startWorkflow: mockStartWorkflow,
}));

mock.module('@archon/workflows/utils/tool-formatter', () => ({
  formatToolCall: mock((toolName: string) => `🔧 ${toolName}`),
}));
export const mockDiscoverWorkflowsWithConfig = mock<
  typeof WorkflowDiscovery.discoverWorkflowsWithConfig
>(() => Promise.resolve({ workflows: [], errors: [] }));
export const { discoverWorkflowsWithConfig: realDiscoverWorkflowsWithConfig } = await import(
  '@archon/workflows/workflow-discovery'
);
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
export const mockHydrateResumableRun = mock<typeof WorkflowRunResume.hydrateResumableRun>(
  async (_deps, candidate) => ({
    preCreatedRun: { ...candidate, status: 'running' },
    priorCompletedNodes: new Map([['n1', { output: 'v1' }]]),
    priorFailedNodes: new Map(),
    resumeCause: candidate.status === 'paused' ? 'continue_after_wait' : 'retry_failed',
    claimedByHand: true,
    priorUsage: { costUsd: 0 },
    priorNodeSessions: [],
  })
);
export const mockInspectResumableRun = mock<typeof WorkflowRunResume.inspectResumableRun>(() =>
  Promise.resolve({
    priorCompletedNodes: new Map([['n1', { output: 'v1' }]]),
    priorFailedNodes: new Map(),
    priorUsage: { costUsd: 0 },
  })
);
export const CAPTURED_SOURCE_ROOTS = {
  project: '/capture/project',
  globalWorkflows: '/capture/global/workflows',
  globalCommands: '/capture/global/commands',
  globalScripts: '/capture/global/scripts',
  bundledWorkflows: '/capture/bundled/workflows',
  bundledCommands: '/capture/bundled/commands/defaults',
  installed: { kind: 'captured', captureRoot: '/capture' },
  kind: 'captured',
  anchor: {
    root: '/capture',
    digest: 'test-digest',
    config: {
      load_default_workflows: true,
      load_default_commands: true,
    },
  },
} satisfies WorkflowRunSource.WorkflowSourceRoots;
export const mockPrepareWorkflowSource = mock<typeof WorkflowRunSource.prepareWorkflowSource>(() =>
  Promise.resolve({
    runId: 'prepared-run-id',
    origin: '/origin',
    manifest: {
      version: 1,
      engine_version: 'test',
      origin: '/origin',
      captured_at: '2026-08-21T00:00:00.000Z',
      digest: 'test-digest',
      file_count: 0,
      byte_count: 0,
      scopes: [],
      source_config: {
        load_default_workflows: true,
        load_default_commands: true,
      },
    },
    anchor: CAPTURED_SOURCE_ROOTS.anchor,
    roots: CAPTURED_SOURCE_ROOTS,
  })
);
export const { resolveContinuationWorkflow: realResolveContinuationWorkflow } = await import(
  '@archon/workflows/run-source'
);
export const mockResolveContinuationWorkflow = mock<
  typeof WorkflowRunSource.resolveContinuationWorkflow
>(() => Promise.resolve(undefined));
export const capturedSourceOwnerCalls: string[] = [];

mock.module('@archon/workflows/executor', () => ({
  executeWorkflow: mockExecuteWorkflow,
}));
mock.module('@archon/workflows/run-resume', () => ({
  hydrateResumableRun: mockHydrateResumableRun,
  inspectResumableRun: mockInspectResumableRun,
}));
mock.module('@archon/workflows/run-source', () => ({
  finalizeWorkflowSource: mock(
    async (_deps: unknown, source: WorkflowRunSource.PreparedWorkflowSource) => source
  ),
  preparedWorkflowSourceRecord: (source: WorkflowRunSource.PreparedWorkflowSource) => ({
    version: 1,
    root: source.anchor.root,
    origin: source.origin,
    captured_at: source.manifest.captured_at,
    digest: source.manifest.digest,
    source_config: source.anchor.config,
    file_count: source.manifest.file_count,
    byte_count: source.manifest.byte_count,
  }),
  // Bun merges module mocks: stub each capture export to avoid real I/O.
  prepareWorkflowSource: mockPrepareWorkflowSource,
  disposeWorkflowSource: mock(() => Promise.resolve()),
  resolveContinuationWorkflow: mockResolveContinuationWorkflow,
  withCapturedSource: mock((body: Parameters<typeof withObservableCapturedSource>[1]) =>
    withObservableCapturedSource(capturedSourceOwnerCalls, body)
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
// Vendor → env-var names, each in pi-ai's order: a read walks the list and a write
// targets the first name, so the mock says what the generated map says.
const mockPiEnvVars: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GEMINI_API_KEY'],
  huggingface: ['HF_TOKEN'],
};

const { processScopedProviderSettings } = await import(
  '../../../providers/src/maintained-descriptors'
);
const { CODEX_CREDENTIAL_ENV } = await import('../../../providers/src/codex/credential-env');
const { descriptorRegistration } = await import('../../../providers/src/descriptor-registration');
const { descriptor: piDescriptor } = await import('../../../providers/src/community/pi/descriptor');
// The real Pi registration, so a `pi` turn resolves its vendor from the model and checks
// the stored kind against Pi's own credential spec. It never builds a provider.
const piRegistration = descriptorRegistration(piDescriptor, () => {
  throw new Error('the harness never instantiates Pi');
});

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
  // Vendor → env-var names consumed by credentials/delivery (#1955). A realistic subset
  // of the generated map (the chat inject tests deliver through it).
  CODEX_CREDENTIAL_ENV,
  PI_PROVIDER_ENV_VARS: mockPiEnvVars,
  piEnvVarNames: (vendor: string): readonly string[] => mockPiEnvVars[vendor] ?? [],
  primaryPiEnvVar: (vendor: string): string | undefined => mockPiEnvVars[vendor]?.[0],
  PI_AMBIENT_VENDORS: ['amazon-bedrock', 'google-vertex'],
}));

mock.module('../db/env-vars', () => ({
  getCodebaseEnvVars: mockGetCodebaseEnvVars,
}));
mock.module('../utils/error-formatter', () => ({
  classifyAndFormatError: mock((err: Error) => `Error: ${err.message}`),
}));

mock.module('../utils/error', () => ({
  toError: mock((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
}));

export const mockFailPreparedRun = mock<
  import('@archon/workflows/store').IWorkflowStore['failWorkflowRun']
>(async () => ({ failed: true }));

export const mockCreateWorkflowRun = mock<
  import('@archon/workflows/store').IWorkflowStore['createWorkflowRun']
>(async data =>
  makeRun({
    id: data.id,
    workflow_name: data.workflow_name,
    status: 'pending',
    metadata: data.metadata ?? {},
    adopted_from_run_id: data.adopted_from_run_id ?? null,
    working_path: null,
  })
);

mock.module('../workflows/store-adapter', () => ({
  createWorkflowDeps: mock(() => ({
    providers: providerRegistry,
    store: {
      getCodebaseEnvVars: async () => ({}),
      getWorkflowRun: mockGetWorkflowRunDb,
      findWorkflowRunsByIdPrefix: mockFindWorkflowRunsByIdPrefix,
      createWorkflowRun: mockCreateWorkflowRun,
      updateWorkflowRun: mockUpdateWorkflowRun,
      failWorkflowRun: mockFailPreparedRun,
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
  resolveApprovalGate: mockResolveApprovalGate,
  resolveAndCancelApprovalGate: mockResolveAndCancelApprovalGate,
  findWorkflowRunsByIdPrefix: mockFindWorkflowRunsByIdPrefix,
  listDashboardRuns: mockListDashboardRuns,
  WorkflowNotResumableError: MockWorkflowNotResumableError,
}));
mock.module('../db/workflow-events', () => ({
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

export const mockValidateAndResolveIsolation = mock<
  typeof IsolationResolver.validateAndResolveIsolation
>(() => Promise.resolve({ cwd: '/test/cwd', status: 'none', env: null }));
mock.module('../orchestrator/dispatch/isolation-resolver', () => ({
  ensureIsolationConfigured: mock(() => undefined),
  validateAndResolveIsolation: mockValidateAndResolveIsolation,
}));

export const mockResolveWorkflowAdoption = mock<typeof WorkflowAdoption.resolveWorkflowAdoption>(
  () => Promise.reject(new Error('Workflow adoption mock is not configured'))
);
const realWorkflowAdoption = await import('../operations/workflow-adoption');
mock.module('../operations/workflow-adoption', () => ({
  ...realWorkflowAdoption,
  resolveWorkflowAdoption: mockResolveWorkflowAdoption,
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
  getById: mockAdoptedEnvironment,
  findLatestByCodebaseAndWorkingPath: mockResumedEnvironment,
  updateMetadata: mockAdoptionMetadata,
}));
mock.module('../db/messages', () => ({
  addMessage: mockAddMessage,
  listMessages: mock(() => Promise.resolve([])),
  getRecentWorkflowResultMessages: mockGetRecentWorkflowResultMessages,
}));
const {
  generatedTaskBranch,
  validateWorktreeConfig,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  checkWorktreeStartable: mock(async () => undefined),
  readWorktreeBaseBranch: () => undefined,
  generatedTaskBranch,
  validateWorktreeConfig,
  resolveWorktreeBase: mock(async () => {
    throw new Error('resolveWorktreeBase is not mocked here');
  }),
  refuseUnappliedStartPoint: mock(async () => undefined),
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
  IsolationBlockedError: class IsolationBlockedError extends Error {
    public reason: string;
    constructor(reason: string) {
      super(reason);
      this.reason = reason;
      this.name = 'IsolationBlockedError';
    }
  },
  // Loaded transitively via workflow-dispatch → child-isolation-resolver.
  getIsolationProvider: mock(() => ({})),
  classifyIsolationError: (err: Error) => err.message,
}));

export const mockResolveWorkflowSourceRoot = mock<
  typeof WorkflowSourceRoot.resolveWorkflowSourceRoot
>(() => Promise.resolve(undefined));
mock.module('../utils/workflow-source-root', () => ({
  resolveWorkflowSourceRoot: mockResolveWorkflowSourceRoot,
}));

export const mockGetCurrentBranchStrict = mock(
  async (): Promise<string | null> => 'feature/adopted'
);
mock.module('@archon/git', () => ({
  removeSafeDirectory: mock(async () => undefined),
  getCurrentBranchStrict: mockGetCurrentBranchStrict,
  verifyWorktreeOwnership: mock(async () => {}),
  getDefaultRemote: mockGetDefaultRemote,
  syncWorkspace: mockSyncWorkspace,
  // /register-project marks a path whose findRepoRoot root is non-null as kind: 'repo'.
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

// Taken before the mock below replaces the module.
const { writeFileSync } = await import('node:fs');
mock.module('fs', () => ({
  existsSync: mockExistsSync,
  // token-crypto.ts imports these from node:fs for the auto-provisioned credential
  // key. readFileSync returns a valid 64-hex key, so getEncryptionKey() finds a key
  // and never creates one on disk when the per-user credential path is exercised.
  readFileSync: mock(() => 'a'.repeat(64)),
  // Real, so a test that checks what a turn persists sees a synchronous write too.
  writeFileSync,
  mkdirSync: mock(() => undefined),
  chmodSync: mock(() => undefined),
}));

mock.module('../db/user-provider-key-store', () => ({
  providerRotationSaver: () => async () => {},
  saveUserProviderKey: mock(() => Promise.resolve()),
  getUserProviderKeyRecord: mock(() => Promise.resolve(null)),
  listUserProviderKeys: mockListUserProviderKeys,
  deleteUserProviderKey: mock(() => Promise.resolve()),
  getDecryptedProviderCredential: mock(
    async (userId: string, provider: string): Promise<UserProviderKeyStore.StoredCredential> => {
      const row = (await mockStoredProviderCredentials(userId)).find(r => r.provider === provider);
      if (!row) return { state: 'not_connected', source: 'archon' };
      return 'cred' in row
        ? { state: 'usable', source: 'archon', credential: row.cred }
        : row.status;
    }
  ),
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

// Loaded after every module it reads is mocked. A fresh launch runs for real, but the default
// mock returns only once the run it detaches settles, so a test reads the executor's calls
// when `handleMessage` returns. `realLaunchRun` is taken before the mock replaces it.
const realLaunch = await import('../orchestrator/dispatch/launch');
export const realLaunchRun = realLaunch.launchRun;
export const settlingLaunchRun: typeof realLaunchRun = async (scope, launch) => {
  const runs = detachedRuns(scope.options?.onRunDetached);
  await realLaunchRun({ ...scope, options: { ...scope.options, ...runs } }, launch);
  await runs.settled();
};
export const mockLaunchRun = mock<typeof realLaunchRun>(settlingLaunchRun);
mock.module('../orchestrator/dispatch/launch', () => ({ ...realLaunch, launchRun: mockLaunchRun }));

type OnRunDetached = NonNullable<HandleMessageContext['onRunDetached']>;
/** Collects the runs a dispatch detaches, passing each on, so a test can await them all. */
export function detachedRuns(next?: OnRunDetached) {
  const runs: Promise<void>[] = [];
  return {
    onRunDetached: (run: Parameters<OnRunDetached>[0]) => {
      runs.push(run.settled);
      next?.(run);
    },
    settled: async () => void (await Promise.all(runs)),
  };
}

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
  capturedSourceOwnerCalls.length = 0;
  mockCreateWorkflowRun.mockClear();
  mockFailPreparedRun.mockReset();
  mockFailPreparedRun.mockResolvedValue({ failed: true });
  mockExecuteWorkflow.mockClear();
  mockLaunchRun.mockReset();
  mockLaunchRun.mockImplementation(settlingLaunchRun);
  mockListResumableRunsByParentConversation.mockClear();
  mockHydrateResumableRun.mockClear();
  mockInspectResumableRun.mockReset();
  mockInspectResumableRun.mockImplementation(() =>
    Promise.resolve({
      priorCompletedNodes: new Map([['n1', { output: 'v1' }]]),
      priorFailedNodes: new Map(),
      priorUsage: { costUsd: 0 },
    })
  );
  mockUpdateWorkflowRun.mockClear();
  mockUpdateWorkflowRun.mockImplementation(() => Promise.resolve());
  mockCancelWorkflowRun.mockClear();
  mockCancelResumableRunsForConversation.mockClear();
  mockResolveApprovalGate.mockClear();
  mockResolveApprovalGate.mockImplementation(() => Promise.resolve({ resolved: true }));
  mockHandleCommand.mockReset();
  mockHandleCommand.mockImplementation(realHandleCommand);
  mockParseCommand.mockClear();
  mockStartWorkflow.mockClear();
  mockGetOrCreateConversation.mockReset();
  mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
  mockGetCodebase.mockReset();
  mockGetCodebase.mockImplementation(() => Promise.resolve(null));
  mockValidateAndResolveIsolation.mockReset();
  mockValidateAndResolveIsolation.mockResolvedValue({
    status: 'none',
    cwd: '/test/cwd',
    env: null,
  });
  mockResolveWorkflowAdoption.mockClear();
  mockUpdateConversation.mockClear();
  mockResolveWorkflowSourceRoot.mockClear();
  mockResolveWorkflowSourceRoot.mockResolvedValue(undefined);
  mockDiscoverWorkflowsWithConfig.mockReset();
  mockDiscoverWorkflowsWithConfig.mockResolvedValue({
    workflows: [makeTestWorkflowWithSource({ name: 'test-workflow' })],
    errors: [],
  });
  mockStartRunLiveOwner.mockClear();
  mockWithRunLiveOwner.mockClear();
  mockCloseRunLiveOwner.mockClear();
}
