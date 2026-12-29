// @archon-test-isolated
import { unusedOperatorDeps } from '../test/operator-deps';
import { startOperatorDeps, type StartAnswer } from '../test/start-operator-deps';
import type { RunActor } from '../operations/run-authorization';
import type { ProviderRegistry } from '@archon/provider-contract';
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { MockPlatformAdapter } from '../test/mocks/platform';
import { createMockLogger } from '../test/mocks/logger';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import type { Conversation, Codebase, Session } from '../types';
import { ConversationNotFoundError } from '../types';
import type { IAgentProvider, ProviderCapabilities } from '@archon/providers/types';
import type * as Providers from '@archon/providers';
import type * as CodebaseDb from '../db/codebases';
import type * as ConversationDb from '../db/conversations';
import type * as SessionDb from '../db/sessions';
import type * as ConfigLoader from '../config/config-loader';
import type * as WorkflowDiscovery from '@archon/workflows/workflow-discovery';
import type * as WorkflowRouter from '@archon/workflows/router';
import type * as WorkflowSourceRoot from '../utils/workflow-source-root';
import type * as PromptBuilder from './prompt-builder';
import type * as TitleGenerator from '../services/title-generator';
import type * as WorkflowDb from '../db/workflows';

// ─── Mock setup (BEFORE importing module under test) ─────────────────────────

const operator: RunActor = { kind: 'operator' };

const mockLogger = createMockLogger();
const { getProjectStoragePaths, resolveProjectStorageKey } = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  getProjectStoragePaths,
  resolveProjectStorageKey,
  createLogger: mock(() => mockLogger),
  getArchonWorkspacesPath: mock(() => '/home/test/.archon/workspaces'),
  ensureArchonWorkspacesPath: mock(() => Promise.resolve('/home/test/.archon/workspaces')),
  getArchonHome: mock(() => '/home/test/.archon'),
  getCredentialKeyPath: mock(() => '/home/test/.archon/credential-key'),
  captureChatTurn: mock(() => undefined),
  captureCodebaseRegistered: mock(() => undefined),
}));

// DB mocks
const mockGetOrCreateConversation = mock<typeof ConversationDb.getOrCreateConversation>(() =>
  Promise.resolve({
    id: 'conv-123',
    platform_type: 'telegram',
    platform_conversation_id: 'chat-456',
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
  })
);
const mockGetConversationByPlatformId = mock<typeof ConversationDb.getConversationByPlatformId>(
  () => Promise.resolve(null)
);
const mockUpdateConversation = mock<typeof ConversationDb.updateConversation>(() =>
  Promise.resolve()
);
const mockTouchConversation = mock<typeof ConversationDb.touchConversation>(() =>
  Promise.resolve()
);

mock.module('../db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  getOrCreateConversation: mockGetOrCreateConversation,
  getConversationByPlatformId: mockGetConversationByPlatformId,
  updateConversation: mockUpdateConversation,
  selectConversationProject: mock(() => Promise.resolve()),
  touchConversation: mockTouchConversation,
}));

const mockGetCodebase = mock<typeof CodebaseDb.getCodebase>(() => Promise.resolve(null));
const mockListCodebaseClaims = mock<typeof CodebaseDb.listCodebaseClaims>(() =>
  Promise.resolve([])
);
const mockCreateCodebase = mock<typeof CodebaseDb.createCodebase>(() =>
  Promise.resolve({
    id: 'new-codebase-id',
    name: 'test-project',
    repository_url: 'https://github.com/user/repo',
    default_cwd: '/workspace/test-project',
    storage_key: null,
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  })
);
const mockUpdateCodebase = mock<typeof CodebaseDb.updateCodebase>(() => Promise.resolve());

const mockFindCodebaseByDefaultCwd = mock(async (_cwd: string): Promise<Codebase | null> => null);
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
  findCodebaseByDefaultCwd: (cwd: string) => mockFindCodebaseByDefaultCwd(cwd),
}));

const mockGetActiveSession = mock<typeof SessionDb.getActiveSession>(() => Promise.resolve(null));
const mockCreateSession = mock<typeof SessionDb.createSession>(() =>
  Promise.resolve({
    id: 'session-abc',
    conversation_id: 'conv-123',
    codebase_id: null,
    ai_assistant_type: 'claude',
    assistant_session_id: null,
    active: true,
    metadata: {},
    started_at: new Date(),
    ended_at: null,
    parent_session_id: null,
    transition_reason: null,
    ended_reason: null,
  })
);
const mockUpdateSession = mock<typeof SessionDb.updateSession>(() => Promise.resolve());
const mockDeactivateSession = mock<typeof SessionDb.deactivateSession>(() => Promise.resolve());
const mockTransitionSession = mock<typeof SessionDb.transitionSession>(
  async (conversationId, reason, data) => {
    const current = await mockGetActiveSession(conversationId);
    if (current) {
      await mockDeactivateSession(current.id, reason);
    }
    return mockCreateSession({
      conversation_id: conversationId,
      codebase_id: data.codebase_id,
      ai_assistant_type: data.ai_assistant_type,
      parent_session_id: current?.id,
      transition_reason: reason,
    });
  }
);

