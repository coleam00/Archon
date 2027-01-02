// @archon-test-isolated
/** Covers `handleMessage` in orchestrator-agent.ts; shared mocks live in `../test/orchestrator-agent-harness`. */
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { shellWord } from '@archon/paths/shell-word';
import { depsWith, operatorDepsWith, unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  makeTestResolvedWorkflow,
  makeTestWorkflowWithSource,
  workflowStoreDouble,
} from '@archon/workflows/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { NativeTool } from '@archon/providers/types';

import {
  DEFAULT_PROVIDER_CAPS,
  makeCodebase,
  makeCodebaseForSync,
  makeConfig,
  makeConversation,
  makePlatform,
  makeRun,
  makeSession,
  mockAddMessage,
  mockCreateWorkflowEvent,
  mockDiscoverWorkflowsWithConfig,
  mockEnsureArchonWorkspacesPath,
  mockExistsSync,
  mockFindWorkflowRunsByIdPrefix,
  mockGetActiveSession,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetOrCreateConversation,
  mockGetPausedWorkflowRun,
  mockGetWorkflowRunDb,
  mockHandleCommand,
  mockListCodebaseClaims,
  mockLoadConfig,
  mockLogger,
  mockMintTurnCredential,
  mockRevokeTurnCredential,
  mockSelectConversationProject,
  mockSendQuery,
  mockTransitionSession,
  mockUpdateConversation,
  mockUpdateWorkflowRun,
  operator,
  makeDispatchConversation,
  resetDispatchMocks,
} from '../test/orchestrator-agent-harness';
import { startOperatorDeps, type StartAnswer } from '../test/start-operator-deps';
import type { RunStarted } from '../operations/run-start-operation';
import { CHAT_COMMANDS } from '../handlers/command-handler';
import { handleMessage } from './orchestrator-agent';
import { buildOrchestratorSystemAppend } from './prompt-builder';
import type { OperatorDeps } from '../operations/operator-operations';

/** The install fact a chat turn reads to decide whether its shell acts as the member. */
function installSessions(distinctUsers: boolean): OperatorDeps['nodeSessions'] {
  return {
    distinctUsers: () => distinctUsers,
    store: { deleteWorkflowNodeSessions: mock() },
    getConversation: mock(),
  };
}
const singleUserSessions = installSessions(false);

// ─── provider cwd resolution (issue #1179) ──────────────────────────────────

