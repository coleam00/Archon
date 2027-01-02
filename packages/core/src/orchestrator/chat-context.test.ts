// @archon-test-isolated
/** Shared mocks for discovery and chat integration live in `../test/orchestrator-agent-harness`. */
import { unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import {
  DEFAULT_PROVIDER_CAPS,
  makeCodebase,
  makeCodebaseForSync,
  makeConfig,
  makeConversation,
  makePlatform,
  mockDiscoverWorkflowsWithConfig,
  mockEnsureArchonWorkspacesPath,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetConversationByPlatformId,
  mockGetDefaultRemote,
  mockGetOrCreateConversation,
  mockGetRecentWorkflowResultMessages,
  mockListCodebaseClaims,
  mockLoadConfig,
  mockLoadRepoConfig,
  mockLogger,
  mockResolveWorkflowSourceRoot,
  mockSendQuery,
  mockSyncWorkspace,
  mockUpdateConversation,
  operator,
  resetDispatchMocks,
} from '../test/orchestrator-agent-harness';
import { ConversationNotFoundError } from '../types';
import { handleMessage } from './orchestrator-agent';
import { discoverAllWorkflows } from './chat-context';
import { buildOrchestratorSystemAppend, formatWorkflowContextSection } from './prompt-builder';
import { loggedText } from '../test/mocks/logger';

// ─── discoverAllWorkflows — remote sync ───────────────────────────────────────

describe('discoverAllWorkflows — remote sync', () => {
  beforeEach(() => {
    mockSyncWorkspace.mockClear();
    mockGetDefaultRemote.mockClear();
    mockGetDefaultRemote.mockImplementation(() => Promise.resolve('origin'));
    mockLoadRepoConfig.mockClear();
    mockLoadRepoConfig.mockImplementation(() => Promise.resolve({}));
    mockGetOrCreateConversation.mockReset();
    mockGetCodebase.mockReset();
    mockListCodebaseClaims.mockReset();
    mockSendQuery.mockClear();
    mockGetCodebaseEnvVars.mockReset();
    mockLoadConfig.mockReset();
    mockEnsureArchonWorkspacesPath.mockClear();
    // Reset mocks between tests in this suite and restore safe defaults
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockGetCodebaseEnvVars.mockImplementation(() => Promise.resolve({}));
    mockLoadConfig.mockImplementation(() =>
      Promise.resolve(
        makeConfig({
          assistants: { claude: {}, codex: {} },
          envVars: {},
        })
      )
    );
  });

  test('calls syncWorkspace with codebase.default_cwd when conversation has codebase_id', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // Non-destructive default sync (#1864): no explicit reset mode, only the
    // resolved remote rides in the options.
    expect(mockSyncWorkspace).toHaveBeenCalledWith('/repos/test-repo', undefined, {
      remote: 'origin',
    });
    // cwd resolution behavior — scoped chat runs the provider in the repo's
    // default_cwd (not the workspaces root) and skips ensureArchonWorkspacesPath
    // — is covered by the 'provider cwd resolution' describe block (issue #1179).
  });

  test('syncs a managed clone in the default fast-forward mode', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = {
      ...makeCodebaseForSync(),
      default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
    };
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).toHaveBeenCalledWith(
      '/home/test/.archon/workspaces/owner/repo/source',
      undefined,
      { remote: 'origin' }
    );
  });

  test('passes stored default_branch when present', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = { ...makeCodebaseForSync(), default_branch: 'develop' };
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).toHaveBeenCalledWith('/repos/test-repo', 'develop', {
      remote: 'origin',
    });
  });

  test('passes configured worktree.remote through to syncWorkspace', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockLoadRepoConfig.mockResolvedValueOnce({ worktree: { remote: 'mar' } });

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).toHaveBeenCalledWith(
      '/repos/test-repo',
      undefined,
      expect.objectContaining({ remote: 'mar' })
    );
    // Explicit config wins — auto-detection must not run
    expect(mockGetDefaultRemote).not.toHaveBeenCalled();
  });

  test('auto-detects the remote when worktree.remote is not configured', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockGetDefaultRemote.mockResolvedValueOnce('upstream');

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).toHaveBeenCalledWith(
      '/repos/test-repo',
      undefined,
      expect.objectContaining({ remote: 'upstream' })
    );
  });

  test('proceeds without throwing when syncWorkspace rejects', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockSyncWorkspace.mockRejectedValueOnce(new Error('Network timeout'));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSyncWorkspace).toHaveBeenCalledWith('/repos/test-repo', undefined, {
      remote: 'origin',
    });
    // Non-fatal: the turn still reaches the agent.
    expect(mockSendQuery).toHaveBeenCalled();
  });

  test('does not call syncWorkspace when conversation has no codebase_id', async () => {
    const conversation = makeConversation({ codebase_id: null });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-2', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).not.toHaveBeenCalled();
  });

  test('does not call syncWorkspace for a folder project (no Archon-managed sync)', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = { ...makeCodebaseForSync(), kind: 'folder' as const, repository_url: null };
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Summarize the folder structure.', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSyncWorkspace).not.toHaveBeenCalled();
  });

  test('passes merged repo and DB env vars to provider for codebase-scoped chat', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockGetCodebaseEnvVars.mockResolvedValueOnce({ DB_SECRET: 'db-value' });
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        assistants: { claude: {}, codex: {} },
        envVars: { FILE_SECRET: 'file-value' },
      })
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).toHaveBeenCalled();
    const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
    expect(requestOptions.env).toMatchObject({
      FILE_SECRET: 'file-value',
      DB_SECRET: 'db-value',
    });
  });

  test('does not load codebase env vars when conversation has no codebase_id', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeConversation()));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockGetCodebaseEnvVars).not.toHaveBeenCalled();
  });

  test('falls back to config env when codebase env loading fails', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockGetCodebaseEnvVars.mockRejectedValueOnce(new Error('db unavailable'));
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        assistants: { claude: {}, codex: {} },
        envVars: { FILE_SECRET: 'file-value' },
      })
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'codebase-1' }),
      'codebase_env_vars_load_failed'
    );
    const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
    expect(requestOptions.env).toMatchObject({
      FILE_SECRET: 'file-value',
    });
  });

  test.each(['stub-plugin', 'claude'])(
    'sends the orchestrator instructions as appendSystemPrompt to %s',
    async provider => {
      mockGetOrCreateConversation.mockReturnValueOnce(
        Promise.resolve(makeConversation({ ai_assistant_type: provider }))
      );
      mockLoadConfig.mockResolvedValueOnce(
        makeConfig({
          tiers: {
            small: { provider, model: 'small-model' },
            large: { provider, model: 'large-model' },
          },
        })
      );

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'Hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockSendQuery).toHaveBeenCalled();
      const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
      expect(requestOptions.appendSystemPrompt).toBe('orchestrator system append');
      expect(requestOptions).not.toHaveProperty('systemPrompt');
    }
  );

  test("tells the prompt how the platform's user chooses the project", async () => {
    await handleMessage({ ...makePlatform(), projectChoice: 'Use --project.' }, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(Array),
      expect.any(Array),
      expect.any(String),
      expect.objectContaining({ projectChoice: 'Use --project.' })
    );
  });

  test('selects CLI guidance without native tools for a scoped non-native-tool provider', async () => {
    const providers = await import('@archon/providers');
    const capsMock = providers.getProviderCapabilities as ReturnType<typeof mock>;
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: false });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ ai_assistant_type: 'codex', codebase_id: 'codebase-1' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    try {
      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'Hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
      expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
        expect.objectContaining({ codebase_id: 'codebase-1' }),
        [codebase],
        expect.any(Array),
        'cli',
        { member: false, mayAdmin: true }
      );
      // Providers without native tools get NO in-process tool — bash CLI only.
      expect(requestOptions.nativeTools).toBeUndefined();
    } finally {
      capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
    }
  });

  test('selects native guidance and injects native tools for a scoped native-tool provider', async () => {
    const providers = await import('@archon/providers');
    const capsMock = providers.getProviderCapabilities as ReturnType<typeof mock>;
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ ai_assistant_type: 'claude', codebase_id: 'codebase-1' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    try {
      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'Hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
      expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
        expect.objectContaining({ codebase_id: 'codebase-1' }),
        [codebase],
        expect.any(Array),
        'tools',
        { member: false, mayAdmin: true }
      );
      // Native-tool provider gets the typed chat tools instead.
      expect(Array.isArray(requestOptions.nativeTools)).toBe(true);
    } finally {
      capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
    }
  });
});

