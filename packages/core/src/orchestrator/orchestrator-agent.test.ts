// @archon-test-isolated
/** Covers `handleMessage` in orchestrator-agent.ts; shared mocks live in `../test/orchestrator-agent-harness`. */
import { shellWord } from '@archon/paths/shell-word';
import { operatorDepsWith, unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { makeTestResolvedWorkflow, makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { DuplicateScriptNameError } from '@archon/workflows/script-discovery';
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
  mockListResumableRunsByParentConversation,
  mockFindWorkflowRunsByIdPrefix,
  mockGetActiveSession,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetOrCreateConversation,
  mockGetPausedWorkflowRun,
  mockGetWorkflowRunDb,
  mockHandleCommand,
  mockStartWorkflow,
  realStartWorkflow,
  mockListCodebaseClaims,
  mockLoadConfig,
  mockLogger,
  mockMintTurnCredential,
  mockRevokeTurnCredential,
  mockSelectConversationProject,
  mockSendQuery,
  mockTransitionSession,
  mockUpdateWorkflowRun,
  operator,
  makeDispatchConversation,
  resetDispatchMocks,
} from '../test/orchestrator-agent-harness';
import { startOperatorDeps } from '../test/start-operator-deps';
import type { Codebase, IPlatformAdapter } from '../types';
import type { RunStarted } from '../operations/run-start-operation';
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

  // ─── chat commands in a directory that is gone (#8522) ──────────────────────

  describe('chat commands when the directory is gone', () => {
    const track = trackTempRoots();
    const project = makeCodebaseForSync();
    const publicThread = { messagePersistence: 'adapter', publicThreads: true } as const;

    beforeEach(() => {
      mockDiscoverWorkflowsWithConfig.mockClear();
      mockSelectConversationProject.mockClear();
      mockGetActiveSession.mockResolvedValue(null);
    });

    /** Send `message` in a conversation of `scoped`, with every path in `gone` missing. */
    async function send(
      message: string,
      where: { cwd?: string; scoped?: Codebase | null; gone: string[] },
      platform: IPlatformAdapter = makePlatform(),
      deps: OperatorDeps = unusedOperatorDeps
    ): Promise<string> {
      const scoped = where.scoped === undefined ? project : where.scoped;
      mockGetOrCreateConversation.mockResolvedValue(
        makeConversation({ codebase_id: scoped?.id ?? null, cwd: where.cwd ?? null })
      );
      mockGetCodebase.mockResolvedValue(scoped);
      mockExistsSync.mockImplementation((p: string) => !where.gone.includes(p));
      await handleMessage(platform, 'conv-1', message, { operatorDeps: deps, actor: operator });
      const calls = (platform.sendMessage as ReturnType<typeof mock>).mock.calls;
      return calls.map(call => call[1] as string).join('\n');
    }

    /** An empty real directory, and the path of a folder in it that does not exist. */
    async function missingFolder(): Promise<{ parent: string; folder: string }> {
      const parent = track(await mkdtemp(join(tmpdir(), 'archon-missing-project-')));
      return { parent, folder: join(parent, 'alpha') };
    }

    const commands = [
      '/workflow run hello',
      '/workflow list',
      '/workflow ls',
      '/workflow reload',
      '/commands',
      '/init',
    ];

    test.each(commands)('%s says the project is gone and how to move it', async command => {
      const sent = await send(command, { gone: [project.default_cwd] });

      expect(sent).toContain('project directory no longer exists');
      expect(sent).toContain(project.default_cwd);
      expect(sent).toContain('archon project move --project codebase-1');
      expect(mockDiscoverWorkflowsWithConfig).not.toHaveBeenCalled();
    });

    test.each(commands)('%s shows no server path on a public thread', async command => {
      const platform = { ...makePlatform(), capabilities: publicThread };
      const sent = await send(command, { gone: [project.default_cwd] }, platform);

      expect(sent).toContain('project directory no longer exists');
      expect(sent).toContain('archon project move --project codebase-1');
      expect(sent).not.toContain(project.default_cwd);
    });

    test('/init creates nothing where the project was', async () => {
      const { parent, folder } = await missingFolder();
      const scoped = { ...project, default_cwd: folder };
      const sent = await send('/init', { scoped, gone: [folder] });

      expect(sent).toContain('project directory no longer exists');
      expect(await readdir(parent)).toEqual([]);
    });

    test('/init creates nothing where a removed worktree was', async () => {
      const { parent, folder } = await missingFolder();
      const sent = await send('/init', { cwd: folder, gone: [folder] });

      expect(sent).toContain('working directory no longer exists');
      expect(await readdir(parent)).toEqual([]);
    });

    test('/init creates nothing at the stale path of a removed project', async () => {
      const { parent, folder } = await missingFolder();
      const sent = await send('/init', { scoped: null, cwd: folder, gone: [folder] });

      expect(sent).toContain('Failed to initialize');
      expect(await readdir(parent)).toEqual([]);
    });

    test('/setproject still switches to another project', async () => {
      const beta = makeCodebase({ id: 'beta-id', name: 'beta', default_cwd: '/repos/beta' });
      mockListCodebaseClaims.mockResolvedValue([project, beta]);
      await send('/setproject beta', { gone: [project.default_cwd] });

      expect(mockSelectConversationProject).toHaveBeenCalledWith('conv-1-db', 'beta-id', 'clear');
    });

    test('/workflow list still answers from a live cwd override', async () => {
      const sent = await send('/workflow list', {
        cwd: '/worktrees/healthy',
        gone: [project.default_cwd],
      });

      expect(sent).not.toContain('no longer exists');
      expect(mockDiscoverWorkflowsWithConfig).toHaveBeenCalledWith(
        '/worktrees/healthy',
        expect.any(Function)
      );
    });

    test('/workflow run still starts a bundled workflow when only the cwd override is gone', async () => {
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
        workflows: [makeTestWorkflowWithSource({ name: 'archon-plan' }, 'bundled')],
        errors: [],
      });
      const start = startOperatorDeps(project, makeConversation({ codebase_id: project.id }));
      await send(
        '/workflow run archon-plan',
        { cwd: '/worktrees/removed', gone: ['/worktrees/removed'] },
        makePlatform(),
        start.deps
      );

      expect(start.written).toHaveLength(1);
    });

    test('/workflow run is refused when the cwd override and the project are both gone', async () => {
      const sent = await send('/workflow run hello', {
        cwd: '/worktrees/removed',
        gone: ['/worktrees/removed', project.default_cwd],
      });

      expect(sent).toContain('project directory no longer exists');
    });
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
        const platform = {
          ...makePlatform(),
          capabilities: { messagePersistence: 'core', publicThreads: true } as const,
        };
        await handleMessage(platform, 'conv-1', 'hello', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });

        expect(mockSendQuery).not.toHaveBeenCalled();
        const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
        expect(sent).toContain('archon project move --project broken');
        expect(sent).not.toContain('code/broken');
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

  /** The agent calls `invoke_workflow` with each input in turn, then replies `reply`. */
  function agentInvokes(inputs: Record<string, unknown>[], sink: string[], reply = 'On it.'): void {
    mockSendQuery.mockImplementationOnce(async function* () {
      const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
      const tool = options.nativeTools.find(t => t.name === 'invoke_workflow');
      for (const input of inputs) sink.push(await tool!.handler(input));
      yield { type: 'agent_message_chunk', text: reply };
      yield { type: 'result', sessionId: 'session-1' };
    });
  }

  const launch = { workflow: 'test-workflow', project: 'test-repo', prompt: task };

  /** Deps that record the starts a launch in test-repo for the turn's conversation writes. */
  function launchStarts() {
    return startOperatorDeps(makeCodebase(), makeConversation());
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
            tool: 'invoke_workflow',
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
        for await (const chunk of provider.sendQuery(prompt, cwd, sessionId, options)) {
          expect(start.written).toHaveLength(0);
          yield chunk;
        }
      });
      const platform = makePlatform();
      platform.getStreamingMode.mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'fix the login bug', {
        operatorDeps: start.deps,
        actor: operator,
      });
      expect(server.processes[0].toolResponses[0].result).toMatchObject({
        success: true,
        contentItems: [{ text: expect.stringContaining('Queued test-workflow') }],
      });
      expect(start.written).toHaveLength(1);
      expect(start.written[0]?.bindings[0]?.startOverrides?.message).toBe(task);
    }
  );

  test.each(['stream', 'batch'] as const)(
    'Codex reports an unanswered invoke_workflow exception (%s)',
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
            tool: 'invoke_workflow',
            arguments: launch,
          },
        ],
        notifications: [
          itemCompleted({
            type: 'dynamicToolCall',
            id: 'failure',
            tool: 'invoke_workflow',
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
      mockSendQuery.mockImplementationOnce(async function* (...args) {
        mockListCodebaseClaims.mockRejectedValueOnce(new Error('registry unavailable'));
        yield* provider.sendQuery(...args);
      });
      const start = launchStarts();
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

  test('scoped and unscoped chats get the same tools: launch and every operator operation a model may call', async () => {
    const { operatorOperations } = await import('../operations/operator-operations');
    const { modelOperationNames } = await import('./operation-tools');
    const chatTools = ['invoke_workflow', ...modelOperationNames(operatorOperations)];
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

  test('a launch dispatches the typed prompt verbatim after the turn, and names its run to the caller', async () => {
    const results: string[] = [];
    const started: RunStarted[] = [];
    const start = launchStarts();
    agentInvokes([launch], results);
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      onRunStarted: run => started.push(run),
    });

    expect(results[0]).toContain('Queued test-workflow on test-repo');
    // As a typed start does, so a chat host can mark the message that started the run.
    expect(started.map(run => run.runId)).toEqual([start.runId]);
    expect(start.written).toHaveLength(1);
    expect(start.written[0]?.bindings[0]?.startOverrides?.message).toBe(task);
  });

  test('inputs supplied on the launch reach the start', async () => {
    const results: string[] = [];
    const start = launchStarts();
    agentInvokes([{ ...launch, inputs: '{"base_branch":"dev"}' }], results);
    await handleMessage(makePlatform(), 'conv-1', 'release from dev', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(results[0]).toContain('with inputs: base_branch=dev');
    expect(start.written[0]?.bindings[0]?.launch.inputs).toEqual({ base_branch: 'dev' });
  });

  test('a launch from a conversation about a pull request starts on its head', async () => {
    const pullRequest = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 42 };
    const start = launchStarts();
    agentInvokes([launch], []);
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      pullRequest,
    });

    expect(start.written[0]?.bindings[0]?.checkoutPr).toEqual(pullRequest);
  });

  test('a launch sees a project registered earlier in the same turn', async () => {
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    const results: string[] = [];
    mockSendQuery.mockImplementationOnce(async function* () {
      const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
      mockListCodebaseClaims.mockImplementation(() => Promise.resolve([makeCodebase()]));
      results.push(
        await options.nativeTools.find(t => t.name === 'invoke_workflow')!.handler(launch)
      );
      yield { type: 'result', sessionId: 'session-1' };
    });
    const start = launchStarts();
    await handleMessage(makePlatform(), 'conv-1', 'clone and fix', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(results[0]).toContain('Queued test-workflow on test-repo');
    expect(start.written).toHaveLength(1);
  });

  test('a second launch in the same turn is refused and only the first dispatches', async () => {
    const results: string[] = [];
    const start = launchStarts();
    agentInvokes([launch, { ...launch, prompt: 'something else' }], results);
    const outcome = await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(outcome).toBe('answered');
    expect(results[1]).toContain('Only one workflow launch per reply');
    expect(start.written).toHaveLength(1);
    expect(start.written[0]?.bindings[0]?.startOverrides?.message).toBe(task);
  });

  test.each(['stream', 'batch'] as const)(
    'a turn that ends in an error result fails its message and drops its queued launch (%s)',
    async mode => {
      mockSendQuery.mockImplementationOnce(async function* () {
        const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
        await options.nativeTools.find(t => t.name === 'invoke_workflow')!.handler(launch);
        yield { type: 'result', isError: true, errorSubtype: 'error_max_turns' };
      });
      const start = launchStarts();
      const platform = makePlatform();
      platform.getStreamingMode.mockReturnValue(mode);
      const outcome = await handleMessage(platform, 'conv-1', 'fix the login bug', {
        operatorDeps: start.deps,
        actor: operator,
      });

      expect(outcome).toBe('failed');
      expect(start.written).toHaveLength(0);
    }
  );

  test('a turn that throws after queueing a launch dispatches nothing', async () => {
    mockSendQuery.mockImplementationOnce(async function* () {
      const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
      await options.nativeTools.find(t => t.name === 'invoke_workflow')!.handler(launch);
      yield { type: 'agent_message_chunk', text: 'On it.' };
      throw new Error('provider crashed');
    });
    const start = launchStarts();
    await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(0);
  });

  test('a turn the operator stops after queueing a launch dispatches nothing', async () => {
    const controller = new AbortController();
    mockSendQuery.mockImplementationOnce(async function* () {
      const options = mockSendQuery.mock.calls.at(-1)?.[3] as { nativeTools: NativeTool[] };
      await options.nativeTools.find(t => t.name === 'invoke_workflow')!.handler(launch);
      yield { type: 'agent_message_chunk', text: 'On it.' };
      controller.abort();
      throw new Error('Query aborted');
    });
    const start = launchStarts();
    const outcome = await handleMessage(makePlatform(), 'conv-1', 'fix the login bug', {
      operatorDeps: start.deps,
      actor: operator,
      abortSignal: controller.signal,
    });

    // The operator chose to stop it: not a failure.
    expect(outcome).toBe('answered');
    expect(start.written).toHaveLength(0);
  });
});