describe('provider cwd resolution', () => {
  function getSendQueryCwd(): string {
    expect(mockSendQuery).toHaveBeenCalled();
    return mockSendQuery.mock.calls[0][1] as string;
  }

  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockGetCodebase.mockReset();
    mockListCodebaseClaims.mockReset();
    mockSendQuery.mockClear();
    mockEnsureArchonWorkspacesPath.mockClear();
    mockLogger.warn.mockClear();
    // existsSync is reset by the top-level beforeEach, which covers every describe.
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockGetCodebaseEnvVars.mockImplementation(() => Promise.resolve({}));
  });

  test('scoped chat uses codebase.default_cwd as provider cwd', async () => {
    const codebase = makeCodebaseForSync();
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(getSendQueryCwd()).toBe('/repos/test-repo');
  });

  test('scoped chat uses conversation.cwd when set (active worktree path)', async () => {
    const codebase = makeCodebaseForSync();
    const conversation = makeConversation({
      codebase_id: 'codebase-1',
      cwd: '/worktrees/feature-branch',
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(getSendQueryCwd()).toBe('/worktrees/feature-branch');
  });

  test('scoped chat refuses the turn when conversation.cwd no longer exists and offers to rebind', async () => {
    const codebase = makeCodebaseForSync();
    const conversation = makeConversation({
      codebase_id: 'codebase-1',
      cwd: '/worktrees/deleted-branch',
      isolation_env_id: 'env-gone',
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
    mockExistsSync.mockImplementation((p: string) => p !== '/worktrees/deleted-branch');

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // Never reaches the provider: spawning there fails ENOENT and the Claude
    // SDK misreports it as a binary/libc mismatch.
    expect(mockSendQuery).not.toHaveBeenCalled();
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
    expect(sent).toContain('/worktrees/deleted-branch');
    expect(sent).toContain('/setproject');
  });

  test('unscoped chat ignores missing directories; the workspaces root is created on demand', async () => {
    const conversation = makeConversation({ codebase_id: null, cwd: '/worktrees/deleted-branch' });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([]));
    mockExistsSync.mockImplementation(() => false);

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // With no codebase scoped, cwd is never consulted — the workspaces path wins,
    // so a stale override must not block the turn.
    expect(getSendQueryCwd()).toBe('/home/test/.archon/workspaces');
  });

  // ─── missing project directory (#2663) ──────────────────────────────────────

  describe('missing project directory', () => {
    test('refuses the turn when default_cwd is gone and offers the recovery that works', async () => {
      const codebase = makeCodebaseForSync();
      const conversation = makeConversation({ codebase_id: 'codebase-1' });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
      mockExistsSync.mockImplementation((p: string) => p !== '/repos/test-repo');

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // Handing a missing path to the provider is the whole defect: the spawn
      // fails ENOENT against the BINARY, so the user is told the wrong thing.
      expect(mockSendQuery).not.toHaveBeenCalled();
      const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
      expect(sent).toContain('/repos/test-repo');
      // projectMove validates the new path and repairs the registration.
      expect(sent).toContain('projectMove');
      expect(sent).toContain('/setproject');
    });

    test('names the bound project by id, so a shared name cannot refuse the repair', async () => {
      const codebase = { ...makeCodebaseForSync(), name: 'Client Ops' };
      const twin = { ...codebase, id: 'codebase-twin', default_cwd: '/repos/twin' };
      const conversation = makeConversation({ codebase_id: 'codebase-1' });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase, twin]));
      mockExistsSync.mockImplementation((p: string) => p !== '/repos/test-repo');

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
      expect(sent).toContain(
        `archon project move --project codebase-1 --path ${shellWord('<new-path>')}`
      );
    });

    test('writes no user row when it refuses, so none is left unpaired', async () => {
      mockAddMessage.mockClear();
      const codebase = makeCodebaseForSync();
      const conversation = makeConversation({ codebase_id: 'codebase-1' });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
      mockExistsSync.mockImplementation((p: string) => p !== '/repos/test-repo');

      // Core-owned persistence: with adapter-owned persistence the orchestrator
      // never writes a user row, so this could not regress.
      const platform = {
        ...makePlatform(),
        capabilities: {
          messagePersistence: 'core',
        } as const,
      };
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockSendQuery).not.toHaveBeenCalled();
      expect(mockAddMessage.mock.calls.filter(c => c[1] === 'user')).toHaveLength(0);
    });

    test('a stale cwd override gets the conversation-cwd message, not this one', async () => {
      const codebase = makeCodebaseForSync();
      const conversation = makeConversation({
        codebase_id: 'codebase-1',
        cwd: '/worktrees/removed',
      });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
      mockExistsSync.mockImplementation((p: string) => p !== '/worktrees/removed');

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // The two refusals offer different repairs, so each must answer its own case.
      const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
      expect(sent).toContain('/worktrees/removed');
      expect(sent).toContain('working directory no longer exists');
      expect(sent).not.toContain('project directory no longer exists');
    });

    test('runs the turn when the cwd override is healthy but default_cwd is gone', async () => {
      const codebase = makeCodebaseForSync();
      const conversation = makeConversation({
        codebase_id: 'codebase-1',
        cwd: '/worktrees/healthy',
      });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([codebase]));
      // The project root is gone, but this conversation does not use it.
      mockExistsSync.mockImplementation((p: string) => p !== '/repos/test-repo');

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(getSendQueryCwd()).toBe('/worktrees/healthy');
    });
  });

  test('/setproject still switches to another project when the directory is gone (#8522)', async () => {
    const project = makeCodebaseForSync();
    const beta = makeCodebase({ id: 'beta-id', name: 'beta', default_cwd: '/repos/beta' });
    mockSelectConversationProject.mockClear();
    mockGetActiveSession.mockResolvedValue(null);
    mockGetOrCreateConversation.mockResolvedValue(makeConversation({ codebase_id: project.id }));
    mockGetCodebase.mockResolvedValue(project);
    mockExistsSync.mockImplementation((p: string) => p !== project.default_cwd);
    mockListCodebaseClaims.mockResolvedValue([project, beta]);
    await handleMessage(makePlatform(), 'conv-1', '/setproject beta', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSelectConversationProject).toHaveBeenCalledWith('conv-1-db', 'beta-id', 'clear');
  });

  describe('a project whose stored path is not absolute', () => {
    const broken = {
      ...makeCodebaseForSync(),
      id: 'broken-id',
      name: 'broken',
      default_cwd: 'code/broken',
    };

    test.each([null, '/worktrees/healthy'])(
      'refuses its own turn with the repair and writes no user row (cwd override: %s)',
      async cwd => {
        mockAddMessage.mockClear();
        mockGetOrCreateConversation.mockReturnValueOnce(
          Promise.resolve(makeConversation({ codebase_id: broken.id, cwd }))
        );
        mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([broken]));
        const platform = makePlatform();
        await handleMessage(platform, 'conv-1', 'hello', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });

        expect(mockSendQuery).not.toHaveBeenCalled();
        const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
        expect(sent).toContain('archon project move --project broken');
        expect(sent).toContain('/setproject');
        expect(mockAddMessage).not.toHaveBeenCalled();
      }
    );

    test("does not stop another project's turn", async () => {
      const codebase = makeCodebaseForSync();
      mockGetOrCreateConversation.mockReturnValueOnce(
        Promise.resolve(makeConversation({ codebase_id: codebase.id }))
      );
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(codebase));
      mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([broken, codebase]));
      await handleMessage(makePlatform(), 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(getSendQueryCwd()).toBe('/repos/test-repo');
    });
  });

  test('unscoped chat uses ensureArchonWorkspacesPath result', async () => {
    const conversation = makeConversation({ codebase_id: null, cwd: null, isolation_env_id: null });
    mockGetActiveSession.mockResolvedValueOnce(null);
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(getSendQueryCwd()).toBe('/home/test/.archon/workspaces');
    expect(mockEnsureArchonWorkspacesPath).toHaveBeenCalled();
    expect(mockSendQuery.mock.calls[0]?.[2]).toBeUndefined();
  });

  test('scoped chat falls back to workspaces root and warns when codebase not found (deleted)', async () => {
    const conversation = makeConversation({ codebase_id: 'deleted-id' });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockListCodebaseClaims.mockReturnValueOnce(Promise.resolve([]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(getSendQueryCwd()).toBe('/home/test/.archon/workspaces');
    expect(mockEnsureArchonWorkspacesPath).toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'deleted-id' }),
      'orchestrator.scoped_codebase_not_found'
    );
  });
});

// ─── Typed chat tools ─────────────────────────────────────────────────────────

