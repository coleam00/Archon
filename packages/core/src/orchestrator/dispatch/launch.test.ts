// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type * as WorkflowExecutor from '@archon/workflows/executor';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import type { PreparedWorkflowSource } from '@archon/workflows/run-source';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { IWorkflowStore } from '@archon/workflows/store';
import { testRunOwnerLease } from '@archon/workflows/store-conformance';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import {
  makeTestResolvedWorkflow,
  withObservableCapturedSource,
} from '@archon/workflows/test-utils';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import type * as RunLiveOwnerModule from '../../services/run-live-owner';
import { makeCodebase, makeConversation, makeRun } from '../../test/orchestrator-agent-fixtures';
import { MockPlatformAdapter } from '../../test/mocks/platform';
import type { IPlatformAdapter, MessageMetadata } from '../../types';
import type * as IsolationResolverModule from './isolation-resolver';

// ─── Mocks: each spreads the real module and replaces only its I/O ───────────

const runLiveOwnerCalls: string[] = [];
const mockCloseRunLiveOwner = mock(async () => {
  runLiveOwnerCalls.push('close');
});
const realRunLiveOwner = { ...(await import('../../services/run-live-owner')) };
mock.module('../../services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: mock<typeof RunLiveOwnerModule.startRunLiveOwner>(async runId => {
    runLiveOwnerCalls.push(`start:${runId}`);
    return {
      lease: testRunOwnerLease(runId),
      close: mockCloseRunLiveOwner,
      isStopRequested: () => false,
      registerTerminationPreparation: () => () => undefined,
    };
  }),
}));

const mockUpdateConversation = mock(async () => {});
const mockGetOrCreateConversation = mock(async (_platformType: string, _platformId: string) =>
  makeConversation({ id: 'worker-db', platform_conversation_id: 'mock-worker-1' })
);
// The thread as it is when the run's checkout is resolved: an earlier start bound a checkout.
const mockGetConversationById = mock(async (id: string) =>
  makeConversation({ id, codebase_id: 'codebase-1', isolation_env_id: 'bound-later' })
);
const realConversations = { ...(await import('../../db/conversations')) };
mock.module('../../db/conversations', () => ({
  ...realConversations,
  getConversationById: mockGetConversationById,
  getOrCreateConversation: mockGetOrCreateConversation,
  updateConversation: mockUpdateConversation,
}));

const mockCreateWorkflowRun = mock<IWorkflowStore['createWorkflowRun']>(async input => {
  runLiveOwnerCalls.push('create');
  return makeRun({ id: input.id ?? 'run', status: 'pending', metadata: input.metadata ?? {} });
});
const mockFailWorkflowRun = mock<IWorkflowStore['failWorkflowRun']>(async () => ({
  failed: true,
}));

/** One executed node that is not an AI node: the run recorded no spend for a card to report. */
function executedNonAiNodeEvent(runId: string): WorkflowEventRow {
  const started = startNodeExecution({
    runId,
    path: 'build',
    node: { id: 'build', kind: 'exec', runtime: 'sh', script: 'true' },
    invocation: newNodeInvocation(),
  });
  return {
    ...serializeNodeStateRecord(finishNodeExecution(started, { status: 'completed' })),
    id: 'build',
    created_at: '2026-11-25T00:00:00Z',
    step_index: 0,
  };
}

const realStoreAdapter = { ...(await import('../../workflows/store-adapter')) };
mock.module('../../workflows/store-adapter', () => ({
  ...realStoreAdapter,
  createWorkflowDeps: () => ({
    store: {
      createWorkflowRun: mockCreateWorkflowRun,
      failWorkflowRun: mockFailWorkflowRun,
      updateWorkflowRun: async () => {},
      // An unsuccessful run reads as failed; the thread integration test covers a cancel.
      getWorkflowRunStatus: async () => 'failed',
      // The executor is mocked, so no AI node ran and a settled card carries no usage block.
      getWorkflowRun: async (id: string) => makeRun({ id, status: 'completed' }),
      getWorkflowRunsByIds: async () => [],
      listUsageHistories: async (ids: readonly string[]) =>
        new Map(ids.map(id => [id, [executedNonAiNodeEvent(id)]])),
    },
  }),
}));