// ─── discoverAllWorkflows — merge with WorkflowWithSource ────────────────────

describe('discoverAllWorkflows — merge repo workflows over global', () => {
  beforeEach(() => {
    mockSyncWorkspace.mockClear();
    mockGetOrCreateConversation.mockReset();
    mockGetCodebase.mockReset();
    mockListCodebaseClaims.mockReset();
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockLogger.warn.mockClear();

    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
  });

  test('repo-specific workflows override global workflows by name without changing their order', async () => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    mockGetCodebase.mockResolvedValueOnce(makeCodebaseForSync());
    const globalOnly = makeTestWorkflowWithSource({ name: 'global-only' });
    const globalAssist = makeTestWorkflowWithSource({
      name: 'assist',
      description: 'Global assist',
    });
    const repoAssist = makeTestWorkflowWithSource(
      { name: 'assist', description: 'Repo assist' },
      'project'
    );
    const repoOnly = makeTestWorkflowWithSource({ name: 'repo-only' }, 'project');
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [globalAssist, globalOnly],
      errors: [],
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [repoAssist, repoOnly],
      errors: [],
    });

    const result = await discoverAllWorkflows(conversation);

    expect(result.workflows).toEqual([repoAssist, globalOnly, repoOnly]);
    expect(mockDiscoverWorkflowsWithConfig).toHaveBeenCalledTimes(2);
  });

  test('a repository config that fails to load fails the turn instead of listing no repo workflows', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ codebase_id: 'codebase-1' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebaseForSync()));
    const configError = new Error(
      "Invalid model binding config in '/repos/test-repo/.archon/config.yaml': tiers.medium.thinking"
    );
    mockLoadConfig.mockRejectedValueOnce(configError);
    mockSendQuery.mockClear();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What is the latest commit?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('tiers.medium.thinking')
    );
  });
});