describe('typed chat tools', () => {
  beforeEach(resetDispatchMocks);

  const task = 'Fix the "login" bug and add tests';
  let capsMock: ReturnType<typeof mock>;

  beforeEach(async () => {
    const providers = await import('@archon/providers');
    capsMock = providers.getProviderCapabilities as ReturnType<typeof mock>;
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
    mockSendQuery.mockReset();
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([makeCodebase()]));
  });

  afterEach(() => {
    // Restore the shared baseline, not a subset (see 'paused run routing').
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
  });

  function turnToolNames(): string[] {
    const options = mockSendQuery.mock.calls.at(-1)?.[3] as
      | { nativeTools?: { name: string }[] }
      | undefined;
    return (options?.nativeTools ?? []).map(t => t.name);
  }

  /** Call the running turn's tool `name`, and read its reply. */
  async function callTool(
    name: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
    const tool = options.nativeTools.find(t => t.name === name);
    if (tool === undefined) throw new Error(`the turn has no ${name} tool`);
    return JSON.parse(await tool.handler(input)) as Record<string, unknown>;
  }
  const callRunStart = (input: Record<string, unknown>) => callTool('runStart', input);

  /** The agent calls `runStart` with each input in turn, then replies. */
  function agentStarts(
    inputs: Record<string, unknown>[],
    sink: Record<string, unknown>[] = []
  ): void {
    mockSendQuery.mockImplementationOnce(async function* () {
      for (const input of inputs) sink.push(await callRunStart(input));
      yield { type: 'agent_message_chunk', text: 'On it.' };
      yield { type: 'result', sessionId: 'session-1' };
    });
  }

  const sentTexts = (platform: ReturnType<typeof makePlatform>): string[] =>
    platform.sendMessage.mock.calls.map(call => String(call[1]));

  const launch = { workflow: 'test-workflow', project: 'test-repo', message: task };

  /** Deps that record the starts a launch in test-repo for the turn's conversation writes. */
  function launchStarts(answer?: StartAnswer) {
    return startOperatorDeps(makeCodebase(), makeConversation(), answer);
  }

  test.each(['stream', 'batch'] as const)(
    'escaped quotes in model --prompt prose cannot truncate typed Codex dispatch (%s)',
    async mode => {
      const { CodexProvider } = await import('@archon/providers/codex/provider');
      const { CODEX_CAPABILITIES } = await import('../../../providers/src/codex/capabilities');
      const { createFakeAppServer, THREAD_ID, TURN_ID, agentMessage } = await import(
        '../../../providers/src/test/codex-app-server-fake'
      );
      capsMock.mockReturnValue(CODEX_CAPABILITIES);
      const prose = String.raw`/invoke-workflow test-workflow --project test-repo --prompt "Fix the \"login\" bug and add tests"`;
      expect(prose).toContain(String.raw`\"login\"`);
      const server = createFakeAppServer(() => ({
        toolCalls: [
          {
            threadId: THREAD_ID,
            turnId: TURN_ID,
            callId: 'launch',
            namespace: null,
            tool: 'runStart',
            arguments: launch,
          },
        ],
        notifications: [agentMessage(prose)],
      }));
      const provider = new CodexProvider(server, 1);
      mockGetOrCreateConversation.mockResolvedValueOnce(
        makeConversation({ ai_assistant_type: 'codex' })
      );
      const start = launchStarts();
      mockSendQuery.mockImplementationOnce(async function* (prompt, cwd, sessionId, options) {
        yield* provider.sendQuery(prompt, cwd, sessionId, options);
      });
      const platform = makePlatform();
      platform.getStreamingMode.mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'fix the login bug', {
        operatorDeps: start.deps,
        actor: operator,
      });
      expect(server.processes[0].toolResponses[0].result).toMatchObject({
        success: true,
        contentItems: [{ text: expect.stringContaining('"status":"admitted"') }],
      });
      expect(start.written).toHaveLength(1);
      expect(start.written[0]?.bindings[0]?.startOverrides?.message).toBe(task);
    }
  );

  test.each(['stream', 'batch'] as const)(
    'Codex reports an unanswered runStart exception (%s)',
    async mode => {
      const { CodexProvider } = await import('@archon/providers/codex/provider');
      const { CODEX_CAPABILITIES } = await import('../../../providers/src/codex/capabilities');
      const { createFakeAppServer, THREAD_ID, TURN_ID, itemCompleted } = await import(
        '../../../providers/src/test/codex-app-server-fake'
      );
      capsMock.mockReturnValue(CODEX_CAPABILITIES);
      const server = createFakeAppServer(() => ({
        toolCalls: [
          {
            threadId: THREAD_ID,
            turnId: TURN_ID,
            callId: 'failure',
            namespace: null,
            tool: 'runStart',
            arguments: launch,
          },
        ],
        notifications: [
          itemCompleted({
            type: 'dynamicToolCall',
            id: 'failure',
            tool: 'runStart',
            namespace: null,
            arguments: {},
            status: 'failed',
            success: false,
            contentItems: [],
            durationMs: 1,
          }),
        ],
      }));
      const provider = new CodexProvider(server, 1);
      mockGetOrCreateConversation.mockResolvedValueOnce(
        makeConversation({ ai_assistant_type: 'codex' })
      );
      mockSendQuery.mockImplementationOnce((...args) => provider.sendQuery(...args));
      const start = launchStarts();
      spyOn(start.deps.runTargets.codebases, 'listCodebaseClaims').mockRejectedValue(
        new Error('registry unavailable')
      );
      const platform = makePlatform();
      platform.getStreamingMode.mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'launch the workflow', {
        operatorDeps: start.deps,
        actor: operator,
      });
      expect(server.processes[0].toolResponses[0].result.success).toBe(false);
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('A tool failed or was cancelled')
      );
      expect(start.written).toHaveLength(0);
    }
  );

  test('a legacy Codex chat visibly asks for a new chat before invoking a model', async () => {
    const { CodexProvider } = await import('@archon/providers/codex/provider');
    const { CODEX_CAPABILITIES } = await import('../../../providers/src/codex/capabilities');
    const { createFakeAppServer } = await import(
      '../../../providers/src/test/codex-app-server-fake'
    );
    capsMock.mockReturnValue(CODEX_CAPABILITIES);
    mockGetOrCreateConversation.mockResolvedValueOnce(
      makeConversation({ ai_assistant_type: 'codex' })
    );
    mockTransitionSession.mockResolvedValueOnce(
      makeSession({ assistant_session_id: 'legacy-thread' })
    );
    const server = createFakeAppServer();
    const provider = new CodexProvider(server, 1);
    mockSendQuery.mockImplementationOnce((...args) => provider.sendQuery(...args));
    const start = launchStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'launch the workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Start a new chat')
    );
    expect(server.processes).toHaveLength(0);
    expect(start.written).toHaveLength(0);
  });

  test("a workflow check reads the conversation's own checkout, and another project's registered one", async () => {
    // Not the process's folder, nor the other project's: reading either instead must show.
    const worktree = import.meta.dir;
    const here = makeCodebase();
    const other = makeCodebase({ id: 'other', name: 'other-repo', default_cwd: tmpdir() });
    mockGetOrCreateConversation.mockResolvedValueOnce(
      makeConversation({ codebase_id: here.id, cwd: worktree })
    );
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([here, other]));
    // Neither folder is a checkout of its project here, so each check ends at this read.
    const read: string[] = [];
    const codebases = depsWith<OperatorDeps['workflowCheck']['codebases']>(
      {
        listCodebaseClaims: async () => [here, other],
        findCodebaseByDefaultCwd: async cwd => {
          read.push(cwd);
          return makeCodebase({ id: 'a-folder', kind: 'folder' });
        },
      },
      'codebase read'
    );
    mockSendQuery.mockImplementationOnce(async function* () {
      await callTool('workflowValidate', { project: here.name });
      await callTool('workflowValidate', { project: other.name });
      yield { type: 'result', sessionId: 'session-1' };
    });
    await handleMessage(makePlatform(), 'conv-1', 'check it', {
      operatorDeps: operatorDepsWith({
        workflowCheck: depsWith<OperatorDeps['workflowCheck']>({ codebases }, 'check dep'),
      }),
      actor: operator,
    });
    expect(read).toEqual([await realpath(worktree), await realpath(tmpdir())]);
  });

  test('scoped and unscoped chats get the same tools: every operator operation a model may call', async () => {
    const { operatorOperations } = await import('../operations/operator-operations');
    const { modelOperationNames } = await import('./operation-tools');
    const chatTools = modelOperationNames(operatorOperations);
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(turnToolNames()).toEqual(chatTools);

    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(turnToolNames()).toEqual(chatTools);
  });

  test("a turn's operation tools act as the message's sender: an admin-only operation refuses a member", async () => {
    // Only the role lookup is set up: the table refuses before it reads the input or other deps.
    const userOf = mock(async () => ({ role: 'member' as const, display_name: null, email: null }));
    await handleMessage(makePlatform(), 'conv-1', 'hold the install', {
      operatorDeps: operatorDepsWith({ userOf, nodeSessions: singleUserSessions }),
      actor: { kind: 'user', userId: 'member-1' },
    });
    const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
    const holdSet = options.nativeTools.find(tool => tool.name === 'holdSet');
    if (holdSet === undefined) throw new Error('the turn has no holdSet tool');
    expect(JSON.parse(await holdSet.handler({}))).toMatchObject({
      ok: false,
      refusal: { code: 'not_permitted' },
    });
    expect(userOf).toHaveBeenCalledWith('member-1');
  });

  test('a start runs during the reply for this conversation, and names its run to the caller', async () => {
    const results: Record<string, unknown>[] = [];
    const started: RunStarted[] = [];
    const start = launchStarts();
    agentStarts([{ ...launch, inputs: { base_branch: 'dev' } }], results);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      onRunStarted: run => started.push(run),
    });

    expect(results).toMatchObject([{ ok: true, status: 'admitted', runId: start.runId }]);
    // The host announces an admitted run; the start itself posts nothing.
    expect(sentTexts(platform)).toEqual(['On it.']);
    // So a chat host can mark the message that started the run.
    expect(started.map(run => run.runId)).toEqual([start.runId]);
    expect(start.written).toHaveLength(1);
    const binding = start.written[0]?.bindings[0];
    expect(binding?.startOverrides).toMatchObject({ message: task, conversation: 'conv-1-db' });
    expect(binding?.launch.inputs).toEqual({ base_branch: 'dev' });
  });

  test("a start in a pull request's thread works on its head, unless it names a checkout", async () => {
    const pullRequest = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 42 };
    const start = launchStarts();
    agentStarts([launch, { ...launch, branch: 'release' }]);
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      pullRequest,
    });

    const [onHead, onBranch] = start.written.map(written => written.bindings[0]);
    expect(onHead?.checkoutPr).toEqual(pullRequest);
    expect(onBranch?.checkoutPr).toBeUndefined();
    expect(onBranch?.launch.isolation).toEqual({ kind: 'worktree', branch: 'release' });
  });

  test("the conversation moves to the run's project, named by its key, before the start is recorded", async () => {
    const renamed = makeCodebase({ name: 'new-name', storage_key: 'acme/widgets' });
    const start = startOperatorDeps(renamed, makeConversation());
    const recordedAtMove: number[] = [];
    mockSelectConversationProject.mockImplementationOnce(async () => {
      recordedAtMove.push(start.written.length);
    });
    agentStarts([{ ...launch, project: 'acme/widgets' }]);
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(mockSelectConversationProject).toHaveBeenCalledWith(
      'conv-1-db',
      renamed.id,
      'keep-same-project'
    );
    expect(recordedAtMove).toEqual([0]);
    expect(start.written).toHaveLength(1);
  });

  test('a refusal is the reply of the tool alone: the assistant reports it, and nothing is posted', async () => {
    const results: Record<string, unknown>[] = [];
    const start = launchStarts({
      status: 'refused',
      refusal: { reason: 'inputs_missing', inputs: ['diff'], problem: "It requires input 'diff'." },
    });
    agentStarts([{ ...launch, project: 'nowhere' }, launch], results);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(results).toMatchObject([
      { ok: false, refusal: { code: 'unknown_project' } },
      { ok: false, refusal: { code: 'missing_inputs', message: "It requires input 'diff'." } },
    ]);
    expect(sentTexts(platform)).toEqual(['On it.']);
    // The unknown project moved the conversation nowhere.
    expect(mockSelectConversationProject).toHaveBeenCalledTimes(1);
  });

  test('a failure after the start was recorded leaves the conversation on its project', async () => {
    const start = launchStarts();
    start.deps.runStart.started = () => Promise.reject(new Error('the drain failed'));
    mockSendQuery.mockImplementationOnce(async function* () {
      await callRunStart(launch).catch(() => undefined);
      yield { type: 'result', sessionId: 'session-1' };
    });
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(1);
    expect(mockSelectConversationProject).toHaveBeenCalledTimes(1);
    expect(mockUpdateConversation).not.toHaveBeenCalled();
  });

  test('two starts in one reply are both made and both handed to the caller', async () => {
    const started: RunStarted[] = [];
    const start = launchStarts();
    agentStarts([launch, { ...launch, message: 'something else' }]);
    await handleMessage(makePlatform(), 'conv-1', 'fix both', {
      operatorDeps: start.deps,
      actor: operator,
      onRunStarted: run => started.push(run),
    });

    expect(start.written.map(w => w.bindings[0]?.startOverrides?.message)).toEqual([
      task,
      'something else',
    ]);
    expect(started).toHaveLength(2);
  });

  test('a start for another conversation neither moves this one nor posts here, and is still followed', async () => {
    const started: RunStarted[] = [];
    const start = startOperatorDeps(
      makeCodebase(),
      { ...makeConversation(), id: 'other-db' },
      { status: 'pending' }
    );
    agentStarts([{ ...launch, conversation: 'other-db' }]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'start it there', {
      operatorDeps: start.deps,
      actor: operator,
      onRunStarted: run => started.push(run),
    });

    expect(started).toHaveLength(1);
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    expect(sentTexts(platform)).toEqual(['On it.']);
  });

  const waiting = [
    { answer: { status: 'queued', behindRun: 'holder-1' }, notice: 'behind run `holder-1`' },
    { answer: { status: 'pending' }, notice: 'no host has prepared it yet' },
    { answer: { status: 'damaged', error: 'Unreadable' }, notice: 'is recorded, but it does not' },
  ] as const satisfies { answer: StartAnswer; notice: string }[];
  const endings = ['error result', 'throw', 'stop'] as const;
  test.each(endings.flatMap(ending => waiting.map(row => ({ ending, ...row }))))(
    'a reply that ends in $ending after the call keeps the $answer.status start and its notice',
    async ({ ending, answer, notice }) => {
      const controller = new AbortController();
      mockSendQuery.mockImplementationOnce(async function* () {
        await callRunStart(launch);
        yield { type: 'agent_message_chunk', text: 'On it.' };
        if (ending === 'error result')
          return yield { type: 'result', isError: true, errorSubtype: 'error_max_turns' };
        if (ending === 'stop') controller.abort();
        throw new Error('the query ended');
      });
      const start = launchStarts(answer);
      const platform = makePlatform();
      const outcome = await handleMessage(platform, 'conv-1', 'fix the login bug', {
        operatorDeps: start.deps,
        actor: operator,
        abortSignal: controller.signal,
      });

      expect(outcome).toBe(ending === 'stop' ? 'answered' : 'failed');
      expect(start.written).toHaveLength(1);
      const posted = platform.sendMessage.mock.calls.filter(call =>
        String(call[1]).includes(notice)
      );
      expect(posted.map(call => call[2])).toEqual([
        { category: 'workflow_dispatch_status', segment: 'new' },
      ]);
      // A start that is not waiting for a run is looked up by its id.
      if (answer.status !== 'queued') expect(posted[0]?.[1]).toContain(start.startId);
    }
  );

  test('a call after the operator stopped the reply starts nothing', async () => {
    const controller = new AbortController();
    const refused: unknown[] = [];
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'On it.' };
      controller.abort();
      await callRunStart(launch).catch((error: unknown) => refused.push(error));
      throw new Error('Query aborted');
    });
    const start = launchStarts();
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      abortSignal: controller.signal,
    });

    expect(refused).toHaveLength(1);
    expect(start.written).toHaveLength(0);
  });

  test('a start still being prepared when the reply is stopped is handed over before the message ends', async () => {
    const controller = new AbortController();
    const prepared = Promise.withResolvers<void>();
    const started: RunStarted[] = [];
    const start = launchStarts();
    // Assigned, since `spyOn` installs nothing on these proxied deps.
    start.deps.runStart.started = () => prepared.promise;
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'On it.' };
      void callRunStart(launch);
      while (start.written.length === 0) await Bun.sleep(1);
      controller.abort();
      setTimeout(prepared.resolve, 20);
      throw new Error('Query aborted');
    });
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      abortSignal: controller.signal,
      onRunStarted: run => started.push(run),
    });

    expect(started.map(run => run.runId)).toEqual([start.runId]);
  });

  test('a notice that cannot be sent does not fail the call, so the assistant starts nothing twice', async () => {
    const results: Record<string, unknown>[] = [];
    const start = launchStarts({ status: 'pending' });
    agentStarts([launch], results);
    const platform = makePlatform();
    platform.sendMessage.mockImplementation(async (_id: string, text: string) => {
      if (text.includes('no host has prepared it')) throw new Error('rate limited');
    });
    await handleMessage(platform, 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(results).toMatchObject([{ ok: true, status: 'pending' }]);
  });

  test.each(['the conversation has', 'the conversation does not have'])(
    'deprecation and ignored keys are reported for a workflow of a project %s',
    async where => {
      const other = makeCodebase({ id: 'other', name: 'other', default_cwd: '/repos/other' });
      const target = where === 'the conversation has' ? makeCodebase() : other;
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockImplementation(async id => (id === other.id ? other : makeCodebase()));
      const warned = {
        ...makeTestWorkflowWithSource({
          name: 'only-there',
          deprecated: { message: 'Use the new one.' },
        }),
        parseWarnings: ["Node 'plan': unknown key 'interactive' will be ignored."],
      };
      mockDiscoverWorkflowsWithConfig.mockImplementation(async cwd => ({
        workflows: cwd === target.default_cwd ? [warned] : [],
        errors: [],
      }));
      const start = startOperatorDeps(target, makeDispatchConversation());
      agentStarts([{ ...launch, workflow: 'only-there', project: target.name }]);
      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'run it', {
        operatorDeps: start.deps,
        actor: operator,
      });

      expect(start.written).toHaveLength(1);
      expect(sentTexts(platform)).toEqual([
        expect.stringContaining("unknown key 'interactive'"),
        expect.stringContaining('Use the new one.'),
        'On it.',
      ]);
    }
  );
});