const mockResolveIsolation = mock<typeof IsolationResolverModule.validateAndResolveIsolation>(
  async () => ({
    status: 'existing',
    cwd: '/wt/thread',
    env: makeEnv({ id: 'thread-env', working_path: '/wt/thread' }),
  })
);
const realIsolationResolver = { ...(await import('./isolation-resolver')) };
mock.module('./isolation-resolver', () => ({
  ...realIsolationResolver,
  validateAndResolveIsolation: mockResolveIsolation,
}));

const mockExecuteWorkflow = mock<typeof WorkflowExecutor.executeWorkflow>(
  async (): Promise<WorkflowExecutionResult> => ({
    success: true,
    workflowRunId: 'prepared-run-id',
    summary: 'the last node said this',
  })
);
const realExecutor = { ...(await import('@archon/workflows/executor')) };
mock.module('@archon/workflows/executor', () => ({
  ...realExecutor,
  executeWorkflow: mockExecuteWorkflow,
}));

const realRunSource = { ...(await import('@archon/workflows/run-source')) };
mock.module('@archon/workflows/run-source', () => ({
  ...realRunSource,
  finalizeWorkflowSource: async (_deps: unknown, source: PreparedWorkflowSource) => source,
}));

const { launchRun } = await import('./launch');
const { createDispatchScope } = await import('./scope');
const { IsolationBlockedError } = await import('@archon/isolation');

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeEnv(overrides: Partial<IsolationEnvironmentRow> = {}): IsolationEnvironmentRow {
  return {
    id: 'env-1',
    codebase_id: 'codebase-1',
    workflow_type: 'issue',
    workflow_id: '42',
    provider: 'worktree',
    working_path: '/wt/issue-42',
    branch_name: 'issue-42',
    status: 'active',
    created_at: new Date(),
    created_by_platform: 'mock',
    created_by_user_id: null,
    metadata: {},
    ...overrides,
  };
}

function preparedSource(): PreparedWorkflowSource {
  const config = { load_default_workflows: true, load_default_commands: true };
  const anchor = { root: '/capture', digest: 'test-digest', config };
  return {
    runId: 'prepared-run-id',
    origin: '/origin',
    manifest: {
      version: 1,
      engine_version: 'test',
      origin: '/origin',
      captured_at: '2026-12-08T00:00:00.000Z',
      digest: 'test-digest',
      file_count: 0,
      byte_count: 0,
      scopes: [],
      source_config: config,
    },
    anchor,
    roots: {
      project: '/capture/project',
      globalWorkflows: '/capture/global/workflows',
      globalCommands: '/capture/global/commands',
      globalScripts: '/capture/global/scripts',
      bundledWorkflows: '/capture/bundled/workflows',
      bundledCommands: '/capture/bundled/commands/defaults',
      installed: { kind: 'captured', captureRoot: '/capture' },
      kind: 'captured',
      anchor,
    },
  };
}

/** The web's shape: a platform that shows worker conversations. */
class WorkerPlatform extends MockPlatformAdapter {
  finalized = false;
  prepareBackgroundConversation = mock<
    NonNullable<IPlatformAdapter['prepareBackgroundConversation']>
  >(async () => async () => {
    this.finalized = true;
  });
  sendStructuredEvent = mock<NonNullable<IPlatformAdapter['sendStructuredEvent']>>(async () => {});
}

const capturedSourceOwnerCalls: string[] = [];