mock.module('../db/sessions', () => ({
  getActiveSession: mockGetActiveSession,
  createSession: mockCreateSession,
  updateSession: mockUpdateSession,
  deactivateSession: mockDeactivateSession,
  transitionSession: mockTransitionSession,
}));

// handleMessage persists the assistant reply for every non-web platform, and the
// fixture adapter reports 'mock'. Without this stub those calls reach the real
// lazy getDatabase() singleton on every test — and both call sites swallow the
// resulting error (addMessage into a .catch, getRecentWorkflowResultMessages into
// its own try/catch), so the I/O is invisible rather than red. #2982
mock.module('../db/messages', () => ({
  addMessage: mock(() => Promise.resolve()),
  listMessages: mock(() => Promise.resolve([])),
  getRecentWorkflowResultMessages: mock(() => Promise.resolve([])),
}));

// Same shape as the messages gap above: the chat path loads per-codebase env
// vars for any conversation carrying a codebase_id, and its failure lands in a
// `codebase_env_vars_load_failed` warn on the mocked logger. #2982
mock.module('../db/env-vars', () => ({
  getCodebaseEnvVars: mock(() => Promise.resolve({})),
}));

// Routing reads the real chat command table, and the real handler runs unless a
// test stubs a reply.
const realCommandHandler = await import('../handlers/command-handler');
const realHandleCommand = realCommandHandler.handleCommand;
const mockHandleCommand = mock(realHandleCommand);

mock.module('../handlers/command-handler', () => ({
  ...realCommandHandler,
  handleCommand: mockHandleCommand,
}));

// AI provider mock
const mockGetAgentProvider = mock<typeof Providers.getAgentProvider>(() => {
  throw new Error('Agent provider mock is not configured');
});
const providerCapabilities: ProviderCapabilities = {
  backgroundWork: 'unobserved' as const,
  sessionResume: true,
  mcp: true,
  hooks: true,
  skills: true,
  plugins: false,
  agents: true,
  toolRestrictions: true,
  structuredOutput: 'enforced',
  envInjection: true,
  costControl: true,
  costReporting: true,
  effortControl: true,
  fallbackModel: true,
  sandbox: true,
  settingSources: true,
  // Model the CLI transport for providers without in-process tools.
  nativeTools: false,
  containerExec: true,
  requiresAllPropertiesRequired: false,
};
const mockGetProviderCapabilities = mock<typeof Providers.getProviderCapabilities>(
  () => providerCapabilities
);

const providerRegistry: ProviderRegistry = {
  get: id => ({
    id,
    displayName: id,
    builtIn: true,
    capabilities: mockGetProviderCapabilities(id),
    parseConfig: raw => raw,
    credentials: { kind: 'static', specs: [], vendorFor: () => 'anthropic' },
  }),
  list: () => [],
};

// Vendor → env-var names, each in pi-ai's order: a read walks the list and a write
// targets the first name, so the mock says what the generated map says.
const mockPiEnvVars: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
};

const { processScopedProviderSettings } = await import(
  '../../../providers/src/maintained-descriptors'
);

mock.module('@archon/providers', () => ({
  processScopedProviderSettings,
  providerRegistry,
  getRegistration: () => ({
    parseConfig: (raw: Record<string, unknown>) => raw,
    credentials: { vendorFor: () => 'anthropic' },
  }),
  getAgentProvider: mockGetAgentProvider,
  getProviderCapabilities: mockGetProviderCapabilities,
  isRegisteredProvider: mock(() => true),
  getRegisteredProviders: mock(() => []),
  // credentials/delivery (#1955) imports these from '@archon/providers'.
  PI_PROVIDER_ENV_VARS: mockPiEnvVars,
  piEnvVarNames: (vendor: string): readonly string[] => mockPiEnvVars[vendor] ?? [],
  primaryPiEnvVar: (vendor: string): string | undefined => mockPiEnvVars[vendor]?.[0],
  PI_AMBIENT_VENDORS: ['amazon-bedrock', 'google-vertex'],
}));

// Workflow mocks
const mockDiscoverWorkflows = mock<typeof WorkflowDiscovery.discoverWorkflowsWithConfig>(() =>
  Promise.resolve({ workflows: [], errors: [] })
);
const mockResolveWorkflowName = mock<typeof WorkflowRouter.resolveWorkflowName>((name, workflows) =>
  workflows.find(w => w.name === name)
);