// ─── Removed chat commands ──────────────────────────────────────────────────

describe('removed chat commands', () => {
  beforeEach(resetDispatchMocks);

  const ask = 'the assistant';
  // Every removed name, listed here and not read from `removed.ts`, so a dropped row or a name
  // turned back into a command fails. `webUi`: the run page has a control for it.
  test.each<{ typed: string; as?: string; names: string[]; webUi?: true }>([
    { typed: '/workflow', names: [ask, 'archon workflow list', 'archon workflow --help'] },
    { typed: '/workflow nonsense', as: '/workflow', names: [ask, 'archon workflow --help'] },
    {
      typed: '/workflow run hello "do it" --force',
      as: '/workflow run',
      names: [ask, 'archon workflow run --workflow <name> --project <id|name|key>'],
    },
    { typed: '/workflow list', names: [ask, 'archon workflow list'] },
    { typed: '/workflow ls', names: [ask, 'archon workflow list'] },
    { typed: '/workflow reload', names: ['read on every use', 'archon workflow list'] },
    { typed: '/commands', names: [ask, 'archon validate commands'] },
    { typed: '/init', names: [ask, '`.archon` folder'] },
    { typed: '/workflow status', names: ['archon workflow status'] },
    { typed: '/workflow get abc', as: '/workflow get', names: ['archon workflow get <run-id>'] },
    {
      typed: '/workflow cancel abc',
      as: '/workflow cancel',
      names: ['archon workflow cancel --run <run-id>'],
      webUi: true,
    },
    {
      typed: '/workflow resume abc',
      as: '/workflow resume',
      names: ['archon workflow resume --run <run-id>'],
      webUi: true,
    },
    {
      typed: '/workflow abandon --run abc',
      as: '/workflow abandon',
      names: ['archon workflow abandon --run <run-id>'],
      webUi: true,
    },
    ...['approve', 'reject', 'respond'].map(verb => ({
      typed: `/workflow ${verb} abc ok`,
      as: `/workflow ${verb}`,
      names: ['archon workflow answer --ref <ref>'],
      webUi: true as const,
    })),
    {
      typed: '/workflow reset-sessions deploy',
      as: '/workflow reset-sessions',
      // The reply names the conversation it was typed in, so the command runs as shown.
      names: [ask, `archon workflow reset-sessions --workflow <name> --scope conv-1-db`],
    },
    { typed: '/worktree list', as: '/worktree', names: ['archon isolation list'] },
    {
      typed: '/remove-project my-app',
      as: '/remove-project',
      names: [ask, 'archon project remove --project <id|name|key>'],
    },
  ])('$typed only answers with what replaces it', async ({ typed, as, names, webUi }) => {
    mockSendQuery.mockClear();
    const platform = makePlatform();
    // Any operation the command reached, a start included, would throw.
    await handleMessage(platform, 'conv-1', typed, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    const sent = String(platform.sendMessage.mock.calls[0]?.[1]);
    expect(sent).toStartWith(`Unknown command: ${as ?? typed}\n`);
    for (const name of names) expect(sent).toContain(name);
    expect(sent.includes('Web UI')).toBe(webUi === true);
  });
});

// ─── A paused run in the chat ───────────────────────────────────────────────

describe('paused run routing', () => {
  const approvalWorkflow = makeTestResolvedWorkflow({ name: 'prd' });

  function makePausedRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
    return makeRun({
      workflow_name: 'prd',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          pauseId: 'review-1',
          waitingSince: '2026-01-01T00:00:00.000Z',
          message: 'Please review the plan',
          form: 'approval',
        },
      },
      ...overrides,
    });
  }

  /** The prompt handed to the provider on the most recent turn. */
  function lastPrompt(): string {
    const call = mockSendQuery.mock.calls.at(-1) as unknown[] | undefined;
    return (call?.[0] as string | undefined) ?? '';
  }

  /**
   * Wire a project-scoped, native-tool chat sitting on an unanswered attention wait.
   * Returns the paused run so a test can assert against the same object the
   * continuation receives.
   */
  function arrangeGatedChat(runOverrides: Partial<WorkflowRun> = {}) {
    const codebase = makeCodebase();
    const run = makePausedRun(runOverrides);
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ codebase_id: 'codebase-1', cwd: '/repos/test-repo' }))
    );
    mockGetCodebase.mockImplementation(() => Promise.resolve(codebase));
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([codebase]));
    mockGetPausedWorkflowRun.mockImplementation(() => Promise.resolve(run));
    mockGetWorkflowRunDb.mockImplementation(() => Promise.resolve(run));
    mockFindWorkflowRunsByIdPrefix.mockImplementation(() => Promise.resolve([run]));
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({
        workflows: [{ workflow: approvalWorkflow, source: 'project' }],
        errors: [],
      })
    );
    return run;
  }

  let capsMock: ReturnType<typeof mock>;
  let prevExistsSyncImpl: ((...args: unknown[]) => unknown) | undefined;

  beforeEach(async () => {
    mockGetPausedWorkflowRun.mockReset();
    mockGetPausedWorkflowRun.mockImplementation(() => Promise.resolve(null));
    mockGetWorkflowRunDb.mockReset();
    mockGetWorkflowRunDb.mockImplementation(() => Promise.resolve(makePausedRun()));
    mockFindWorkflowRunsByIdPrefix.mockReset();
    mockFindWorkflowRunsByIdPrefix.mockImplementation(() => Promise.resolve([]));
    mockCreateWorkflowEvent.mockReset();
    mockCreateWorkflowEvent.mockImplementation(() => Promise.resolve());
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockReset();
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockUpdateWorkflowRun.mockClear();
    mockUpdateWorkflowRun.mockImplementation(() => Promise.resolve());
    mockSendQuery.mockClear();
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    // These turns reach the AI with native tools on, as a Claude chat would.
    // Restored in afterEach.
    const providers = await import('@archon/providers');
    capsMock = providers.getProviderCapabilities as ReturnType<typeof mock>;
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
    // `fs.existsSync` is a file-wide mock other suites mutate (#2551 turns it
    // into a shared predicate reset in only one describe). Force the value these
    // tests need rather than inheriting whatever ran last — a false here would
    // short-circuit the turn before the gate context is ever built.
    const fs = await import('fs');
    const existsSyncMock = fs.existsSync as unknown as ReturnType<typeof mock>;
    prevExistsSyncImpl = existsSyncMock.getMockImplementation();
    existsSyncMock.mockImplementation(() => true);
  });

  afterEach(async () => {
    // Restore the shared baseline, not a hand-written subset. A subset here
    // silently drops every other flag for the REST OF THE FILE — that is how
    // `effortControl` went missing for `resolveTitleRequest` once already
    // (#2556), and this block reintroduced it on merge.
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
    // Undo the forced `true` above so this describe block doesn't leak its own
    // override forward onto whatever suite runs next in the same file — the
    // same class of cross-suite fs.existsSync bleed #2551 fixed in the other
    // direction.
    const fs = await import('fs');
    (fs.existsSync as unknown as ReturnType<typeof mock>).mockImplementation(
      prevExistsSyncImpl ?? (() => true)
    );
  });

  /** The queue the turn reads the paused run's needs from: a run in no registered project. */
  const pausedRunDeps = operatorDepsWith({
    queue: depsWith<OperatorDeps['queue']>(
      {
        store: workflowStoreDouble({ getProjectIdentity: async () => null }),
        branchOf: async () => null,
        ownerLost: undefined,
      },
      'queue dep'
    ),
  });

  // ── The removed behaviour: prose no longer decides the gate ────────────────

  test('a rejecting message is never recorded as an approval', async () => {
    arrangeGatedChat();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'no, stop — why is it editing the schema?', {
      operatorDeps: pausedRunDeps,
      actor: operator,
    });

    // An objection once resolved the pause as approved; now only the agent answers it.
    expect(mockSendQuery).toHaveBeenCalled();
  });

  // ── The pause reaches the agent as context ─────────────────────────────────

  test('an open attention wait is handed to the agent as prompt context', async () => {
    arrangeGatedChat();

    await handleMessage(makePlatform(), 'conv-1', 'what would that change?', {
      operatorDeps: pausedRunDeps,
      actor: operator,
    });

    expect(mockGetPausedWorkflowRun).toHaveBeenCalledWith('conv-1-db', 'codebase-1');
    const prompt = lastPrompt();
    expect(prompt).toContain('## Paused, needs attention');
    expect(prompt).toContain('run-1');
    expect(prompt).toContain('Please review the plan');
    expect(prompt).toContain('run-1:review-1');
    // The pause must sit immediately before the message it is most likely about.
    expect(prompt.indexOf('## Paused, needs attention')).toBeLessThan(
      prompt.indexOf('## User Message')
    );
  });

  test('no paused run means no pause section', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
    mockGetPausedWorkflowRun.mockImplementation(() => Promise.resolve(null));

    await handleMessage(makePlatform(), 'conv-1', 'hello world', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(lastPrompt()).not.toContain('## Paused');
  });

  test('an answered wait awaiting its continuation produces no pause section', async () => {
    const answered = makePausedRun();
    arrangeGatedChat({
      metadata: {
        wait: {
          ...(answered.metadata.wait as Record<string, unknown>),
          answer: { decision: 'approve', text: '' },
        },
      },
    });

    await handleMessage(makePlatform(), 'conv-1', 'sounds good', {
      operatorDeps: pausedRunDeps,
      actor: operator,
    });

    // Nothing for a human to decide: the run is only waiting to be continued.
    expect(lastPrompt()).not.toContain('## Paused');
  });

  test('a run an older version paused at a removed gate sends the user to abandon it', async () => {
    arrangeGatedChat({
      metadata: { approval: { nodeId: 'gate-1', message: 'Please review the plan' } },
    });

    await handleMessage(makePlatform(), 'conv-1', 'looks good', {
      operatorDeps: pausedRunDeps,
      actor: operator,
    });

    // It takes no answer and cannot continue, so the prompt offers only abandon.
    const prompt = lastPrompt();
    expect(prompt).toContain('## Paused run');
    expect(prompt).toContain('archon workflow abandon --run run-1');
    expect(prompt).not.toContain('archon workflow resume --run run-1');
    expect(prompt).not.toContain('archon workflow answer');
  });

  test('slash command with leading whitespace still bypasses approval interception (regression)', async (): Promise<void> => {
    // Some inbound surfaces (e.g. a platform that doesn't pre-trim after
    // stripping a bot mention) can hand handleMessage a command with leading
    // whitespace. It must still be recognized as a command, not treated as
    // a natural-language approval response or routed to the AI.
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(conversation));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve({ success: true, message: 'status ok', workflow: undefined })
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '   /status', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockGetPausedWorkflowRun).not.toHaveBeenCalled();
    expect(mockCreateWorkflowEvent).not.toHaveBeenCalled();
    // The platform rides along so command suggestions use its spelling.
    expect(mockHandleCommand).toHaveBeenCalledWith(
      conversation,
      '   /status',
      operator,
      unusedOperatorDeps,
      platform
    );
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', 'status ok');
  });
});