// ─── Removed chat commands ──────────────────────────────────────────────────

describe('removed chat commands', () => {
  beforeEach(resetDispatchMocks);

  test.each([
    ['/worktree list', 'archon isolation list'],
    ['/workflow cancel abc', 'archon workflow cancel --run <run-id>'],
  ])('%s is answered with the CLI command, without an AI turn', async (command, cli) => {
    mockSendQuery.mockClear();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', command, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).not.toHaveBeenCalled();
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0][1] as string;
    expect(sent).toContain('Unknown command');
    expect(sent).toContain(cli);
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
    mockListResumableRunsByParentConversation.mockReset();
    mockListResumableRunsByParentConversation.mockImplementation(() => Promise.resolve([]));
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

  // ── The removed behaviour: prose no longer decides the gate ────────────────

  test('a rejecting message is never recorded as an approval', async () => {
    arrangeGatedChat();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'no, stop — why is it editing the schema?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // An objection once resolved the pause as approved; now only the agent answers it.
    expect(mockSendQuery).toHaveBeenCalled();
  });

  // ── The pause reaches the agent as context ─────────────────────────────────

  test('an open attention wait is handed to the agent as prompt context', async () => {
    arrangeGatedChat();

    await handleMessage(makePlatform(), 'conv-1', 'what would that change?', {
      operatorDeps: unusedOperatorDeps,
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
      operatorDeps: unusedOperatorDeps,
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
      operatorDeps: unusedOperatorDeps,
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
    expect(mockHandleCommand).toHaveBeenCalledWith(conversation, '   /status', operator, platform);
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', 'status ok');
  });

  test('delivers path-free duplicate-script replies on public threads and full paths privately', async (): Promise<void> => {
    const conversation = makeConversation({ codebase_id: 'codebase-1' });
    const codebase = makeCodebase({ id: 'codebase-1', default_cwd: '/srv/secret/repo' });
    const cause = new DuplicateScriptNameError(
      'dup',
      '/srv/secret/.archon/scripts/dup.py',
      '/srv/secret/.archon/scripts/dup.ts'
    );
    const dupError = {
      filename: 'dupflow.yaml',
      workflowName: 'dupflow',
      error: `Script discovery failed: ${cause.message}`,
      publicError:
        'Script discovery failed: Duplicate script name "dup": two script files share this name. Script names must be unique across extensions.',
      errorType: 'read_error' as const,
      cause,
    };

    for (const command of ['/workflow list', '/workflow reload', '/workflow run dupflow']) {
      // Public thread (e.g. GitHub): must hide server paths in sendMessage
      mockGetOrCreateConversation.mockResolvedValueOnce(conversation);
      mockGetCodebase.mockResolvedValueOnce(codebase);
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [], errors: [dupError] });
      const publicPlatform = {
        ...makePlatform(),
        capabilities: { messagePersistence: 'core', publicThreads: true } as const,
      };
      if (command.startsWith('/workflow run ')) {
        mockStartWorkflow.mockImplementationOnce(realStartWorkflow);
      }
      await handleMessage(publicPlatform, 'conv-public', command, {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      const publicSent = String(publicPlatform.sendMessage.mock.calls[0]?.[1] ?? '');
      expect(publicSent).toContain('Duplicate script name "dup"');
      expect(publicSent).not.toContain('/srv/secret');

      // Non-publicThreads platform: keeps full path details in sendMessage
      mockGetOrCreateConversation.mockResolvedValueOnce(conversation);
      mockGetCodebase.mockResolvedValueOnce(codebase);
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [], errors: [dupError] });
      const privatePlatform = makePlatform();
      if (command.startsWith('/workflow run ')) {
        mockStartWorkflow.mockImplementationOnce(realStartWorkflow);
      }
      await handleMessage(privatePlatform, 'conv-private', command, {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      const privateSent = String(privatePlatform.sendMessage.mock.calls[0]?.[1] ?? '');
      expect(privateSent).toContain('/srv/secret/.archon/scripts/dup.py');
    }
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

  test('refuses, saying so in public too, when the provider cannot be given it', async () => {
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
          publicMessage: expect.stringContaining('Ask an admin to choose an assistant'),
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
