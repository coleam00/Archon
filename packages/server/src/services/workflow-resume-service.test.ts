import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { dirname } from 'node:path';
import { testRunOwnerLease } from '@archon/workflows/store-conformance';
import { captureLogLines } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import {
  ResumeCheckoutReleasedError,
  RunLimitError,
  WorkflowNotResumableError,
  WorkflowResourceBusyError,
} from '@archon/workflows/store';
import type { getConversationById } from '@archon/core/db/conversations';
import type { resolveRunWorkflow } from '@archon/core/workflows/resolve-run-workflow';
import {
  WorkflowSourceGoneError,
  WorkflowSourceIntegrityError,
  WorkflowSourceUnavailableError,
  capturedSourceFailureMessage,
} from '@archon/workflows/run-source';
import { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import { wakeDueWorkflowContinuations } from '@archon/core/workflows/continuation-resume';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';

const mockListDueWorkflowContinuations = mock(async () => [] as WorkflowRun[]);
const mockDeferWorkflowContinuation = mock(async () => undefined);
type ResumeConversation = Pick<
  NonNullable<Awaited<ReturnType<typeof getConversationById>>>,
  'platform_type' | 'platform_conversation_id'
>;
const mockGetConversationById = mock(async (_id: string) => null as ResumeConversation | null);
const mockAddMessage = mock<IWorkflowHostStore['messages']['addMessage']>(
  async (conversationId, role, content, metadata) => ({
    id: 'recorded-message',
    conversation_id: conversationId,
    role,
    content,
    metadata: JSON.stringify(metadata ?? {}),
    user_id: null,
    created_at: '2026-08-24T10:00:00.000Z',
  })
);
const mockResumeWorkflow = mock<IWorkflowStore['getWorkflowRun']>(async (_runId: string) => {
  throw new Error('unused');
});
const mockResolveRunWorkflow = mock<typeof resolveRunWorkflow>(async () => ({
  ok: false,
  message: 'unused',
}));
const mockHydrateResumableRun = mock<
  typeof import('@archon/workflows/run-resume')['hydrateResumableRun']
>(async () => {
  throw new Error('unused');
});
const mockExecuteWorkflow = mock<typeof import('@archon/workflows/executor')['executeWorkflow']>(
  async () => ({
    success: true,
    workflowRunId: 'run-1',
    summary: 'done',
  })
);
const runLiveOwnerCalls: string[] = [];
const mockCloseRunLiveOwner = mock(async () => {
  runLiveOwnerCalls.push('close');
});
const mockStartRunLiveOwner = mock<
  typeof import('@archon/core/services/run-live-owner')['startRunLiveOwner']
>(async runId => {
  runLiveOwnerCalls.push(`start:${runId}`);
  return {
    lease: testRunOwnerLease(runId),
    close: mockCloseRunLiveOwner,
    isStopRequested: () => false,
    registerTerminationPreparation: () => () => undefined,
  };
});
const mockStoreFailWorkflowRun = mock<IWorkflowStore['failWorkflowRun']>(async () => ({
  failed: true,
}));
const mockGetWorkflowRunStatus = mock<IWorkflowStore['getWorkflowRunStatus']>(
  async () => 'running'
);
const mockWorkflowDeps = {
  store: {
    getWorkflowRun: mockResumeWorkflow,
    readCheckoutRefusal: async () => undefined,
    failWorkflowRun: mockStoreFailWorkflowRun,
    getWorkflowRunStatus: mockGetWorkflowRunStatus,
    listCheckoutPaths: async () => [],
  },
} as unknown as WorkflowDeps;
mock.module('@archon/core/workflows/resolve-run-workflow', () => ({
  resolveRunWorkflow: mockResolveRunWorkflow,
}));
const realResumeAi = { ...(await import('@archon/core/workflows/resume-ai')) };
mock.module('@archon/core/workflows/resume-ai', () => ({
  ...realResumeAi,
  assertResumeAiReady: async () => {},
}));
const realRunLiveOwner = { ...(await import('@archon/core/services/run-live-owner')) };
mock.module('@archon/core/services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: mockStartRunLiveOwner,
  RunLiveOwnerAlreadyOwnedError: class extends Error {},
}));
mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  getConversationById: mockGetConversationById,
}));
mock.module('@archon/paths', () => ({
  createLogger: () => ({
    debug: mock(() => undefined),
    info: mock(() => undefined),
    warn: mock(() => undefined),
    error: mock(() => undefined),
  }),
  getArchonWorkspacesPath: () => '/tmp/workspaces',
}));
mock.module('@archon/workflows/run-source', () => ({
  WorkflowSourceGoneError,
  WorkflowSourceUnavailableError,
  capturedSourceFailureMessage,
  resolveContinuationWorkflow: mock(async () => undefined),
}));
mock.module('@archon/workflows/executor', () => ({
  executeWorkflow: mockExecuteWorkflow,
}));
mock.module('@archon/workflows/run-resume', () => ({
  hydrateResumableRun: mockHydrateResumableRun,
}));