// ─── the chat assistant's shell acts as the chatting member ─────────────────

describe("a member's turn credential", () => {
  const member = { kind: 'user', userId: 'member-1' } as const;
  const turnEnv = (): Record<string, string> | undefined =>
    (mockSendQuery.mock.calls.at(-1)?.[3] as { env?: Record<string, string> }).env;
  const memberInstall = (role: 'admin' | 'member', distinctUsers = true): OperatorDeps =>
    operatorDepsWith({
      nodeSessions: installSessions(distinctUsers),
      userOf: async () => ({ role, display_name: null, email: null }),
    });

  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockResolvedValue(makeConversation());
    mockSendQuery.mockReset();
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'turn reply' };
      yield { type: 'result', sessionId: 'session-1' };
    });
    mockMintTurnCredential.mockClear();
    mockRevokeTurnCredential.mockClear();
  });

  test("reaches the provider's env on an install with distinct users, and is revoked after the turn", async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'cancel that run', {
      operatorDeps: memberInstall('member'),
      actor: member,
    });
    expect(platform.sendMessage.mock.calls.map(call => call[1]).join('')).toBe('turn reply');
    expect(mockMintTurnCredential).toHaveBeenCalledWith('member-1');
    expect(turnEnv()?.ARCHON_TURN_CREDENTIAL).toBe('archon_turn_test');
    expect(mockRevokeTurnCredential).toHaveBeenCalledWith('turn-credential-1');
  });

  test("teaches the prompt the member's admin standing, from the role the table reads", async () => {
    for (const distinctUsers of [true, false])
      for (const role of ['member', 'admin'] as const) {
        await handleMessage(makePlatform(), 'conv-1', 'add my repo', {
          operatorDeps: memberInstall(role, distinctUsers),
          actor: member,
        });
        expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          { member: distinctUsers, mayAdmin: role === 'admin' }
        );
      }
  });

  test('is revoked when the turn throws', async () => {
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'partial' };
      throw new Error('provider failed mid-turn');
    });
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'cancel that run', {
      operatorDeps: memberInstall('member'),
      actor: member,
    });
    expect(platform.sendMessage.mock.calls.at(-1)?.[1]).toContain('provider failed mid-turn');
    expect(mockRevokeTurnCredential).toHaveBeenCalledWith('turn-credential-1');
  });

  test('refuses, saying how to fix it, when the provider cannot be given it', async () => {
    const { getProviderCapabilities } = await import('@archon/providers');
    const caps = getProviderCapabilities as ReturnType<typeof mock>;
    caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, envInjection: false });
    mockLogger.error.mockClear();
    try {
      await handleMessage(makePlatform(), 'conv-1', 'cancel that run', {
        operatorDeps: memberInstall('member'),
        actor: member,
      });
    } finally {
      caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
    }
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: expect.stringContaining('Ask an admin to choose an assistant'),
        }),
      }),
      'orchestrator_message_failed'
    );
  });

  test('is not minted for the operator, nor on an install without distinct users', async () => {
    for (const [actor, distinctUsers] of [
      [operator, true],
      [member, false],
    ] as const) {
      await handleMessage(makePlatform(), 'conv-1', 'cancel that run', {
        operatorDeps: operatorDepsWith({ nodeSessions: installSessions(distinctUsers) }),
        actor,
      });
      expect(turnEnv()?.ARCHON_TURN_CREDENTIAL).toBeUndefined();
    }
    expect(mockMintTurnCredential).not.toHaveBeenCalled();
  });
});