mock.module('../workflows/store-adapter', () => ({
  registeredGitHubAppAuth: () => null,
  createWorkflowDeps: mock(() => ({
    providers: providerRegistry,
    store: {
      getCodebaseEnvVars: async () => ({}),
      createWorkflowRun: async (
        data: Parameters<import('@archon/workflows/store').IWorkflowStore['createWorkflowRun']>[0]
      ): Promise<import('@archon/workflows/schemas/workflow-run').WorkflowRun> => ({
        id: data.id ?? 'run-1',
        workflow_name: data.workflow_name,
        status: 'pending',
        outcome: null,
        completed_outcome: null,
        origin: data.origin ?? null,
        conversation_id: data.origin?.conversationId ?? null,
        parent_conversation_id: data.origin?.parentConversationId ?? null,
        user_id: data.origin?.userId ?? null,
        codebase_id: data.codebase_id ?? null,
        user_message: data.user_message,
        metadata: data.metadata ?? {},
        active_phase_started_at: null,
        started_at: new Date(),
        completed_at: null,
        last_activity_at: null,
        working_path: null,
        parent_run_id: null,
        adopted_from_run_id: null,
        output_root: null,
        checkout_baseline: null,
        files_retired_at: null,
        item_id: null,
      }),
      updateWorkflowRun: async () => {},
      failWorkflowRun: async () => ({ failed: true }),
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
      listModels: async () => ({ state: 'unsupported' as const }),
    }),
    loadConfig: async () => ({ assistant: 'claude', assistants: { claude: {} }, commands: {} }),
  })),
}));

// Config mock
const baseConfig: Awaited<ReturnType<typeof ConfigLoader.loadConfig>> = {
  botName: 'Archon',
  assistant: 'claude',
  assistants: { claude: {}, codex: {} },
  streaming: { telegram: 'stream', discord: 'batch', slack: 'batch' },
  attentionNotices: [],
  concurrency: { maxConversations: 10 },
  workflows: {
    autoResumeOnQuotaReset: false,
  },
  commands: { autoLoad: true },
  defaults: { loadDefaultCommands: true, loadDefaultWorkflows: true },
};
const mockLoadConfig = mock<typeof ConfigLoader.loadConfig>(() => Promise.resolve(baseConfig));

mock.module('../config/config-loader', () => ({
  loadConfig: mockLoadConfig,
  loadRepoConfig: mock<typeof ConfigLoader.loadRepoConfig>(() => Promise.resolve({})),
}));

// Workflow source root: undefined = "read the cwd", the non-worktree behavior.
const mockResolveWorkflowSourceRoot = mock<typeof WorkflowSourceRoot.resolveWorkflowSourceRoot>(
  (_cwd: string) => Promise.resolve<string | undefined>(undefined)
);

mock.module('../utils/workflow-source-root', () => ({
  resolveWorkflowSourceRoot: mockResolveWorkflowSourceRoot,
}));

// Prompt builder mock
const mockBuildOrchestratorPrompt = mock<typeof PromptBuilder.buildOrchestratorPrompt>(
  () => 'You are the orchestrator agent.'
);
const mockBuildProjectScopedPrompt = mock<typeof PromptBuilder.buildProjectScopedPrompt>(
  async () => 'You are scoped to project X.'
);
const mockBuildOrchestratorSystemAppend = mock<typeof PromptBuilder.buildOrchestratorSystemAppend>(
  async () => 'orchestrator system append'
);

mock.module('./prompt-builder', () => ({
  buildOrchestratorPrompt: mockBuildOrchestratorPrompt,
  buildProjectScopedPrompt: mockBuildProjectScopedPrompt,
  buildOrchestratorSystemAppend: mockBuildOrchestratorSystemAppend,
}));

// Error/tool formatter mocks
mock.module('../utils/error-formatter', () => ({
  classifyAndFormatError: mock((err: Error) => `⚠️ Error: ${err.message}`),
}));

mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mockDiscoverWorkflows,
}));
mock.module('@archon/workflows/router', () => ({
  suggestWorkflowNames: mock<typeof WorkflowRouter.suggestWorkflowNames>(() => []),
  resolveWorkflowName: mockResolveWorkflowName,
}));
mock.module('@archon/workflows/utils/tool-formatter', () => ({
  formatToolCall: mock((toolName: string, _toolInput: unknown) => `🔧 ${toolName.toUpperCase()}`),
}));

// fs mock for existsSync
const mockExistsSync = mock<typeof import('fs').existsSync>(() => true);
const realFs = await import('node:fs');

mock.module('fs', () => ({
  // The real module first, so an export this mock does not name keeps its implementation.
  ...realFs,
  existsSync: mockExistsSync,
  // token-crypto.ts imports these from node:fs for the auto-provisioned credential
  // key. readFileSync returns a valid 64-hex key so getEncryptionKey() resolves
  // without any real disk write when the stored-credential path is exercised.
  readFileSync: mock(() => 'a'.repeat(64)),
  writeFileSync: mock(() => undefined),
  mkdirSync: mock(() => undefined),
  chmodSync: mock(() => undefined),
}));

// Title generator mock
const mockGenerateAndSetTitle = mock<typeof TitleGenerator.generateAndSetTitle>(() =>
  Promise.resolve()
);
mock.module('../services/title-generator', () => ({
  generateAndSetTitle: mockGenerateAndSetTitle,
}));
// No credential is stored: every chat turn and title runs on the provider's own login.
// chat-request.test.ts covers delivery of a chosen credential.
const credentialSelection = await import('../credentials/selection');
mock.module('../credentials/selection', () => ({
  ...credentialSelection,
  projectKeyOfCodebase: mock(async () => null),
  selectCredential: mock(async (vendor: string) => ({ state: 'native' as const, vendor })),
}));