import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';

import { resumeWorkflowRunFromServer } from './workflow-resume-service';
import {
  deliveryForConversation,
  runDeliveryTarget,
  runHistoryConversationId,
} from './run-delivery';

/** A directory that exists, for a run's worktree; execution is mocked, so nothing writes to it. */
const TEST_WORKTREE = import.meta.dir;
/** Another directory that exists, for a run row that moved since it was selected. */
const REFRESHED_WORKTREE = dirname(import.meta.dir);

const { InProcessWorkflowEngine } = await import('@archon/workflows/in-process-engine');
const host = {
  deps: mockWorkflowDeps,
  records: {
    codebases: { getCodebase: async () => null },
    conversations: { getConversationById: async (id: string) => mockGetConversationById(id) },
    messages: { addMessage: mockAddMessage },
  },
  engine: new InProcessWorkflowEngine(mockWorkflowDeps),
} as unknown as import('@archon/core/workflows/host-store').WorkflowHost;

function run(
  id: string,
  status: 'paused' | 'failed',
  metadata: Record<string, unknown>
): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id,
    workflow_name: 'deliver',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status,
    outcome: null,
    completed_outcome: null,
    user_message: 'deliver',
    metadata,
    active_phase_started_at: null,
    started_at: new Date('2026-08-24T10:00:00.000Z'),
    completed_at: status === 'failed' ? new Date('2026-08-24T10:01:00.000Z') : null,
    last_activity_at: null,
    working_path: TEST_WORKTREE,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
}

type Hydrated = Awaited<
  ReturnType<typeof import('@archon/workflows/run-resume')['hydrateResumableRun']>
>;

/** The store returns `row` and its recorded workflow resolves; the test decides the claim. */
function resolvable(row: WorkflowRun): void {
  mockResumeWorkflow.mockResolvedValueOnce(row);
  mockResolveRunWorkflow.mockResolvedValueOnce({
    ok: true,
    workflow: makeTestResolvedWorkflow({ name: 'deliver' }),
    source: undefined,
  });
}

function hydrated(
  row: WorkflowRun,
  resumeCause: Hydrated['resumeCause'] = 'continue_after_wait'
): Hydrated {
  return {
    preCreatedRun: { ...row, status: 'running' },
    priorCompletedNodes: new Map(),
    priorFailedNodes: new Map(),
    resumeCause,
    claimedByHand: true,
    priorUsage: { costUsd: 0 },
    priorNodeSessions: [],
  };
}

/** As `resolvable`, and the claim succeeds. */
function admit(row: WorkflowRun, resumeCause?: Hydrated['resumeCause']): void {
  resolvable(row);
  mockHydrateResumableRun.mockResolvedValueOnce(hydrated(row, resumeCause));
}

function testPlatform(platformType = 'web') {
  return {
    sendMessage: mock(async () => undefined),
    getStreamingMode: () => 'batch' as const,
    getPlatformType: () => platformType,
  } satisfies IWorkflowPlatform;
}

// Result cards end with the run's console link; pin it so no ambient value changes them.
const savedPublicUrl = process.env.ARCHON_PUBLIC_URL;
beforeEach(() => {
  process.env.ARCHON_PUBLIC_URL = 'https://archon.example.test';
  setPlatformPolicies(defaultPlatformPolicies);
});
afterEach(() => {
  if (savedPublicUrl === undefined) delete process.env.ARCHON_PUBLIC_URL;
  else process.env.ARCHON_PUBLIC_URL = savedPublicUrl;
});

interface ResultCard {
  to: string;
  /** The card's first line: the result itself, before the console link. */
  result: string;
  runId: string | undefined;
}

/** The result cards a platform was sent. */
function resultCards(calls: readonly unknown[][]): ResultCard[] {
  return calls.flatMap(([to, text, metadata]) => {
    const meta = metadata as { category?: string; workflowResult?: { runId?: string } } | undefined;
    if (meta?.category !== 'workflow_result') return [];
    return [
      {
        to: String(to),
        result: String(text).split('\n')[0] ?? '',
        runId: meta.workflowResult?.runId,
      },
    ];
  });
}