// ─── The turn's GitHub access ───────────────────────────────────────────────

describe("the turn's GitHub access", () => {
  // The conversation's creator is someone else, whose login must never serve this turn.
  test.each([
    ['a member', { kind: 'user', userId: 'member-2' }, 'ghu_member-2'],
    ['the operator', operator, 'ghu_install-operator'],
    ['nobody identified', { kind: 'unidentified' }, ''],
  ] as const)('is that of the sender: %s', async (_case, actor, token) => {
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockResolvedValue(
      makeConversation({ user_id: 'creator-1', codebase_id: 'codebase-1' })
    );
    mockSendQuery.mockReset();
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'result', sessionId: 'session-1' };
    });
    await handleMessage(makePlatform(), 'conv-1', 'push it', {
      operatorDeps: operatorDepsWith({
        turnGithub: {
          githubApp: () => ({
            resolveInstallationToken: async () => 'ghs_app',
            installCliShim: () => '/shim',
            installCredentialHelper: () => '/helper',
          }),
          isPerUserGitHubEnabled: () => true,
          getUserGithubToken: async userId => `ghu_${userId}`,
          store: { getCodebase: async () => makeCodebase() },
        },
        runStart: depsWith<OperatorDeps['runStart']>(
          { runAs: async () => 'install-operator' },
          'start dep'
        ),
      }),
      actor,
    });
    const options = mockSendQuery.mock.calls.at(-1)?.[3] as { env?: Record<string, string> };
    expect(options.env?.GH_TOKEN).toBe(token);
  });
});