/** Launch one run, returning once it is detached; `settled` waits for the detached half. */
async function launch(
  platform: IPlatformAdapter,
  overrides: {
    worktreeEnabled?: false;
    inputs?: Record<string, string>;
    adoptedEnvironment?: IsolationEnvironmentRow;
    isolationHints?: { workflowType: 'issue'; workflowId: string };
    actor?: { kind: 'user'; userId: string };
  } = {}
): Promise<{ settled: () => Promise<void>; reported: unknown[] }> {
  const detached: Promise<void>[] = [];
  const reported: unknown[] = [];
  const workflow = makeTestResolvedWorkflow({
    name: 'wf',
    nodes: [],
    ...(overrides.worktreeEnabled === false ? { worktree: { enabled: false } } : {}),
  });
  await withObservableCapturedSource(capturedSourceOwnerCalls, owner => {
    const scope = createDispatchScope({
      owner,
      platform,
      conversationId: 'thread-1',
      conversation: makeConversation({ id: 'thread-db', codebase_id: 'codebase-1' }),
      codebase: makeCodebase(),
      request: { kind: 'start', definition: workflow, args: 'run it' },
      actor: overrides.actor ?? { kind: 'operator' },
      isolationHints: overrides.isolationHints,
      options: {
        reportLaunch: outcome => {
          reported.push({ ...outcome, executed: mockExecuteWorkflow.mock.calls.length > 0 });
        },
        onRunDetached: ({ settled }) => {
          detached.push(settled);
        },
      },
    });
    return launchRun(scope, {
      workflow,
      captured: { preparedSource: preparedSource(), workflow },
      adoptedEnvironment: overrides.adoptedEnvironment,
      adoptionLane: undefined,
      preparedAiConfiguration: {
        config: {},
        aiConfigurationSnapshot: {},
      } as unknown as Parameters<typeof launchRun>[1]['preparedAiConfiguration'],
      inputs: overrides.inputs,
      landing: undefined,
    });
  });
  return {
    settled: async () => {
      await Promise.all(detached);
    },
    reported,
  };
}