describe('workflow continuation scanner', () => {
  beforeEach(() => {
    mockListDueWorkflowContinuations.mockReset();
    mockDeferWorkflowContinuation.mockReset();
    mockDeferWorkflowContinuation.mockResolvedValue(undefined);
    mockGetConversationById.mockReset();
    mockAddMessage.mockClear();
    mockGetConversationById.mockResolvedValue({
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    mockResumeWorkflow.mockReset();
    mockResumeWorkflow.mockImplementation(async () => {
      throw new Error('unused');
    });
    mockResolveRunWorkflow.mockReset();
    mockResolveRunWorkflow.mockResolvedValue({ ok: false, message: 'unused' });
    mockHydrateResumableRun.mockReset();
    mockHydrateResumableRun.mockImplementation(async () => {
      throw new Error('unused');
    });
    mockExecuteWorkflow.mockReset();
    mockExecuteWorkflow.mockResolvedValue({
      success: true,
      workflowRunId: 'run-1',
      summary: 'done',
    });
    mockStoreFailWorkflowRun.mockReset();
    mockStoreFailWorkflowRun.mockResolvedValue({ failed: true });
    mockGetWorkflowRunStatus.mockReset();
    mockGetWorkflowRunStatus.mockResolvedValue('running');
    runLiveOwnerCalls.length = 0;
    mockStartRunLiveOwner.mockClear();
    mockCloseRunLiveOwner.mockClear();
  });

  test.each(['cli', 'api', null] as const)(
    'headless resume records executor messages only for a real %s origin',
    async platformType => {
      const paused = {
        ...run('headless-history', 'paused', {}),
        origin: platformType ? { conversationId: 'conv-1' } : null,
        conversation_id: platformType ? 'conv-1' : null,
      };
      if (platformType) {
        mockGetConversationById.mockResolvedValue({
          platform_type: platformType,
          platform_conversation_id: 'local-thread',
        });
      }
      admit(paused);
      mockExecuteWorkflow.mockImplementationOnce(async (_deps, platform, conversationId) => {
        await platform.sendMessage(conversationId, 'Continuation finished', {
          category: 'workflow_result',
          segment: 'new',
          workflowResult: { workflowName: 'deliver', runId: paused.id },
        });
        return { success: true, workflowRunId: paused.id, summary: 'done' };
      });

      expect(await resumeWorkflowRunFromServer(host, paused)).toEqual({ kind: 'resumed' });
      await Promise.resolve();
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
      if (platformType) {
        expect(mockAddMessage.mock.calls).toEqual([
          [
            'conv-1',
            'assistant',
            'Continuation finished',
            {
              category: 'workflow_result',
              workflowResult: { workflowName: 'deliver', runId: paused.id },
            },
          ],
        ]);
      } else {
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockGetConversationById).not.toHaveBeenCalled();
      }
    }
  );

  // The executor owns terminal settlement; this mock bypasses that write.
  // Host rejection handling must report the error without compensating again.
  describe('rejected execution', () => {
    const startHeadlessResume = async (
      rejection: unknown,
      target?: Parameters<typeof resumeWorkflowRunFromServer>[3]
    ): Promise<void> => {
      const paused = run('wait-headless', 'paused', {});
      admit(paused);
      mockExecuteWorkflow.mockRejectedValueOnce(rejection);

      await expect(resumeWorkflowRunFromServer(host, paused, undefined, target)).resolves.toEqual({
        kind: 'resumed',
      });
      // The rejection handler runs off the voided promise.
      await Promise.resolve();
      await Promise.resolve();
    };

    test('reports an executor rejection and closes the owner without another failure write', async () => {
      const logs = captureLogLines();
      try {
        await startHeadlessResume(new Error('resume boom'));

        expect(logs.lines).toHaveLength(1);
        expect(logs.lines[0]).toMatchObject({ level: 50, runId: 'wait-headless' });
        expect(mockStoreFailWorkflowRun).not.toHaveBeenCalled();
        expect(runLiveOwnerCalls).toEqual(['start:wait-headless', 'close']);
      } finally {
        logs.restore();
      }
    });

    test('a rejected terminal write is not compensated, and a watching conversation is told', async () => {
      const platform = testPlatform();
      await startHeadlessResume(new TerminalStatusWriteError(new Error('db is gone')), {
        kind: 'platform',
        destination: {
          platform,
          conversationId: 'web-worker-conv',
          resultConversationId: 'visible-web-conv',
        },
      });

      expect(mockStoreFailWorkflowRun).not.toHaveBeenCalled();
      const message = (platform.sendMessage.mock.calls[0] as unknown[] | undefined)?.[1] as
        | string
        | undefined;
      expect(message).toContain('final status could not be saved');
    });
  });

  test('routes background web execution through its worker and results through the parent', async () => {
    const background = {
      ...run('wait-web', 'paused', {}),
      conversation_id: 'worker-conv',
      parent_conversation_id: 'visible-conv',
    };
    expect(runHistoryConversationId(background)).toBe('worker-conv');

    const webPlatform = testPlatform();
    expect(
      deliveryForConversation(
        { platform_type: 'web', platform_conversation_id: 'web-worker-123' },
        new Map([['web', webPlatform]]),
        'web-worker-123',
        'visible-web-conv'
      )
    ).toEqual({
      kind: 'platform',
      destination: {
        platform: webPlatform,
        conversationId: 'web-worker-123',
        resultConversationId: 'visible-web-conv',
      },
    });

    expect(
      deliveryForConversation(
        { platform_type: 'matrix', platform_conversation_id: 'chat-1' },
        new Map()
      )
    ).toEqual({
      kind: 'unavailable',
      reason: "origin adapter 'matrix' is unavailable",
    });
    // A run from a removed bundled adapter says the adapter was removed.
    expect(
      deliveryForConversation(
        { platform_type: 'gitlab', platform_conversation_id: 'owner/repo#1' },
        new Map()
      )
    ).toEqual({
      kind: 'unavailable',
      reason: expect.stringContaining('The bundled GitLab adapter was removed from Archon'),
    });
    expect(
      deliveryForConversation(
        { platform_type: 'cli', platform_conversation_id: 'cli-1' },
        new Map()
      )
    ).toEqual({ kind: 'headless' });

    mockGetConversationById.mockImplementation(async id => {
      if (id === 'worker-conv') {
        return { platform_type: 'web', platform_conversation_id: 'web-worker-123' };
      }
      if (id === 'visible-conv') {
        return { platform_type: 'web', platform_conversation_id: 'visible-web-conv' };
      }
      return null;
    });
    await expect(
      runDeliveryTarget(host.records.conversations, background, new Map([['web', webPlatform]]))
    ).resolves.toEqual({
      kind: 'platform',
      destination: {
        platform: webPlatform,
        conversationId: 'web-worker-123',
        resultConversationId: 'visible-web-conv',
      },
    });
  });

  test('resolves a persisted run to its owning platform destination, which reads its result', async () => {
    const slackPlatform = testPlatform('slack');
    mockGetConversationById.mockResolvedValue({
      platform_type: 'slack',
      platform_conversation_id: 'C1:111.0',
    });

    await expect(
      runDeliveryTarget(
        host.records.conversations,
        run('slack-gate', 'paused', {}),
        new Map([['slack', slackPlatform]])
      )
    ).resolves.toEqual({
      kind: 'platform',
      destination: {
        platform: slackPlatform,
        conversationId: 'C1:111.0',
        resultConversationId: 'C1:111.0',
      },
    });
    expect(mockGetConversationById).toHaveBeenCalledWith('conv-1');
  });

  // A chat start runs in its thread's own conversation (#6955), so after a restart the
  // run's conversation and its parent are both the thread.
  test("resolves a thread's run, whose conversation is its parent, back to the thread", async () => {
    const slackPlatform = testPlatform('slack');
    mockGetConversationById.mockResolvedValue({
      platform_type: 'slack',
      platform_conversation_id: 'C1:111.0',
    });
    const threadRun = {
      ...run('thread-gate', 'paused', {}),
      origin: { conversationId: 'conv-1', parentConversationId: 'conv-1' },
      parent_conversation_id: 'conv-1',
    };

    await expect(
      runDeliveryTarget(host.records.conversations, threadRun, new Map([['slack', slackPlatform]]))
    ).resolves.toEqual({
      kind: 'platform',
      destination: {
        platform: slackPlatform,
        conversationId: 'C1:111.0',
        resultConversationId: 'C1:111.0',
      },
    });
  });

  test('uses the originating platform destination when one is available', async () => {
    const paused = run('wait-platform', 'paused', {});
    const cursor = {
      kind: 'wait' as const,
      nodeId: 'delay',
      resumeAt: '2026-08-24T11:00:00.000Z',
    };
    admit(paused);
    const platform = testPlatform('slack');

    await expect(
      resumeWorkflowRunFromServer(
        host,
        paused,
        undefined,
        {
          kind: 'platform',
          destination: { platform, conversationId: 'slack-thread-123' },
        },
        cursor
      )
    ).resolves.toEqual({ kind: 'resumed' });

    expect(mockHydrateResumableRun.mock.calls[0]?.[2]).toBe(cursor);
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[1]).toBe(platform);
    expect(mockExecuteWorkflow.mock.calls[0]?.[2]).toBe('slack-thread-123');
  });

  test('prepares and resumes from the freshly validated run row', async () => {
    const selected = run('wait-refreshed', 'paused', {});
    const refreshed = {
      ...selected,
      origin: { conversationId: 'refreshed-conversation', userId: 'refreshed-user' },
      conversation_id: 'refreshed-conversation',
      user_message: 'refreshed request',
      working_path: REFRESHED_WORKTREE,
      user_id: 'refreshed-user',
    };
    admit(refreshed);

    await expect(resumeWorkflowRunFromServer(host, selected)).resolves.toEqual({ kind: 'resumed' });

    expect(mockResumeWorkflow).toHaveBeenCalledWith(selected.id);
    expect(mockResolveRunWorkflow.mock.calls[0]?.[1]).toBe(refreshed);
    expect(mockHydrateResumableRun).toHaveBeenCalledWith(
      expect.anything(),
      refreshed,
      undefined,
      {
        mutatesCheckout: true,
        workingPath: REFRESHED_WORKTREE,
        spellings: [REFRESHED_WORKTREE],
      },
      undefined
    );
    expect(mockExecuteWorkflow.mock.calls[0]?.[2]).toBe('refreshed-conversation');
    expect(mockExecuteWorkflow.mock.calls[0]?.[3]).toBe(REFRESHED_WORKTREE);
    expect(mockExecuteWorkflow.mock.calls[0]?.[5]).toBe('refreshed request');
    expect(mockExecuteWorkflow.mock.calls[0]?.[7]).toEqual(
      expect.objectContaining({
        preCreatedRun: expect.objectContaining({ user_id: 'refreshed-user' }),
      })
    );
  });

  test('refuses an unresolved source before acquiring the live owner or claiming the run', async () => {
    const paused = run('wait-source-missing', 'paused', {});
    mockResumeWorkflow.mockResolvedValueOnce(paused);
    mockResolveRunWorkflow.mockResolvedValueOnce({
      ok: false,
      message: 'recorded workflow source is unavailable',
    });

    await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toMatchObject({
      kind: 'unavailable',
    });

    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  // The automatic wake path's give-up record is asserted only here; its guidance text and
  // bound are covered in packages/core/src/workflows/continuation-host.test.ts.
  test('preserves typed source failures through admission without claiming or failing the run', async () => {
    const paused = run('typed-source-missing', 'paused', {
      wait: {
        owner: 'node',
        kind: 'time',
        nodeId: 'delay',
        waitingSince: '2026-08-24T10:00:00Z',
        resumeAt: '2026-08-24T11:00:00Z',
      },
    });
    const sourceError = new WorkflowSourceUnavailableError(
      '/foreign/source/manifest.json',
      new Error('ENOENT')
    );
    mockResumeWorkflow.mockResolvedValue(paused);
    mockResolveRunWorkflow.mockResolvedValue({
      ok: false,
      message: sourceError.message,
      sourceError,
    });
    mockListDueWorkflowContinuations.mockResolvedValue([paused]);
    const updateWorkflowRun = mock(async () => undefined);
    const store = {
      canBeShared: () => false,
      listDueWorkflowContinuations: async (
        _now: Date,
        _limit?: number,
        takes: (run: WorkflowRun) => Promise<boolean> = async () => true
      ) => {
        const [due] = await mockListDueWorkflowContinuations();
        return due !== undefined && (await takes(due)) ? [due] : [];
      },
      deferWorkflowContinuation: mockDeferWorkflowContinuation,
      expireAttentionWait: async () => ({ expired: false }),
      updateWorkflowRun,
      failWorkflowRun: mockStoreFailWorkflowRun,
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      await wakeDueWorkflowContinuations(
        store,
        new Date('2026-08-24T12:00:00Z'),
        (candidate, cursor) =>
          resumeWorkflowContinuation(
            host,
            candidate.id,
            async () => ({
              kind: 'ready',
              platform: new HeadlessPlatform(),
              conversationId: 'conv-1',
            }),
            cursor
          )
      );
    }
    // The give-up is recorded on the run once, naming the continuation it gave up on.
    expect(updateWorkflowRun).toHaveBeenCalledTimes(1);
    expect(updateWorkflowRun).toHaveBeenCalledWith(paused.id, {
      metadata: {
        continuation_given_up: {
          at: expect.any(String),
          attempts: 3,
          path: '/foreign/source/manifest.json',
          cursor: expect.objectContaining({ kind: 'wait', nodeId: 'delay' }),
        },
      },
    });
    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockStoreFailWorkflowRun).not.toHaveBeenCalled();
  });

  test.each([
    [
      'a missing frozen source',
      new WorkflowSourceUnavailableError(
        '/foreign/source/manifest.json',
        Object.assign(new Error('missing'), { code: 'ENOENT' })
      ),
    ],
    ['unverifiable source metadata', new WorkflowSourceIntegrityError('invalid recorded')],
  ] as const)('manual resume with %s warns once and claims nothing', async (_name, sourceError) => {
    const paused = run('manual-source', 'paused', {});
    mockResumeWorkflow.mockResolvedValue(paused);
    mockResolveRunWorkflow.mockResolvedValue({
      ok: false,
      message: sourceError.message,
      sourceError,
    });
    const logs = captureLogLines();
    try {
      expect(await resumeWorkflowRunFromServer(host, paused)).toMatchObject({
        kind: 'unavailable',
      });
      expect(logs.lines).toHaveLength(1);
      expect(logs.lines[0]).toMatchObject({ level: 40, runId: paused.id });
    } finally {
      logs.restore();
    }
    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockStoreFailWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns after admission while execution stays detached under the live owner', async () => {
    const paused = run('wait-owned', 'paused', {});
    let resolveExecution!: (result: {
      success: true;
      workflowRunId: string;
      summary: string;
    }) => void;
    const execution = new Promise<{
      success: true;
      workflowRunId: string;
      summary: string;
    }>(resolve => {
      resolveExecution = resolve;
    });
    resolvable(paused);
    mockHydrateResumableRun.mockImplementationOnce(async () => {
      runLiveOwnerCalls.push('hydrate');
      return hydrated(paused);
    });
    mockExecuteWorkflow.mockImplementationOnce(() => {
      runLiveOwnerCalls.push('execute');
      return execution;
    });

    await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toEqual({ kind: 'resumed' });
    expect(runLiveOwnerCalls).toEqual(['start:wait-owned', 'hydrate', 'execute']);

    resolveExecution({ success: true, workflowRunId: paused.id, summary: 'done' });
    await Promise.resolve();
    await Promise.resolve();
    expect(runLiveOwnerCalls).toEqual(['start:wait-owned', 'hydrate', 'execute', 'close']);
  });

  test('closes the owner and rethrows when hydration fails unexpectedly', async () => {
    const paused = run('wait-empty', 'paused', {});
    resolvable(paused);
    mockHydrateResumableRun.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(resumeWorkflowRunFromServer(host, paused)).rejects.toThrow('database unavailable');

    expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('closes the owner when another caller wins the resume claim', async () => {
    const paused = run('wait-lost-race', 'paused', {});
    resolvable(paused);
    mockHydrateResumableRun.mockRejectedValueOnce(
      new WorkflowNotResumableError(paused.id, 'running')
    );

    await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toMatchObject({
      kind: 'refused',
      refusal: { kind: 'already_continuing' },
    });

    expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test.each(['waiting', 'paused', 'failed'] as const)(
    'a %s capacity refusal reports the refusal with its state',
    async refusal => {
      const paused = run('wait-busy', 'paused', {});
      resolvable(paused);
      const busy = new WorkflowResourceBusyError(paused.id, { kind: 'run', id: 'holder' }, refusal);
      mockHydrateResumableRun.mockRejectedValueOnce(busy);

      await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toEqual({
        kind: 'refused',
        refusal: {
          kind: 'resource_busy',
          state: refusal,
          blocker: busy.blocker,
          message: busy.message,
        },
      });
      expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    }
  );

  test('a full run limit reports run_limit_full with its message', async () => {
    const paused = run('limit-full', 'paused', {});
    resolvable(paused);
    const full = new RunLimitError({ limit: 1, live: 1 });
    mockHydrateResumableRun.mockRejectedValueOnce(full);

    await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toEqual({
      kind: 'refused',
      refusal: { kind: 'run_limit_full', message: full.message },
    });
  });

  test("a resume over HTTP or in chat is refused for the run's user, not for who asks", async () => {
    const paused = { ...run('unconnected', 'paused', {}), user_id: 'user-a' };
    mockResumeWorkflow.mockResolvedValueOnce(paused);
    mockResolveRunWorkflow.mockResolvedValueOnce({
      ok: true,
      workflow: makeTestResolvedWorkflow({ name: 'deliver', requires: ['github'] }),
      source: undefined,
    });
    const deps = {
      ...mockWorkflowDeps,
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: async (userId: string) => (userId === 'user-b' ? 'token' : undefined),
    };
    const connecting = {
      ...host,
      deps,
      engine: new InProcessWorkflowEngine(deps),
    } as unknown as typeof host;

    await expect(resumeWorkflowRunFromServer(connecting, paused, 'user-b')).resolves.toMatchObject({
      kind: 'refused',
      refusal: { kind: 'requirement_unmet', requirement: 'github', userId: 'user-a' },
    });
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });

  test('a released checkout reports checkout_released with its message', async () => {
    const failed = run('checkout-released', 'failed', {});
    resolvable(failed);
    const released = new ResumeCheckoutReleasedError(failed, undefined, true);
    mockHydrateResumableRun.mockRejectedValueOnce(released);

    await expect(resumeWorkflowRunFromServer(host, failed)).resolves.toEqual({
      kind: 'refused',
      refusal: {
        kind: 'checkout_released',
        gone: true,
        message: released.message,
        restartCommand: released.restartCommand,
      },
    });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test.each(['running', 'completed', 'failed', 'cancelled'] as const)(
    'resumed background handoff observed as %s reports only failures to its origin',
    async observedStatus => {
      const paused = run('wait-web', 'paused', {});
      admit(paused);
      const failed = observedStatus === 'failed' || observedStatus === 'cancelled';
      mockExecuteWorkflow.mockResolvedValueOnce(
        failed
          ? {
              success: false,
              handedOff: true,
              workflowRunId: paused.id,
              observedStatus,
              error: `Workflow ${observedStatus} after execution ownership changed`,
            }
          : { success: true, handedOff: true, workflowRunId: paused.id, observedStatus }
      );
      const platform = testPlatform();
      expect(
        await resumeWorkflowRunFromServer(host, paused, undefined, {
          kind: 'platform',
          destination: { platform, conversationId: 'worker', resultConversationId: 'origin' },
        })
      ).toEqual({ kind: 'resumed' });
      await new Promise(resolve => setTimeout(resolve, 0));
      const cards = resultCards(platform.sendMessage.mock.calls as unknown[][]);
      if (observedStatus === 'failed')
        expect(cards).toEqual([
          {
            to: 'origin',
            result:
              'Workflow **deliver** failed: Workflow failed after execution ownership changed',
            runId: paused.id,
          },
        ]);
      // A cancel is the operator's stop, not a failure.
      else if (observedStatus === 'cancelled')
        expect(cards).toEqual([
          { to: 'origin', result: 'Workflow **deliver** was cancelled.', runId: paused.id },
        ]);
      else expect(platform.sendMessage).not.toHaveBeenCalled();
      expect(mockStoreFailWorkflowRun).not.toHaveBeenCalled();
    }
  );

  test('a resumed run ended by its own cancel node posts one card to its origin that names the node', async () => {
    const paused = run('wait-web', 'paused', {});
    admit(paused);
    mockExecuteWorkflow.mockResolvedValueOnce({
      success: true,
      workflowRunId: paused.id,
      cancelledByNode: { nodeId: 'stop', reason: 'nothing to ship' },
    });
    const platform = testPlatform();
    expect(
      await resumeWorkflowRunFromServer(host, paused, undefined, {
        kind: 'platform',
        destination: { platform, conversationId: 'worker', resultConversationId: 'origin' },
      })
    ).toEqual({ kind: 'resumed' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resultCards(platform.sendMessage.mock.calls as unknown[][])).toEqual([
      {
        to: 'origin',
        result: "Ended by the workflow at node 'stop': nothing to ship",
        runId: paused.id,
      },
    ]);
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('surfaces a resumed background-web result when owner cleanup fails', async () => {
    const paused = run('wait-web', 'paused', {});
    admit(paused);
    const platform = testPlatform();
    mockCloseRunLiveOwner.mockImplementationOnce(async () => {
      runLiveOwnerCalls.push('close');
      throw new Error('owner cleanup failed');
    });

    await expect(
      resumeWorkflowRunFromServer(host, paused, undefined, {
        kind: 'platform',
        destination: {
          platform,
          conversationId: 'web-worker-conv',
          resultConversationId: 'visible-web-conv',
        },
      })
    ).resolves.toEqual({ kind: 'resumed' });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mockExecuteWorkflow.mock.calls[0]?.[2]).toBe('web-worker-conv');
    expect(resultCards(platform.sendMessage.mock.calls as unknown[][])).toEqual([
      { to: 'visible-web-conv', result: 'done', runId: paused.id },
    ]);
  });

  test.each(['accepted', 'refused'] as const)(
    'an %s resume follows the worker in its parent conversation only while the run executes',
    async outcome => {
      const failed = run('follow-web', 'failed', {});
      resolvable(failed);
      const order: string[] = [];
      if (outcome === 'refused')
        mockHydrateResumableRun.mockRejectedValueOnce(
          new WorkflowResourceBusyError(failed.id, { kind: 'run', id: 'holder' })
        );
      else {
        mockHydrateResumableRun.mockResolvedValueOnce(hydrated(failed, 'retry_failed'));
        mockExecuteWorkflow.mockImplementationOnce(async () => {
          order.push('execute');
          return { success: true, workflowRunId: failed.id, summary: 'done' };
        });
      }
      const platform = {
        sendMessage: async (conversationId: string) => {
          order.push(`result to ${conversationId}`);
        },
        getStreamingMode: () => 'batch' as const,
        getPlatformType: () => 'web',
        prepareBackgroundConversation: async (context: {
          workerConversationId: string;
          parentConversationId: string;
        }) => {
          order.push(`follow ${context.workerConversationId} in ${context.parentConversationId}`);
          return async () => {
            order.push('stop following');
          };
        },
      };
      const result = await resumeWorkflowRunFromServer(host, failed, undefined, {
        kind: 'platform',
        destination: { platform, conversationId: 'worker', resultConversationId: 'origin' },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (outcome === 'refused') {
        expect(result).toMatchObject({ kind: 'refused', refusal: { kind: 'resource_busy' } });
        expect(order).toEqual([]);
      } else {
        expect(result).toEqual({ kind: 'resumed' });
        expect(order).toEqual([
          'follow worker in origin',
          'execute',
          'result to origin',
          'stop following',
        ]);
      }
    }
  );

  test.each([
    ['worker', 'succeeds without a summary', 'Workflow **deliver** finished.'],
    // A thread's run: its result card is the end of the run in the thread too.
    ['origin', 'succeeds without a summary', 'Workflow **deliver** finished.'],
    ['worker', 'throws', 'Workflow **deliver** failed: disk is full'],
  ] as const)(
    'a resumed run that executes in the %s conversation and %s tells its origin %s',
    async (conversationId, end, expected) => {
      const failed = run('end-web', 'failed', {});
      admit(failed, 'retry_failed');
      if (end === 'throws') mockExecuteWorkflow.mockRejectedValueOnce(new Error('disk is full'));
      else mockExecuteWorkflow.mockResolvedValueOnce({ success: true, workflowRunId: failed.id });
      const told: unknown[][] = [];
      const platform: IWorkflowPlatform = {
        sendMessage: async (...call) => {
          told.push(call);
        },
        getStreamingMode: () => 'batch',
        getPlatformType: () => 'web',
      };
      await resumeWorkflowRunFromServer(host, failed, undefined, {
        kind: 'platform',
        destination: { platform, conversationId, resultConversationId: 'origin' },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(resultCards(told)).toEqual([{ to: 'origin', result: expected, runId: failed.id }]);
    }
  );

  test('does not claim a continuation when its recorded destination is unavailable', async () => {
    const paused = run('wait-unavailable', 'paused', {});
    mockResumeWorkflow.mockResolvedValueOnce(paused);

    await expect(
      resumeWorkflowRunFromServer(host, paused, undefined, {
        kind: 'unavailable',
        reason: "origin adapter 'matrix' is unavailable",
      })
    ).resolves.toMatchObject({ kind: 'unavailable' });

    expect(mockResolveRunWorkflow).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });

  test('does not claim a container continuation that only the CLI can rewire', async () => {
    const paused = run('wait-container', 'paused', { isolation: 'container' });
    mockResumeWorkflow.mockResolvedValueOnce(paused);

    await expect(resumeWorkflowRunFromServer(host, paused)).resolves.toMatchObject({
      kind: 'unavailable',
    });

    expect(mockResolveRunWorkflow).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });
  test('does not prepare or claim a row another host already moved', async () => {
    const paused = run('moved', 'paused', {});
    mockResumeWorkflow.mockResolvedValueOnce({ ...paused, status: 'running' });
    expect(await resumeWorkflowRunFromServer(host, paused)).toMatchObject({
      kind: 'refused',
      refusal: { kind: 'already_continuing' },
    });
    expect(mockResolveRunWorkflow).not.toHaveBeenCalled();
    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });

  test('keeps the originating user when another actor resumes', async () => {
    const paused = {
      ...run('actor', 'paused', {}),
      origin: { conversationId: 'conv-1', userId: 'original-user' },
      user_id: 'original-user',
    };
    mockResumeWorkflow.mockResolvedValueOnce(paused);
    mockResolveRunWorkflow.mockResolvedValueOnce({
      ok: true,
      workflow: makeTestResolvedWorkflow({ name: 'deliver' }),
      source: undefined,
    });
    mockHydrateResumableRun.mockResolvedValueOnce({
      preCreatedRun: { ...paused, status: 'running' },
      priorCompletedNodes: new Map(),
      priorFailedNodes: new Map(),
      resumeCause: 'continue_after_wait',
      claimedByHand: true,
      priorUsage: { costUsd: 0 },
      priorNodeSessions: [],
    });
    expect(await resumeWorkflowRunFromServer(host, paused, 'clicking-user')).toEqual({
      kind: 'resumed',
    });
    expect(mockExecuteWorkflow.mock.calls[0]?.[6]).toEqual(paused.origin);
    expect(mockExecuteWorkflow.mock.calls[0]?.[7]?.preCreatedRun?.user_id).toBe('original-user');
  });
});

test('origin-free runs route headlessly without a conversation lookup', async () => {
  mockGetConversationById.mockClear();
  const originless = { ...run('local', 'paused', {}), origin: null, conversation_id: null };
  expect(runHistoryConversationId(originless)).toBeNull();
  expect(await runDeliveryTarget(host.records.conversations, originless, new Map())).toEqual({
    kind: 'headless',
  });
  expect(mockGetConversationById).not.toHaveBeenCalled();
});

test('a parent-only chat origin routes to its parent and fails if the parent is missing', async () => {
  const parentOnly = {
    ...run('parent-only', 'paused', {}),
    origin: { parentConversationId: 'parent-db' },
    conversation_id: null,
    parent_conversation_id: 'parent-db',
  };
  mockGetConversationById.mockResolvedValueOnce({
    platform_type: 'web',
    platform_conversation_id: 'parent-platform',
  });
  const platform = { getPlatformType: () => 'web' } as IWorkflowPlatform;
  expect(
    await runDeliveryTarget(host.records.conversations, parentOnly, new Map([['web', platform]]))
  ).toMatchObject({
    kind: 'platform',
    destination: { platform, conversationId: 'parent-platform' },
  });
  mockGetConversationById.mockResolvedValueOnce(null);
  expect(await runDeliveryTarget(host.records.conversations, parentOnly, new Map())).toEqual({
    kind: 'unavailable',
    reason: 'origin conversation no longer exists',
  });
});

test('headless admission refuses a chat destination and a missing origin before claiming', async () => {
  mockResolveRunWorkflow.mockClear();
  mockStartRunLiveOwner.mockClear();
  mockHydrateResumableRun.mockClear();
  const paused = run('chat-headless', 'paused', {});
  mockResumeWorkflow.mockResolvedValue(paused);
  mockGetConversationById.mockResolvedValueOnce({
    platform_type: 'slack',
    platform_conversation_id: 'thread',
  });
  expect(await resumeWorkflowRunFromServer(host, paused)).toMatchObject({ kind: 'unavailable' });
  mockGetConversationById.mockResolvedValueOnce(null);
  expect(await resumeWorkflowRunFromServer(host, paused)).toMatchObject({ kind: 'unavailable' });
  expect(mockResolveRunWorkflow).not.toHaveBeenCalled();
  expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
  expect(mockHydrateResumableRun).not.toHaveBeenCalled();
});