// ─── handleMessage — workflow context injection ───────────────────────────────

describe('handleMessage — workflow context injection', () => {
  beforeEach(() => {
    mockGetRecentWorkflowResultMessages.mockClear();
    mockSendQuery.mockClear();
    (formatWorkflowContextSection as ReturnType<typeof mock>).mockClear();
    mockGetOrCreateConversation.mockReset();
    mockListCodebaseClaims.mockReset();
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockLogger.warn.mockClear();

    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    mockGetRecentWorkflowResultMessages.mockImplementation(() => Promise.resolve([]));
  });

  test('calls getRecentWorkflowResultMessages for the conversation', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'What happened?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockGetRecentWorkflowResultMessages).toHaveBeenCalledWith('conv-1-db', 3);
  });

  test('handles malformed metadata JSON without throwing', async () => {
    const badRow = {
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'assistant' as const,
      content: 'Summary.',
      // Bun's parse error quotes the unexpected token, so a logged SyntaxError would carry it.
      metadata: '{"workflowResult": leakmarker}',
      user_id: null,
      created_at: '2026-01-01T00:00:00Z',
    };
    mockGetRecentWorkflowResultMessages.mockResolvedValueOnce([badRow]);
    mockLogger.warn.mockClear();
    const platform = makePlatform();

    await handleMessage(platform, 'conv-1', 'What did the workflow do?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockLogger.warn).toHaveBeenCalledWith({ messageId: 'msg-1' }, 'db.metadata_not_object');
    expect(
      loggedText(
        mockLogger.fatal,
        mockLogger.error,
        mockLogger.warn,
        mockLogger.info,
        mockLogger.debug,
        mockLogger.trace
      )
    ).not.toContain('leakmarker');
    // The row still reaches the agent.
    expect(formatWorkflowContextSection).toHaveBeenCalledWith([
      expect.objectContaining({ summary: 'Summary.' }),
    ]);
    expect(mockSendQuery).toHaveBeenCalled();
  });

  test('handles metadata with missing workflowResult key gracefully', async () => {
    const rowNoWorkflowResult = {
      id: 'msg-2',
      conversation_id: 'conv-1',
      role: 'assistant' as const,
      content: 'Summary.',
      metadata: '{"someOtherKey":"value"}',
      user_id: null,
      created_at: '2026-01-01T00:00:00Z',
    };
    mockGetRecentWorkflowResultMessages.mockResolvedValueOnce([rowNoWorkflowResult]);
    const platform = makePlatform();

    await handleMessage(platform, 'conv-1', 'Follow-up', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(formatWorkflowContextSection).toHaveBeenCalledWith([
      expect.objectContaining({ summary: 'Summary.' }),
    ]);
    expect(mockSendQuery).toHaveBeenCalled();
  });

  test('continues without workflow context when outer fetch throws', async () => {
    mockGetRecentWorkflowResultMessages.mockRejectedValueOnce(new Error('unexpected'));
    const platform = makePlatform();

    // Non-critical path — must not block message handling
    await handleMessage(platform, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).toHaveBeenCalled();
  });
});

// ─── Thread context inheritance ─────────────────────────────────────────────

describe('thread context inheritance', () => {
  const thread = makeConversation({ id: 'thread-db', platform_conversation_id: 'thread-1' });
  const project = { codebase_id: 'codebase-1', cwd: '/worktrees/feature' };
  const parent = makeConversation({
    id: 'channel-db',
    platform_conversation_id: 'channel-1',
    ...project,
  });

  beforeEach(() => {
    resetDispatchMocks();
    mockGetOrCreateConversation.mockResolvedValue(thread);
    mockGetConversationByPlatformId.mockReset();
    mockGetConversationByPlatformId.mockResolvedValue(parent);
    mockSendQuery.mockClear();
  });

  const sendInThread = () =>
    handleMessage(makePlatform(), 'thread-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      parentConversationId: 'channel-1',
    });

  test("a thread without a project takes over its parent's project and runs in its folder", async () => {
    mockListCodebaseClaims.mockResolvedValueOnce([makeCodebase()]);
    mockGetOrCreateConversation
      .mockResolvedValueOnce(thread)
      .mockResolvedValueOnce({ ...thread, ...project });

    await sendInThread();

    expect(mockGetConversationByPlatformId).toHaveBeenCalledWith('web', 'channel-1');
    expect(mockUpdateConversation).toHaveBeenCalledWith('thread-db', project);
    expect(mockSendQuery.mock.calls[0]?.[1]).toBe('/worktrees/feature');
  });

  test('a thread with a project keeps it', async () => {
    mockGetOrCreateConversation.mockResolvedValue({
      ...thread,
      codebase_id: 'own-codebase',
      cwd: '/own/path',
    });

    await sendInThread();

    expect(mockGetConversationByPlatformId).not.toHaveBeenCalled();
    expect(mockUpdateConversation).not.toHaveBeenCalled();
  });

  test('a thread whose parent is missing is answered without a project', async () => {
    mockGetConversationByPlatformId.mockResolvedValue(null);

    await sendInThread();

    expect(mockGetConversationByPlatformId).toHaveBeenCalledWith('web', 'channel-1');
    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSendQuery).toHaveBeenCalled();
  });

  test('a thread whose conversation vanished during the takeover is still answered', async () => {
    mockUpdateConversation.mockRejectedValueOnce(new ConversationNotFoundError('thread-db'));

    await sendInThread();

    expect(mockUpdateConversation).toHaveBeenCalled();
    expect(mockSendQuery).toHaveBeenCalled();
  });
});