function sent(
  platform: MockPlatformAdapter
): { to: string; text: string; meta?: MessageMetadata }[] {
  return platform.sendMessage.mock.calls.map(([to, text, meta]) => ({ to, text, meta }));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('launchRun', () => {
  beforeEach(() => {
    runLiveOwnerCalls.length = 0;
    capturedSourceOwnerCalls.length = 0;
    for (const m of [
      mockCloseRunLiveOwner,
      mockUpdateConversation,
      mockGetOrCreateConversation,
      mockCreateWorkflowRun,
      mockFailWorkflowRun,
      mockResolveIsolation,
      mockExecuteWorkflow,
    ])
      m.mockClear();
    delete process.env.ARCHON_PUBLIC_URL;
  });
  afterEach(() => {
    delete process.env.ARCHON_PUBLIC_URL;
  });

  test("a thread's run lives in the thread: its conversation, its checkout and its notices", async () => {
    const platform = new MockPlatformAdapter();
    const hints = { workflowType: 'issue', workflowId: '42' } as const;
    const { settled } = await launch(platform, { isolationHints: hints });
    await settled();

    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    const [conversation, , , messagesTo, passedHints] = mockResolveIsolation.mock.calls[0] ?? [];
    expect(conversation?.id).toBe('thread-db');
    // Resolved detached, so it reads the thread's binding then, not the message's snapshot.
    expect(conversation?.isolation_env_id).toBe('bound-later');
    expect(messagesTo).toBe('thread-1');
    expect(passedHints).toEqual(hints);
    const [, , conversationId, cwd, , , origin] = mockExecuteWorkflow.mock.calls[0] ?? [];
    expect(conversationId).toBe('thread-1');
    expect(cwd).toBe('/wt/thread');
    const threadOrigin = { conversationId: 'thread-db', parentConversationId: 'thread-db' };
    expect(origin).toMatchObject(threadOrigin);
    expect(mockCreateWorkflowRun.mock.calls[0]?.[0].origin).toMatchObject(threadOrigin);

    const messages = sent(platform);
    expect(messages.map(m => m.to)).toEqual(['thread-1', 'thread-1']);
    expect(messages[0]?.text).toBe(
      '🚀 Started **wf**, run `prepared-run-id`.\n' +
        'No console link: set ARCHON_PUBLIC_URL to link runs here.\n' +
        'Cancel it: `archon workflow cancel prepared-run-id`'
    );
    // The thread gets the run's own result, as every chat does.
    expect(messages[1]).toEqual({
      to: 'thread-1',
      text: 'the last node said this',
      meta: {
        category: 'workflow_result',
        segment: 'new',
        workflowResult: { workflowName: 'wf', runId: 'prepared-run-id' },
      },
    });
  });

  test("a thread switched to another project while the run waited does not lend it that project's checkout", async () => {
    mockGetConversationById.mockImplementationOnce(async (id: string) =>
      makeConversation({ id, codebase_id: 'codebase-2', isolation_env_id: 'other-project-env' })
    );
    const hints = { workflowType: 'issue', workflowId: '42' } as const;
    const { settled } = await launch(new MockPlatformAdapter(), { isolationHints: hints });
    await settled();

    // The run resolves its own project's checkout from the thread's hints, not the binding.
    const [conversation, codebase, , , passedHints] = mockResolveIsolation.mock.calls[0] ?? [];
    expect(conversation).toMatchObject({ codebase_id: 'codebase-1', isolation_env_id: null });
    expect(codebase?.id).toBe('codebase-1');
    expect(passedHints).toEqual(hints);
  });

  test('with ARCHON_PUBLIC_URL set, the notice and the result link the run in the console', async () => {
    process.env.ARCHON_PUBLIC_URL = 'https://archon.example.com/tools/';
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform);
    await settled();

    const link = 'View it: https://archon.example.com/tools/console/r/prepared-run-id';
    const [notice, result] = sent(platform);
    expect(notice?.text.split('\n')).toContain(link);
    expect(result?.text.split('\n')).toContain(link);
  });

  test('an ARCHON_PUBLIC_URL that is not an http(s) URL fails the start and its run', async () => {
    process.env.ARCHON_PUBLIC_URL = 'archon.example.com';
    const platform = new MockPlatformAdapter();
    await expect(launch(platform)).rejects.toThrow('ARCHON_PUBLIC_URL must be an http(s) URL');
    expect(mockFailWorkflowRun.mock.calls[0]?.[2]).toEqual({ exitReason: 'launch_failed' });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test("a worker's run gets a hidden worker conversation, a task worktree of its own and the summary", async () => {
    const platform = new WorkerPlatform();
    mockResolveIsolation.mockResolvedValueOnce({
      status: 'new',
      cwd: '/wt/task',
      env: makeEnv({ id: 'task-env', working_path: '/wt/task' }),
      cutFromCommit: 'abc123',
    });
    const { settled } = await launch(platform, {
      isolationHints: { workflowType: 'issue', workflowId: '42' },
    });
    await settled();

    expect(mockUpdateConversation).toHaveBeenCalledWith('worker-db', {
      cwd: '/repos/test-repo',
      codebase_id: 'codebase-1',
      hidden: true,
    });
    const workerId = mockGetOrCreateConversation.mock.calls[0]?.[1] ?? '';
    expect(workerId).toStartWith('mock-worker-');
    const [conversation, , , , hints] = mockResolveIsolation.mock.calls[0] ?? [];
    expect(conversation?.id).toBe('worker-db');
    // The platform's reuse hints belong to the thread, not to the worker's task checkout.
    expect(hints).toEqual({ workflowType: 'task', workflowId: workerId });
    const [, , conversationId, cwd, , , origin, opts] = mockExecuteWorkflow.mock.calls[0] ?? [];
    expect(conversationId).toBe(workerId);
    expect(cwd).toBe('/wt/task');
    expect(origin).toMatchObject({
      conversationId: 'worker-db',
      parentConversationId: 'thread-db',
    });
    expect(opts?.cutFromCommit).toBe('abc123');
    expect(platform.prepareBackgroundConversation).toHaveBeenCalledWith({
      workerConversationId: workerId,
      parentConversationId: 'thread-1',
    });
    expect(platform.finalized).toBe(true);
    const workflowDispatch = { workerConversationId: workerId, workflowName: 'wf' };
    expect(platform.sendStructuredEvent).toHaveBeenCalledWith('thread-1', {
      type: 'workflow_dispatch',
      ...workflowDispatch,
    });
    const [notice, result] = sent(platform);
    expect(notice?.meta?.workflowDispatch).toEqual(workflowDispatch);
    expect(result?.text).toBe('the last node said this');
  });

  test.each<[string, WorkflowExecutionResult, string | undefined]>([
    [
      'a failure',
      { success: false, workflowRunId: 'prepared-run-id', error: 'node broke' },
      'Workflow **wf** failed: node broke',
    ],
    [
      'success without a summary',
      { success: true, workflowRunId: 'prepared-run-id' },
      'Workflow **wf** finished.',
    ],
    ['a pause', { success: true, paused: true, workflowRunId: 'prepared-run-id' }, undefined],
    [
      'its own cancel node',
      {
        success: true,
        workflowRunId: 'prepared-run-id',
        cancelledByNode: { nodeId: 'stop', reason: 'nothing to do' },
      },
      'stop',
    ],
  ])("a thread's run that ends in %s", async (_label, result, card) => {
    mockExecuteWorkflow.mockResolvedValueOnce(result);
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform);
    await settled();

    const after = sent(platform).slice(1);
    if (card === undefined) expect(after).toEqual([]);
    else expect(after[0]?.text).toContain(card);
  });

  test('the run is owned and published before it is reported, and reported before it executes', async () => {
    const platform = new MockPlatformAdapter();
    const { settled, reported } = await launch(platform, { inputs: { issue: '42' } });
    expect(reported).toEqual([{ started: true, runId: 'prepared-run-id', executed: false }]);
    await settled();

    expect(runLiveOwnerCalls).toEqual(['start:prepared-run-id', 'create', 'close']);
    expect(mockCreateWorkflowRun.mock.calls[0]?.[0].metadata).toMatchObject({
      inputs: { issue: '42' },
    });
    // The capture is retained on the run before the dispatch's owner lets go of it.
    expect(capturedSourceOwnerCalls).toEqual(['hold:/capture', 'adopt']);
  });

  test('a workflow without worktrees runs in the project checkout, unisolated', async () => {
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform, { worktreeEnabled: false });
    await settled();

    expect(mockResolveIsolation).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow.mock.calls[0]?.[3]).toBe('/repos/test-repo');
  });

  test('an adopted worktree is inherited as-is', async () => {
    const platform = new MockPlatformAdapter();
    const adopted = makeEnv({ id: 'adopted-env', working_path: '/wt/adopted' });
    const { settled } = await launch(platform, { adoptedEnvironment: adopted });
    await settled();

    expect(mockResolveIsolation).not.toHaveBeenCalled();
    expect(mockUpdateConversation).toHaveBeenCalledWith('thread-db', {
      cwd: '/wt/adopted',
      isolation_env_id: 'adopted-env',
    });
    const [, , , cwd, , , , opts] = mockExecuteWorkflow.mock.calls[0] ?? [];
    expect(cwd).toBe('/wt/adopted');
    expect(opts?.worktreeEnvId).toBe('adopted-env');
  });

  test.each([
    ['a blocked checkout', new IsolationBlockedError('blocked', 'creation_failed')],
    ['a checkout that cannot be prepared', new Error('disk full')],
  ])('%s is prepared after the start returns, and fails the run once', async (_label, error) => {
    let release = (): void => undefined;
    mockResolveIsolation.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          release = () => reject(error);
        })
    );
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform);
    // The start was announced while the checkout is still being prepared.
    expect(sent(platform)).toHaveLength(1);
    release();
    await settled();

    expect(mockFailWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockFailWorkflowRun.mock.calls[0]?.[1]).toBe(error.message);
    expect(mockFailWorkflowRun.mock.calls[0]?.[2]).toEqual({ exitReason: 'launch_failed' });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(runLiveOwnerCalls).toEqual(['start:prepared-run-id', 'create', 'close']);
    expect(sent(platform).at(-1)).toMatchObject({
      to: 'thread-1',
      text: `Workflow **wf** failed: ${error.message}`,
    });
  });

  test('the run records the user who started it as its initiator', async () => {
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform, { actor: { kind: 'user', userId: 'user-7' } });
    await settled();

    expect(mockCreateWorkflowRun.mock.calls[0]?.[0].origin).toMatchObject({ userId: 'user-7' });
  });

  test('a lost terminal write is reported with how to check the run, and not written again', async () => {
    mockExecuteWorkflow.mockRejectedValueOnce(new TerminalStatusWriteError(new Error('db gone')));
    const platform = new MockPlatformAdapter();
    const { settled } = await launch(platform);
    await settled();

    expect(sent(platform).at(-1)?.text).toContain('`archon workflow get prepared-run-id`');
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(runLiveOwnerCalls.filter(call => call === 'close')).toHaveLength(1);
  });
});