// ─── Command routing, and failures before the turn ──────────────────────────

describe('command routing and failures before the turn', () => {
  beforeEach(() => {
    resetDispatchMocks();
    mockSendQuery.mockClear();
  });

  test('every in-conversation command is answered by the command handler, without a model', async () => {
    const commands = CHAT_COMMANDS.filter(c => c.phase === 'conversation');
    expect(commands.map(c => c.name)).toContain('status');
    const conversation = makeConversation();
    mockGetOrCreateConversation.mockResolvedValue(conversation);

    for (const { name } of commands) {
      const platform = makePlatform();
      const reply = `answer to ${name}`;
      mockHandleCommand.mockResolvedValueOnce({ success: true, message: reply });
      await handleMessage(platform, 'conv-1', `/${name}`, {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(mockHandleCommand).toHaveBeenLastCalledWith(
        conversation,
        `/${name}`,
        operator,
        unusedOperatorDeps,
        platform
      );
      expect(platform.sendMessage.mock.calls).toEqual([['conv-1', reply]]);
    }
    expect(mockSendQuery).not.toHaveBeenCalled();
  });

  test('an unknown command goes to the model', async () => {
    await handleMessage(makePlatform(), 'conv-1', '/unknown-command', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockHandleCommand).not.toHaveBeenCalled();
    expect(mockSendQuery).toHaveBeenCalled();
  });

  test('a failure before the turn is shown and reported as failed', async () => {
    mockGetOrCreateConversation.mockRejectedValue(new Error('Database error'));
    const platform = makePlatform();

    const outcome = await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(outcome).toBe('failed');
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', '⚠️ Database error');
  });

  test('a failure that cannot be shown is still reported as failed, without throwing', async () => {
    mockGetOrCreateConversation.mockRejectedValue(new Error('Database error'));
    const platform = makePlatform();
    platform.sendMessage.mockRejectedValueOnce(new Error('Send failed'));

    const outcome = await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(outcome).toBe('failed');
    expect(platform.sendMessage).toHaveBeenCalled();
  });
});