// Workflow DB mock — dispatchOrchestratorWorkflow now consults listResumableRunsByParentConversation
// for all platforms (not just web), so this module must be stubbed even when these tests don't
// exercise the resume path. The default null return keeps execution on the "fresh run" branch.
mock.module('../db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  listResumableRunsByParentConversation: mock<
    typeof WorkflowDb.listResumableRunsByParentConversation
  >(() => Promise.resolve([])),
  getPausedWorkflowRun: mock<typeof WorkflowDb.getPausedWorkflowRun>(() => Promise.resolve(null)),
  updateWorkflowRun: mock<typeof WorkflowDb.updateWorkflowRun>(() => Promise.resolve()),
}));

// ─── Import module under test (AFTER all mocks) ─────────────────────────────

import { handleMessage } from './orchestrator-agent';

// ─── Test Fixtures ──────────────────────────────────────────────────────────

const mockConversation: Conversation = {
  id: 'conv-123',
  platform_type: 'telegram',
  platform_conversation_id: 'chat-456',
  ai_assistant_type: 'claude',
  codebase_id: null,
  cwd: null,
  isolation_env_id: null,
  title: null,
  hidden: false,
  deleted_at: null,
  last_activity_at: null,
  user_id: null,
  created_at: new Date(),
  updated_at: new Date(),
};

const mockConversationWithProject: Conversation = {
  ...mockConversation,
  codebase_id: 'codebase-789',
  cwd: '/workspace/project',
};

const mockCodebase: Codebase = {
  id: 'codebase-789',
  name: 'test-project',
  repository_url: 'https://github.com/user/repo',
  default_cwd: '/workspace/test-project',
  storage_key: null,
  default_branch: null,
  ai_assistant_type: 'claude',
  kind: 'repo',
  commands: {},
  created_at: new Date(),
  updated_at: new Date(),
};

const mockSession: Session = {
  id: 'session-abc',
  conversation_id: 'conv-123',
  codebase_id: null,
  ai_assistant_type: 'claude',
  assistant_session_id: 'claude-session-xyz',
  active: true,
  metadata: {},
  started_at: new Date(),
  ended_at: null,
  parent_session_id: null,
  transition_reason: null,
  ended_reason: null,
};

const mockClientSendQuery = mock<IAgentProvider['sendQuery']>(async function* () {
  yield { type: 'result', sessionId: 'session-id' };
});
const mockClient = {
  sendQuery: mockClientSendQuery,
  checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
  listModels: async () => ({ state: 'unsupported' as const }),
  getType: mock(() => 'claude'),
  getCapabilities: mock(() => providerCapabilities),
} satisfies IAgentProvider;

// ─── Helpers ────────────────────────────────────────────────────────────────