// ─── Workflow source and prompt context ─────────────────────────────────────

describe('workflow source and prompt context', () => {
  beforeEach(() => {
    resetDispatchMocks();
    mockLoadConfig.mockReset();
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockSendQuery.mockClear();
  });

  test('workflows are read from the source checkout under its settings, not from the worktree', async () => {
    const worktree = '/worktrees/feature';
    const source = '/repos/source';
    mockGetOrCreateConversation.mockResolvedValue(
      makeConversation({ codebase_id: 'codebase-1', cwd: worktree })
    );
    mockGetCodebase.mockResolvedValue(makeCodebase());
    mockResolveWorkflowSourceRoot.mockResolvedValue(source);
    mockLoadConfig.mockImplementation(async cwd =>
      makeConfig({ commands: cwd === source ? { folder: 'source-commands' } : {} })
    );

    await handleMessage(makePlatform(), 'conv-1', 'help', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockResolveWorkflowSourceRoot).toHaveBeenCalledWith(worktree);
    const repositoryRoots = mockDiscoverWorkflowsWithConfig.mock.calls
      .filter(([cwd]) => cwd === worktree)
      .map(([, , roots]) => roots);
    expect(repositoryRoots).toEqual([
      expect.objectContaining({
        project: source,
        config: expect.objectContaining({ command_folder: 'source-commands' }),
      }),
    ]);
  });

  test('a failed workflow discovery does not stop the turn', async () => {
    mockDiscoverWorkflowsWithConfig.mockRejectedValue(new Error('discovery failed'));

    await handleMessage(makePlatform(), 'conv-1', 'help', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).toHaveBeenCalled();
  });

  test.each([
    { context: { issueContext: 'Issue #42: "Login bug"' }, heading: 'Additional Context' },
    { context: { threadContext: 'Issue #42: "Login bug"' }, heading: 'Thread Context' },
  ])('the prompt holds what the platform passed under "$heading"', async ({ context, heading }) => {
    await handleMessage(makePlatform(), 'conv-1', 'fix this', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      ...context,
    });

    const prompt = mockSendQuery.mock.calls[0]?.[0];
    expect(prompt).toContain(heading);
    expect(prompt).toContain('Issue #42: "Login bug"');
  });
});