function clearAllMocks(): void {
  mockLogger.fatal.mockClear();
  mockLogger.error.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.info.mockClear();
  mockLogger.debug.mockClear();
  mockLogger.trace.mockClear();

  mockGetOrCreateConversation.mockClear();
  mockGetConversationByPlatformId.mockClear();
  mockUpdateConversation.mockClear();
  mockTouchConversation.mockClear();
  mockGetCodebase.mockClear();
  mockListCodebaseClaims.mockClear();
  mockCreateCodebase.mockClear();
  mockGetActiveSession.mockClear();
  mockCreateSession.mockClear();
  mockUpdateSession.mockClear();
  mockDeactivateSession.mockClear();
  mockTransitionSession.mockClear();
  mockHandleCommand.mockReset();
  mockHandleCommand.mockImplementation(realHandleCommand);
  mockGetAgentProvider.mockClear();
  mockGetProviderCapabilities.mockClear();
  mockDiscoverWorkflows.mockClear();
  mockResolveWorkflowName.mockClear();
  mockResolveWorkflowSourceRoot.mockClear();
  mockResolveWorkflowSourceRoot.mockImplementation(() => Promise.resolve(undefined));
  mockBuildOrchestratorPrompt.mockClear();
  mockBuildProjectScopedPrompt.mockClear();
  mockBuildOrchestratorSystemAppend.mockClear();
  mockLoadConfig.mockClear();
  mockExistsSync.mockClear();
  mockUpdateCodebase.mockClear();
  // Reset, not clear: a `mockImplementationOnce` that its test never reached
  // (because the handler returned early) would otherwise be consumed by the
  // next test and report a second, misleading failure.
  mockGenerateAndSetTitle.mockClear();
  mockClient.sendQuery.mockClear();
  mockClient.getType.mockClear();
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('orchestrator-agent handleMessage', () => {
  let platform: MockPlatformAdapter;

  beforeEach(() => {
    clearAllMocks();
    platform = new MockPlatformAdapter();

    // Default mocks
    mockGetOrCreateConversation.mockResolvedValue(mockConversation);
    mockListCodebaseClaims.mockResolvedValue([]);
    mockGetActiveSession.mockResolvedValue(null);
    mockCreateSession.mockResolvedValue(mockSession);
    mockTransitionSession.mockResolvedValue(mockSession);
    mockGetAgentProvider.mockReturnValue(mockClient);
    mockGetProviderCapabilities.mockReturnValue(providerCapabilities);
    mockDiscoverWorkflows.mockResolvedValue({ workflows: [], errors: [] });
  });

  // ─── Slash Commands ─────────────────────────────────────────────────────

  describe('slash commands', () => {
    test('delegates /status to command handler', async () => {
      mockHandleCommand.mockResolvedValue({
        message: 'Status info',
        modified: false,
        success: true,
      });

      await handleMessage(platform, 'chat-456', '/status', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockHandleCommand).toHaveBeenCalled();
      expect(platform.sendMessage).toHaveBeenCalledWith('chat-456', 'Status info');
      expect(mockGetAgentProvider).not.toHaveBeenCalled();
    });

    test('uses CommandResult workflow definition without rediscovery for /workflow run', async () => {
      const workflowDefinition = makeTestResolvedWorkflow({
        name: 'test-workflow',
        description: 'A test workflow',
      });
      mockGetOrCreateConversation.mockResolvedValue(mockConversationWithProject);
      mockGetCodebase.mockResolvedValue(mockCodebase);
      mockHandleCommand.mockResolvedValue({
        workflow: { kind: 'start', definition: workflowDefinition, args: 'payload' },
      });

      const start = startOperatorDeps(mockCodebase, mockConversationWithProject);
      await handleMessage(platform, 'chat-456', '/workflow run test-workflow payload', {
        operatorDeps: start.deps,
        actor: operator,
      });

      expect(mockDiscoverWorkflows).not.toHaveBeenCalled();
      expect(start.written[0]?.bindings[0]?.launch.workflowName).toBe('test-workflow');
    });

    // #7908: the table's answer is the first and only status line a chat start gets.
    describe('/workflow run says only what the table answered', () => {
      async function runInChat(answer?: StartAnswer): Promise<{
        onRunStarted: ReturnType<typeof mock>;
        runId: string;
      }> {
        mockGetOrCreateConversation.mockResolvedValue(mockConversationWithProject);
        mockGetCodebase.mockResolvedValue(mockCodebase);
        mockHandleCommand.mockResolvedValue({
          workflow: {
            kind: 'start',
            definition: makeTestResolvedWorkflow({ name: 'test-workflow' }),
            args: '',
          },
        });
        const start = startOperatorDeps(mockCodebase, mockConversationWithProject, answer);
        const onRunStarted = mock(() => undefined);
        await handleMessage(platform, 'chat-456', '/workflow run test-workflow', {
          operatorDeps: start.deps,
          actor: operator,
          onRunStarted,
        });
        return { onRunStarted, runId: start.runId };
      }

      test('a refused start shows only the refusal', async () => {
        const { onRunStarted } = await runInChat({
          status: 'refused',
          refusal: { reason: 'checkout_busy' },
        });

        expect(platform.sendMessage).toHaveBeenCalledTimes(1);
        const text = String(platform.sendMessage.mock.calls[0]?.[1]);
        expect(text.startsWith('The start of **test-workflow** was refused')).toBe(true);
        expect(onRunStarted).not.toHaveBeenCalled();
      });

      test('a refused start hides server paths on public threads and keeps them on private threads', async () => {
        const problem = 'Cannot create worktree at /srv/secret/wt: path exists';
        await runInChat({
          status: 'refused',
          refusal: { reason: 'launch_preparation_failed', problem },
        });
        expect(String(platform.sendMessage.mock.calls[0]?.[1])).toContain('/srv/secret/wt');

        platform.sendMessage.mockClear();
        Object.assign(platform, {
          capabilities: { messagePersistence: 'core', publicThreads: true },
        });
        await runInChat({
          status: 'refused',
          refusal: { reason: 'launch_preparation_failed', problem },
        });
        const publicText = String(platform.sendMessage.mock.calls[0]?.[1]);
        expect(publicText).not.toContain('/srv/secret/wt');
        expect(publicText).toContain('archon trigger inspect');

        platform.sendMessage.mockClear();
        await runInChat({
          status: 'refused',
          refusal: {
            reason: 'launch_preparation_failed',
            problem,
            publicCause: 'path_exists',
          },
        });
        const occupiedText = String(platform.sendMessage.mock.calls[0]?.[1]);
        expect(occupiedText).not.toContain('/srv/secret/wt');
        expect(occupiedText).toContain('already occupies the worktree path');
        expect(occupiedText).toContain('move or remove it, then retry');
        expect(occupiedText).toContain('archon trigger inspect');
      });

      test('an admitted start sends nothing itself and hands the run to the host to announce', async () => {
        const { onRunStarted, runId } = await runInChat();

        expect(platform.sendMessage).not.toHaveBeenCalled();
        expect(onRunStarted).toHaveBeenCalledTimes(1);
        expect(onRunStarted.mock.calls[0]?.[0]).toMatchObject({ runId });
      });
    });

    test('routes every in-conversation chat command to the command handler, not the agent', async () => {
      const commands = realCommandHandler.CHAT_COMMANDS.filter(c => c.phase === 'conversation');
      expect(commands.map(c => c.name)).toContain('commands');
      mockHandleCommand.mockResolvedValue({ success: true, message: 'handled' });

      for (const { name } of commands) {
        mockHandleCommand.mockClear();
        await handleMessage(platform, 'chat-456', `/${name}`, {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(mockHandleCommand).toHaveBeenCalledWith(
          expect.anything(),
          `/${name}`,
          operator,
          platform
        );
      }
      expect(mockGetAgentProvider).not.toHaveBeenCalled();
    });

    test('runs /detach-project before any conversation row is created', async () => {
      await handleMessage(platform, 'chat-456', '/detach-project "my-app"', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
      expect(mockHandleCommand).not.toHaveBeenCalled();
      expect(platform.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockGetAgentProvider).not.toHaveBeenCalled();
    });

    test('non-deterministic commands go to AI orchestrator', async () => {
      // /unknown-command should NOT be routed to command handler
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'I can help with that.' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', '/unknown-command', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockHandleCommand).not.toHaveBeenCalled();
      // Should go through AI path
      expect(mockClient.sendQuery).toHaveBeenCalled();
    });
  });

  // ─── Regular Messages (AI Orchestrator Path) ───────────────────────────

  describe('AI orchestrator path', () => {
    test('calls touchConversation for activity tracking', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockTouchConversation).toHaveBeenCalledWith('conv-123');
    });
  });

  // ─── Session Management ────────────────────────────────────────────────

  describe('session management', () => {
    test('creates new session when none exists', async () => {
      mockGetActiveSession.mockResolvedValue(null);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockTransitionSession).toHaveBeenCalledWith('conv-123', 'first-message', {
        ai_assistant_type: 'claude',
      });
    });

    test('reuses existing session', async () => {
      mockGetActiveSession.mockResolvedValue(mockSession);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'new-ai-session' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockTransitionSession).not.toHaveBeenCalled();
      // Should pass existing assistant_session_id to AI provider
      expect(mockClient.sendQuery).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'claude-session-xyz',
        expect.any(Object)
      );
    });

    test('persists new AI session ID', async () => {
      mockGetActiveSession.mockResolvedValue(mockSession);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'new-ai-session-456' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockUpdateSession).toHaveBeenCalledWith('session-abc', 'new-ai-session-456');
    });
  });

  // ─── settingSources forwarding ────────────────────────────────────────

  describe('assistantConfig forwarding', () => {
    test('passes assistantConfig with settingSources for claude', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        ...baseConfig,
        assistants: { claude: { settingSources: ['project', 'user'] }, codex: {} },
      });

      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockClient.sendQuery).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.anything(),
        expect.objectContaining({
          assistantConfig: expect.objectContaining({ settingSources: ['project', 'user'] }),
        })
      );
    });

    test('passes codex assistantConfig for codex assistant', async () => {
      const codexConversation: Conversation = {
        ...mockConversation,
        ai_assistant_type: 'codex',
      };
      mockGetOrCreateConversation.mockResolvedValueOnce(codexConversation);
      mockLoadConfig.mockResolvedValueOnce({
        ...baseConfig,
        assistant: 'codex',
        assistants: { claude: { settingSources: ['project', 'user'] }, codex: {} },
      });

      const codexSendQuery = mock<IAgentProvider['sendQuery']>(async function* () {
        yield { type: 'result', sessionId: 'codex-session' };
      });
      const codexClient = {
        sendQuery: codexSendQuery,
        checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
        listModels: async () => ({ state: 'unsupported' as const }),
        getType: () => 'codex',
        getCapabilities: () => providerCapabilities,
      } satisfies IAgentProvider;
      mockGetAgentProvider.mockReturnValueOnce(codexClient);

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // Should pass codex assistantConfig, not claude's
      const callArgs = codexClient.sendQuery.mock.calls[0];
      const requestOptions = callArgs?.[3];
      expect(requestOptions).toBeDefined();
      expect(requestOptions).not.toHaveProperty('settingSources');
      expect(requestOptions?.assistantConfig).toBeDefined();
    });

    test('uses repo tiers for direct chat and title generation', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        ...baseConfig,
        tiers: {
          large: { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
          small: { provider: 'claude', model: 'haiku' },
        },
      });

      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockGetAgentProvider).toHaveBeenCalledWith('codex');
      expect(mockClient.sendQuery).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.anything(),
        expect.objectContaining({
          model: 'gpt-5.5',
          // #2556: a tier's `effort` goes on the one nodeConfig channel for
          // every provider; Codex translates it to modelReasoningEffort itself.
          nodeConfig: expect.objectContaining({ effort: 'high' }),
        })
      );
      expect(mockGenerateAndSetTitle).toHaveBeenCalledWith(
        'conv-123',
        'hello',
        'claude',
        expect.any(String),
        undefined,
        expect.objectContaining({ model: 'haiku' })
      );
    });
  });

  // ─── Streaming Mode ────────────────────────────────────────────────────

  describe('stream mode', () => {
    beforeEach(() => {
      platform.getStreamingMode.mockReturnValue('stream');
    });

    test('streams assistant messages immediately', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'First chunk' };
        yield { type: 'agent_message_chunk', text: 'Second chunk' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'help', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledWith('chat-456', 'First chunk');
      expect(platform.sendMessage).toHaveBeenCalledWith('chat-456', 'Second chunk');
    });

    test('formats a titled tool call by its name, not its title (#3575 regression)', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield {
          type: 'tool_call',
          toolCallId: 'call-2',
          name: 'Bash',
          title: 'ls -la',
          rawInput: { command: 'ls -la' },
        };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'list files', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // The formatter mock uppercases whatever it receives as the tool name: the title must
      // not reach that argument, or the command shows up uppercased in chat.
      expect(platform.sendMessage).toHaveBeenCalledWith('chat-456', '🔧 BASH', {
        category: 'tool_call_formatted',
      });
      expect(platform.sendMessage).not.toHaveBeenCalledWith('chat-456', '🔧 LS -LA', {
        category: 'tool_call_formatted',
      });
    });
  });

  // ─── Batch Mode ────────────────────────────────────────────────────────

  describe('batch mode', () => {
    beforeEach(() => {
      platform.getStreamingMode.mockReturnValue('batch');
    });

    test('accumulates messages and sends final clean response', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'Part 1' };
        yield { type: 'agent_message_chunk', text: 'Part 2\n\nFinal summary' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'help', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // Batch mode should send ONE combined message
      expect(platform.sendMessage).toHaveBeenCalledTimes(1);
      const sentMessage = platform.sendMessage.mock.calls[0][1] as string;
      expect(sentMessage).toContain('Part 1');
      expect(sentMessage).toContain('Final summary');
    });

    test('leaves tool calls out of the batch response by their event type, not their text', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield {
          type: 'tool_call',
          toolCallId: 'call-1',
          name: 'Bash',
          rawInput: { command: 'npm test' },
        };
        yield { type: 'agent_message_chunk', text: '🔍 Findings\n\nClean summary here' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'run tests', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledTimes(1);
      expect(platform.sendMessage.mock.calls[0][1]).toBe('🔍 Findings\n\nClean summary here');
    });

    test('sends nothing when AI returns empty response', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── Workflow Discovery ────────────────────────────────────────────────

  describe('workflow discovery', () => {
    test('discovers repo workflows from the authoring root, not the worktree', async () => {
      // The old behavior copied the canonical repo's `.archon` INTO the worktree and then
      // discovered from the worktree. Reading the authoring root directly finds the same
      // workflows and writes nothing into the target.
      mockGetOrCreateConversation.mockResolvedValue(mockConversationWithProject);
      mockGetCodebase.mockResolvedValue(mockCodebase);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'Response' };
        yield { type: 'result', sessionId: 'session-id' };
      });
      mockResolveWorkflowSourceRoot.mockImplementation(() =>
        Promise.resolve('/workspace/canonical')
      );

      const seenRoots: (string | undefined)[] = [];
      mockDiscoverWorkflows.mockImplementation(async (cwd, _loadConfig, roots) => {
        if (cwd === '/workspace/project') seenRoots.push(roots?.project ?? undefined);
        return { workflows: [], errors: [] };
      });

      await handleMessage(platform, 'chat-456', 'help', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockResolveWorkflowSourceRoot).toHaveBeenCalledWith('/workspace/project');
      // Discovery is pointed at the canonical repo's source, not the worktree's.
      expect(seenRoots).toEqual(['/workspace/canonical']);
    });

    test('handles workflow discovery failure gracefully', async () => {
      mockDiscoverWorkflows.mockRejectedValue(new Error('No .archon/workflows directory'));
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'I can still help!' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      // Should not throw
      await handleMessage(platform, 'chat-456', 'help me', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // AI should still be called, just without workflows
      expect(mockClient.sendQuery).toHaveBeenCalled();
    });
  });

  // ─── Error Handling ────────────────────────────────────────────────────

  describe('error handling', () => {
    test('sends classified error message on failure', async () => {
      mockGetOrCreateConversation.mockRejectedValue(new Error('Database error'));

      expect(
        await handleMessage(platform, 'chat-456', 'hello', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        })
      ).toBe('failed');

      expect(platform.sendMessage).toHaveBeenCalledWith('chat-456', '⚠️ Error: Database error');
    });

    test('handles error during error notification gracefully', async () => {
      mockGetOrCreateConversation.mockRejectedValue(new Error('DB error'));
      platform.sendMessage.mockRejectedValueOnce(new Error('Send failed'));

      // Should not throw
      await handleMessage(platform, 'chat-456', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockLogger.error).toHaveBeenCalled();
    });
  });

  // ─── Thread Context Inheritance ────────────────────────────────────────

  describe('thread context inheritance', () => {
    const threadConversation: Conversation = {
      ...mockConversation,
      id: 'conv-thread',
      platform_type: 'discord',
      platform_conversation_id: 'thread-123',
      ai_assistant_type: 'claude',
      codebase_id: null,
      cwd: null,
      isolation_env_id: null,
      last_activity_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const parentConversation: Conversation = {
      ...mockConversation,
      id: 'conv-parent',
      platform_type: 'discord',
      platform_conversation_id: 'channel-456',
      ai_assistant_type: 'claude',
      codebase_id: 'codebase-789',
      cwd: '/workspace/project',
      isolation_env_id: null,
      last_activity_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const inheritedConversation: Conversation = {
      ...threadConversation,
      codebase_id: 'codebase-789',
      cwd: '/workspace/project',
    };

    test('inherits codebase_id and cwd from parent when thread has no codebase', async () => {
      mockGetOrCreateConversation
        .mockResolvedValueOnce(threadConversation)
        .mockResolvedValueOnce(inheritedConversation);
      mockGetConversationByPlatformId.mockResolvedValueOnce(parentConversation);
      mockGetCodebase.mockResolvedValue(mockCodebase);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'thread-123', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        parentConversationId: 'channel-456',
      });

      expect(mockGetConversationByPlatformId).toHaveBeenCalledWith('mock', 'channel-456');
      expect(mockUpdateConversation).toHaveBeenCalledWith('conv-thread', {
        codebase_id: 'codebase-789',
        cwd: '/workspace/project',
      });
    });

    test('does NOT inherit when thread already has codebase_id', async () => {
      const threadWithCodebase: Conversation = {
        ...threadConversation,
        codebase_id: 'existing-codebase',
        cwd: '/other/path',
      };
      mockGetOrCreateConversation.mockResolvedValue(threadWithCodebase);
      mockGetCodebase.mockResolvedValue(mockCodebase);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'thread-123', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        parentConversationId: 'channel-456',
      });

      expect(mockGetConversationByPlatformId).not.toHaveBeenCalled();
    });

    test('handles missing parent gracefully', async () => {
      mockGetOrCreateConversation.mockResolvedValue(threadConversation);
      mockGetConversationByPlatformId.mockResolvedValueOnce(null);
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'thread-123', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        parentConversationId: 'channel-456',
      });

      expect(mockGetConversationByPlatformId).toHaveBeenCalledWith('mock', 'channel-456');
      expect(mockUpdateConversation).not.toHaveBeenCalled();
    });

    test('handles ConversationNotFoundError during update gracefully', async () => {
      mockGetOrCreateConversation.mockResolvedValue(threadConversation);
      mockGetConversationByPlatformId.mockResolvedValueOnce(parentConversation);
      mockUpdateConversation.mockRejectedValueOnce(new ConversationNotFoundError('conv-thread'));
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'thread-123', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        parentConversationId: 'channel-456',
      });

      expect(mockLogger.warn).toHaveBeenCalled();
      expect(mockClient.sendQuery).toHaveBeenCalled();
    });
  });

  // ─── Prompt Construction ───────────────────────────────────────────────

  describe('prompt construction', () => {
    test('includes issueContext in prompt', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'On it' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'fix this', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        issueContext: 'Issue #42: "Login bug"\nLabels: bug',
      });

      const prompt = mockClient.sendQuery.mock.calls[0][0] as string;
      expect(prompt).toContain('Issue #42');
      expect(prompt).toContain('Additional Context');
    });

    test('includes threadContext in prompt', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'On it' };
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'continue', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        threadContext: 'Previous: user said hello\nAssistant: Hi there!',
      });

      const prompt = mockClient.sendQuery.mock.calls[0][0] as string;
      expect(prompt).toContain('Thread Context');
      expect(prompt).toContain('Previous: user said hello');
    });
  });

  // ─── Title Generation ──────────────────────────────────────────────────

  describe('title generation', () => {
    test('triggers title generation for untitled conversation with regular message', async () => {
      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'Hello world', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockGenerateAndSetTitle).toHaveBeenCalledTimes(1);
      expect(mockGenerateAndSetTitle).toHaveBeenCalledWith(
        'conv-123',
        'Hello world',
        'claude',
        '/home/test/.archon/workspaces',
        undefined,
        expect.objectContaining({
          model: 'haiku',
          assistantConfig: {},
        })
      );
    });

    test('does NOT trigger title generation for slash commands', async () => {
      mockHandleCommand.mockResolvedValue({
        message: 'Status info',
        modified: false,
        success: true,
      });

      await handleMessage(platform, 'chat-456', '/status', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
    });

    test('does NOT trigger title generation for already-titled conversations', async () => {
      mockGetOrCreateConversation.mockResolvedValue({
        ...mockConversation,
        title: 'Existing Title',
      });

      mockClient.sendQuery.mockImplementation(async function* () {
        yield { type: 'result', sessionId: 'session-id' };
      });

      await handleMessage(platform, 'chat-456', 'Hello world', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
    });
  });
});
