// @archon-test-isolated
import type { IWorkflowStore } from '@archon/workflows/store';
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { trackTempRoots } from '@archon/paths/test-utils';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { itemEndSchema } from '@archon/workflows/schemas/item-end';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { takeDue, type WorkflowResumeCursor } from '@archon/workflows/store';
const workflow = makeTestResolvedWorkflow({ name: 'deliver' });
const mockWarn = mock((_fields: unknown, _message: string) => undefined);
const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...paths,
  createLogger: () => ({
    warn: mockWarn,
    error: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
  }),
}));
const trackTempRoot = trackTempRoots();
const { WorkflowSourceUnavailableError, loadWorkflowSource, DEFAULT_WORKFLOW_SOURCE_CONFIG } =
  await import('../../../workflows/src/workflow-source');
const mockListDueWorkflowContinuations = mock(
  async (_now: Date, _limit: number) => [] as WorkflowRun[]
);
/** The due rows the mock lists, narrowed by `takes` as every store narrows them. */
const listDueWorkflowContinuations: IWorkflowStore['listDueWorkflowContinuations'] = async (
  now,
  limit = 25,
  takes
) => takeDue(await mockListDueWorkflowContinuations(now, limit), limit, takes);
const mockDeferWorkflowContinuation = mock(async () => undefined);
const mockUpdateWorkflowRun = mock(async () => undefined);
const mockFailWorkflowRun = mock<IWorkflowStore['failWorkflowRun']>(async () => ({ failed: true }));
const mockExpireAttentionWait = mock<IWorkflowStore['expireAttentionWait']>(async () => ({
  expired: true,
}));
const store = {
  canBeShared: () => false,
  listDueWorkflowContinuations,
  deferWorkflowContinuation: mockDeferWorkflowContinuation,
  expireAttentionWait: mockExpireAttentionWait,
  updateWorkflowRun: mockUpdateWorkflowRun,
  failWorkflowRun: mockFailWorkflowRun,
};
const { wakeDueWorkflowContinuations } = await import('@archon/core/workflows/continuation-resume');
const { runWakePass } = await import('@archon/core/workflows/wake-pass');
const { ResumeAiNotReadyError } = await import('@archon/core/workflows/resume-ai');
const { WorkflowCredentialPreflightError } = await import('@archon/workflows/run-preflight');

async function scanDueWorkflowContinuations(
  now: Date,
  resume: (run: WorkflowRun, cursor: WorkflowResumeCursor) => Promise<boolean>
): Promise<number> {
  const outcomes = await wakeDueWorkflowContinuations(store, now, async (run, cursor) =>
    (await resume(run, cursor))
      ? {
          kind: 'accepted',
          run,
          workflow,
          settled: Promise.resolve({ success: true, workflowRunId: run.id }),
        }
      : { kind: 'unavailable', reason: 'test unavailable' }
  );
  return outcomes.filter(outcome => outcome.kind === 'accepted').length;
}

/** A timer wait due at 11:00; the wake pass defers a refused row one minute past `now`. */
const timeWait = {
  owner: 'node',
  kind: 'time',
  nodeId: 'delay',
  waitingSince: '2026-08-24T10:00:00.000Z',
  resumeAt: '2026-08-24T11:00:00.000Z',
};
const timeCursor = { kind: 'wait', nodeId: 'delay', resumeAt: '2026-08-24T11:00:00.000Z' };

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
    working_path: '/tmp/worktree',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
}

test('a pass expires what is due here, and one that fails holds up no other question and no run', async () => {
  const now = new Date('2026-08-24T12:00:00.000Z');
  const due = (runId: string, deadlineAt = '2026-08-24T11:00:00.000Z'): StoredItemAsk => ({
    id: `ask-of-${runId}`,
    itemId: `item-of-${runId}`,
    runId,
    workflowName: 'plan',
    position: 0,
    ask: {
      question: 'Go on?',
      context: 'c',
      options: [
        { id: 'yes', does: 'd', cost: 'c' },
        { id: 'no', does: 'd', cost: 'c' },
      ],
      recommendation: null,
      artifacts: [],
      deadlineAt,
    },
    openedAt: '2026-08-24T10:00:00.000Z',
    closed: null,
  });
  const source = {
    version: 1,
    root: '/elsewhere',
    origin: '/elsewhere',
    captured_at: '2026-08-24T10:00:00.000Z',
    digest: 'digest',
    home_id: 'another-home',
    file_count: 1,
    byte_count: 1,
  };
  const ended = itemEndSchema.parse({
    kind: 'ended',
    id: 'end-1',
    reason: 'Done elsewhere.',
    at: '2026-08-24T11:30:00.000Z',
    via: 'cli',
    by: null,
    byProof: null,
    fromRun: null,
  });
  const waiting = run('wait-1', 'paused', { wait: timeWait });
  mockListDueWorkflowContinuations.mockResolvedValue([waiting]);
  const expireItemAsks = mock<IWorkflowStore['expireItemAsks']>(async ({ askId }) => {
    if (askId === 'ask-of-broken') throw new Error('disk full');
    return { runId: 'here', expired: 1, settled: true, startReceipts: [] };
  });
  const pass = await runWakePass(
    {
      ...store,
      listOpenItemAsks: async () => [
        due('broken'),
        due('here'),
        due('elsewhere'),
        due('ended'),
        due('later', '2026-08-24T13:00:00.000Z'),
      ],
      getHoldingItemEnd: async itemId => (itemId === 'item-of-ended' ? ended : null),
      getWorkflowRun: async id =>
        run(id, 'failed', id === 'elsewhere' ? { workflow_source: source } : {}),
      expireItemAsks,
    },
    now,
    async () => ({ kind: 'unavailable', reason: 'test unavailable' })
  );
  expect(expireItemAsks.mock.calls.map(([{ askId }]) => askId)).toEqual([
    'ask-of-broken',
    'ask-of-here',
  ]);
  expect(pass).toMatchObject({
    expired: [{ runId: 'here', asks: 1 }],
    expiryErrors: [expect.stringContaining('disk full')],
    scan: { outcomes: [{ runId: 'wait-1' }] },
  });
});

describe('continuation host scanner', () => {
  beforeEach(() => {
    mockListDueWorkflowContinuations.mockReset();
    mockDeferWorkflowContinuation.mockReset();
    mockDeferWorkflowContinuation.mockResolvedValue(undefined);
  });
  test('resumes due time waits, event waits and quota continuations with their cursors', async () => {
    const scheduled = {
      reason: 'quota' as const,
      resumeAt: '2026-08-24T11:00:00.000Z',
      deadlineAt: '2026-08-25T11:00:00.000Z',
      attempt: 1,
      maxAttempts: 2,
      error: 'usage limit reached',
    };
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('wait-1', 'paused', {
        wait: {
          owner: 'node',
          nodeId: 'delay',
          kind: 'time',
          pauseId: 'time-occurrence',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-24T11:00:00.000Z',
        },
      }),
      run('quota-1', 'failed', { scheduled_resume: scheduled }),
      run('event-1', 'paused', {
        wait: {
          owner: 'node',
          nodeId: 'await-review',
          kind: 'event',
          pauseId: 'event-occurrence',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-24T11:00:00.000Z',
          event: 'review.completed',
        },
      }),
    ]);
    const resume = mock(async (_run: WorkflowRun, _cursor: WorkflowResumeCursor) => true);

    await expect(
      scanDueWorkflowContinuations(new Date('2026-08-24T11:00:01.000Z'), resume)
    ).resolves.toBe(3);
    expect(resume.mock.calls[0]).toEqual([
      expect.objectContaining({ id: 'wait-1' }),
      {
        kind: 'wait',
        nodeId: 'delay',
        resumeAt: '2026-08-24T11:00:00.000Z',
        pauseId: 'time-occurrence',
      },
    ]);
    expect(resume.mock.calls[1]).toEqual([
      expect.objectContaining({ id: 'quota-1' }),
      { kind: 'quota', attempt: 1, resumeAt: '2026-08-24T11:00:00.000Z' },
    ]);
    expect(resume.mock.calls[2]).toEqual([
      expect.objectContaining({ id: 'event-1' }),
      {
        kind: 'wait',
        pauseId: 'event-occurrence',
        nodeId: 'await-review',
        resumeAt: '2026-08-24T11:00:00.000Z',
      },
    ]);
  });
  test('does not schedule an attention wait even if a malformed due query returns it', async () => {
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('attention-1', 'paused', {
        wait: {
          owner: 'node',
          nodeId: 'rerun-ci',
          kind: 'attention',
          waitingSince: '2026-08-24T10:00:00.000Z',
          message: 'Re-run CI, then resume.',
        },
      }),
    ]);
    const resume = mock(async () => true);

    await expect(
      scanDueWorkflowContinuations(new Date('2026-08-24T11:00:01.000Z'), resume)
    ).resolves.toBe(0);
    expect(resume).not.toHaveBeenCalled();
    expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
  });
  describe('a question past its deadline', () => {
    const now = new Date('2026-08-24T11:00:01.000Z');
    const cursor = { kind: 'answered' as const, nodeId: 'ask', pauseId: 'ask-1' };
    beforeEach(() => {
      mockExpireAttentionWait.mockReset();
      mockListDueWorkflowContinuations.mockResolvedValue([
        run('overdue', 'paused', {
          wait: {
            owner: 'node',
            nodeId: 'ask',
            kind: 'attention',
            form: 'approval',
            pauseId: 'ask-1',
            message: 'Ship it?',
            waitingSince: '2026-08-24T10:00:00.000Z',
            deadlineAt: '2026-08-24T11:00:00.000Z',
          },
        }),
      ]);
    });
    // `expired: false`: an operator's answer landed first, and the run continues with it.
    test.each([true, false])(
      'is expired before its run continues as an answered one (expired: %s)',
      async expired => {
        const order: string[] = [];
        mockExpireAttentionWait.mockImplementation(async () => {
          order.push('expire');
          return { expired };
        });
        const resume = mock(async (_run: WorkflowRun, _cursor: WorkflowResumeCursor) => {
          order.push('resume');
          return true;
        });
        await expect(scanDueWorkflowContinuations(now, resume)).resolves.toBe(1);
        expect(order).toEqual(['expire', 'resume']);
        expect(mockExpireAttentionWait).toHaveBeenCalledWith('overdue', 'ask-1', now);
        expect(resume.mock.calls[0]?.[1]).toEqual(cursor);
      }
    );
    test('is neither continued nor deferred when the expiry could not be written', async () => {
      const error = new Error('database is locked');
      mockExpireAttentionWait.mockRejectedValue(error);
      const resume = mock(async () => ({ kind: 'unavailable' as const, reason: 'not reached' }));
      expect(await wakeDueWorkflowContinuations(store, now, resume)).toEqual([
        { runId: 'overdue', kind: 'failed', error },
      ]);
      expect(resume).not.toHaveBeenCalled();
      expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
    });
  });
  test('resumes a paused wait even when the run retains historical quota metadata', async () => {
    const scheduled = {
      reason: 'quota' as const,
      resumeAt: '2026-08-24T10:30:00.000Z',
      deadlineAt: '2026-08-25T10:30:00.000Z',
      attempt: 1,
      maxAttempts: 2,
      error: 'usage limit reached',
      triggeredAt: '2026-08-24T10:30:01.000Z',
    };
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('wait-after-quota', 'paused', {
        wait: {
          owner: 'node',
          nodeId: 'delay',
          kind: 'time',
          waitingSince: '2026-08-24T10:31:00.000Z',
          resumeAt: '2026-08-24T11:00:00.000Z',
        },
        scheduled_resume: scheduled,
      }),
    ]);
    const resume = mock(async (_run: WorkflowRun, _cursor: WorkflowResumeCursor) => true);

    await expect(
      scanDueWorkflowContinuations(new Date('2026-08-24T11:00:01.000Z'), resume)
    ).resolves.toBe(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });
  test.each([
    ['its execution prerequisites are unavailable', async () => false],
    [
      'its destination resolution rejects',
      async () => {
        throw new Error('conversation lookup failed');
      },
    ],
  ])('backs a due row off a minute when %s', async (_case, resume) => {
    mockListDueWorkflowContinuations.mockResolvedValueOnce([
      run('wait-poison', 'paused', { wait: timeWait }),
    ]);

    await expect(
      scanDueWorkflowContinuations(new Date('2026-08-24T11:00:00.000Z'), resume)
    ).resolves.toBe(0);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledWith(
      'wait-poison',
      '2026-08-24T11:01:00.000Z',
      timeCursor,
      undefined
    );
  });
});

test('reports deferral failure while admitting other rows', async () => {
  mockListDueWorkflowContinuations.mockResolvedValue([
    run('bad', 'paused', { wait: timeWait }),
    run('good', 'paused', { wait: timeWait }),
  ]);
  mockDeferWorkflowContinuation.mockRejectedValueOnce(new Error('defer unavailable'));
  const outcomes = await wakeDueWorkflowContinuations(
    store,
    new Date('2026-08-24T11:00:01.000Z'),
    async candidate => {
      if (candidate.id === 'bad') throw new Error('resume unavailable');
      return {
        kind: 'accepted',
        run: candidate,
        workflow,
        settled: Promise.resolve({ success: true, workflowRunId: candidate.id }),
      };
    }
  );
  expect(outcomes[0]).toEqual({
    runId: 'bad',
    kind: 'failed',
    error: expect.any(Error),
    deferError: expect.any(Error),
  });
  expect(outcomes[1]?.kind).toBe('accepted');
});

describe('a refused continuation keeps the wake report kinds', () => {
  const blocker = { kind: 'run' as const, id: 'holder' };
  test.each([
    [{ kind: 'item_held', message: 'held', holderRunId: 'holder' }, 'not-accepted'],
    [{ kind: 'run_limit_full', message: 'full' }, 'run_limit_full'],
    [
      {
        kind: 'checkout_released',
        gone: false,
        message: 'being removed',
        restartCommand: 'archon workflow restart --run run-1',
      },
      'failed',
    ],
    [{ kind: 'run_files_retired', message: 'retired' }, 'unavailable'],
    [{ kind: 'resource_busy', message: 'busy', blocker, state: 'waiting' }, 'waiting_for_capacity'],
    [{ kind: 'resource_busy', message: 'busy', blocker, state: 'failed' }, 'resource_busy'],
  ] as const)('%o reports %s and is retried later', async (refusal, kind) => {
    const id = `refused-${refusal.kind}-${'state' in refusal ? refusal.state : ''}`;
    mockListDueWorkflowContinuations.mockResolvedValue([run(id, 'paused', { wait: timeWait })]);
    mockDeferWorkflowContinuation.mockClear();
    const outcomes = await wakeDueWorkflowContinuations(
      store,
      new Date('2026-08-24T11:00:00.000Z'),
      async () => ({ kind: 'refused', refusal })
    );
    expect(outcomes.map(outcome => outcome.kind)).toEqual([kind]);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(1);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledWith(
      id,
      kind === 'waiting_for_capacity' ? '2026-08-24T11:00:00.000Z' : '2026-08-24T11:01:00.000Z',
      timeCursor,
      undefined
    );
  });
});

describe('a continuation that cannot go on by itself is ended, not deferred', () => {
  const now = new Date('2026-08-24T11:00:00.000Z');
  const unknown = {
    kind: 'outcome_unknown',
    outcomes: [{ path: 'deploy', recordUnreadable: true }],
    message: 'not continued by itself',
  } as const;
  beforeEach(() => {
    mockDeferWorkflowContinuation.mockClear();
    mockFailWorkflowRun.mockClear();
    mockUpdateWorkflowRun.mockClear();
  });

  test('a paused run holding an unknown outcome is failed under the claim it was paused with', async () => {
    const paused = run('crashed', 'paused', {
      wait: timeWait,
      execution_claim: 'claim-of-the-pass',
    });
    mockListDueWorkflowContinuations.mockResolvedValue([paused]);
    await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: unknown,
    }));
    expect(mockFailWorkflowRun).toHaveBeenCalledWith(
      'crashed',
      expect.stringContaining(
        "stopped: the outcome of node 'deploy' is unknown because its stored record could not be read, so nothing continues the run by itself. Resuming runs node 'deploy' again."
      ),
      {
        exitReason: 'outcome_unknown',
        expectedExecutionClaim: 'claim-of-the-pass',
        pausedUnderClaim: true,
      }
    );
    expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
  });

  test('a failed run holding an unknown outcome loses its scheduled resume', async () => {
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('crashed-quota', 'failed', {
        scheduled_resume: {
          reason: 'quota',
          resumeAt: '2026-08-24T11:00:00.000Z',
          deadlineAt: '2026-08-25T11:00:00.000Z',
          attempt: 1,
          maxAttempts: 2,
          error: 'usage limit reached',
        },
      }),
    ]);
    await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: unknown,
    }));
    expect(mockUpdateWorkflowRun).toHaveBeenCalledWith('crashed-quota', {
      metadata: { scheduled_resume: null, stop_reason: { reason: 'outcome_unknown' } },
    });
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
  });

  test.each([
    [
      'a missing login drops',
      new WorkflowCredentialPreflightError(
        { provider: 'claude', vendor: 'anthropic' },
        'not connected'
      ),
      true,
    ],
    ['a busy database keeps', new Error('database is locked'), false],
  ])('%s the scheduled resume of a failed run', async (_case, cause, dropped) => {
    const failed = run('ai-quota', 'failed', {
      scheduled_resume: {
        reason: 'quota',
        resumeAt: '2026-08-24T11:00:00.000Z',
        deadlineAt: '2026-08-25T11:00:00.000Z',
        attempt: 1,
        maxAttempts: 2,
        error: 'usage limit reached',
      },
    });
    mockListDueWorkflowContinuations.mockResolvedValue([failed]);
    mockUpdateWorkflowRun.mockClear();
    const error = new ResumeAiNotReadyError(failed, cause);
    await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: { kind: 'ai_not_ready', message: error.message },
      error,
    }));
    expect(mockUpdateWorkflowRun).toHaveBeenCalledTimes(dropped ? 1 : 0);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(dropped ? 0 : 1);
  });

  test('a failed run whose user lacks a required connection loses its scheduled resume', async () => {
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('unconnected-quota', 'failed', {
        scheduled_resume: {
          reason: 'quota',
          resumeAt: '2026-08-24T11:00:00.000Z',
          deadlineAt: '2026-08-25T11:00:00.000Z',
          attempt: 1,
          maxAttempts: 2,
          error: 'usage limit reached',
        },
      }),
    ]);
    const outcomes = await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: {
        kind: 'requirement_unmet',
        message: 'connect first',
        requirement: 'github',
        userId: 'user-a',
      },
    }));
    expect(outcomes).toEqual([
      { runId: 'unconnected-quota', kind: 'requirement_unmet', message: 'connect first' },
    ]);
    expect(mockUpdateWorkflowRun).toHaveBeenCalledWith('unconnected-quota', {
      metadata: { scheduled_resume: null },
    });
    expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
  });

  test('a run whose resume found its stored source gone is reported failed and not deferred', async () => {
    mockListDueWorkflowContinuations.mockResolvedValue([run('gone', 'paused', { wait: timeWait })]);
    const outcomes = await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: { kind: 'source_unavailable', message: 'its stored workflow source is gone' },
    }));
    expect(outcomes).toMatchObject([{ runId: 'gone', kind: 'failed' }]);
    expect(mockDeferWorkflowContinuation).not.toHaveBeenCalled();
    expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
  });

  test('a run whose fail write fails is deferred, so the next wake tries again', async () => {
    mockListDueWorkflowContinuations.mockResolvedValue([
      run('crashed', 'paused', { wait: timeWait }),
    ]);
    mockFailWorkflowRun.mockRejectedValueOnce(new Error('database is busy'));
    await wakeDueWorkflowContinuations(store, now, async () => ({
      kind: 'refused',
      refusal: unknown,
    }));
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(1);
  });

  const scheduled_resume = {
    reason: 'quota',
    resumeAt: '2026-08-24T11:00:00.000Z',
    deadlineAt: '2026-08-25T11:00:00.000Z',
    attempt: 1,
    maxAttempts: 2,
    error: 'usage limit reached',
  };
  // No record says which host's disk holds a checkout: another host may still own the run.
  test.each([
    ['paused', { wait: timeWait }],
    ['failed', { scheduled_resume }],
  ] as const)(
    'a %s run whose directory is missing on this host is retried, and says why',
    async (status, metadata) => {
      mockListDueWorkflowContinuations.mockResolvedValue([run('elsewhere', status, metadata)]);
      const [outcome] = await wakeDueWorkflowContinuations(store, now, async () => ({
        kind: 'refused',
        refusal: {
          kind: 'checkout_missing',
          path: '/tmp/worktree',
          message: 'gone',
          restartCommand: 'archon workflow restart --run elsewhere',
        },
      }));
      expect(outcome).toMatchObject({
        runId: 'elsewhere',
        kind: 'checkout_missing',
        message: 'gone',
      });
      expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
      expect(mockFailWorkflowRun).not.toHaveBeenCalled();
      expect(mockDeferWorkflowContinuation.mock.calls).toMatchObject([
        ['elsewhere', expect.any(String), {}, { reason: 'checkout_missing', message: 'gone' }],
      ]);
    }
  );
});

test('a row waiting for capacity is deferred and keeps its outcome', async () => {
  mockListDueWorkflowContinuations.mockResolvedValue([run('full', 'paused', { wait: timeWait })]);
  mockDeferWorkflowContinuation.mockReset();
  mockDeferWorkflowContinuation.mockResolvedValue(undefined);
  const blocker = { kind: 'run' as const, id: 'holder' };
  const outcomes = await wakeDueWorkflowContinuations(
    store,
    new Date('2026-08-24T11:00:00.000Z'),
    async () => ({
      kind: 'refused',
      refusal: { kind: 'resource_busy', state: 'waiting', blocker, message: 'busy' },
    })
  );
  expect(outcomes).toEqual([
    { runId: 'full', kind: 'waiting_for_capacity', blocker, message: 'busy' },
  ]);
  // Now, not a minute later: the due list holds the run until the slot has room.
  expect(mockDeferWorkflowContinuation).toHaveBeenCalledWith(
    'full',
    '2026-08-24T11:00:00.000Z',
    timeCursor,
    undefined
  );
});

test('a thrown structural source failure stops retrying at the bound and warns once', async () => {
  const candidate = run('structural-source', 'paused', {
    wait: timeWait,
  });
  mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
  mockDeferWorkflowContinuation.mockClear();
  mockWarn.mockClear();
  const resume = mock(async () => {
    throw new WorkflowSourceUnavailableError(
      '/owning-host/source/manifest.json',
      new Error('ENOENT')
    );
  });
  for (let attempt = 0; attempt < 8; attempt++) {
    await wakeDueWorkflowContinuations(
      store,
      new Date(Date.parse('2026-08-24T11:00:00Z') + attempt * 60_000),
      resume
    );
  }
  expect(resume).toHaveBeenCalledTimes(3);
  expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(2);
  expect(mockWarn).toHaveBeenCalledTimes(1);
  expect(candidate.status).toBe('paused');
});
async function sourceFixture(): Promise<string> {
  const root = trackTempRoot(await fs.mkdtemp(join(tmpdir(), 'continuation-source-')));
  const content = 'frozen';
  await fs.writeFile(join(root, 'source.txt'), content);
  const hash = createHash('sha256').update(content).digest('hex');
  await fs.writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({
      version: 1,
      engine_version: 'test',
      origin: root,
      captured_at: new Date().toISOString(),
      digest: createHash('sha256').update(`source.txt\0${hash}\n`).digest('hex'),
      file_count: 1,
      byte_count: content.length,
      scopes: [],
      source_config: DEFAULT_WORKFLOW_SOURCE_CONFIG,
    })
  );
  return root;
}

for (const read of ['manifest', 'directory', 'file'] as const) {
  test(`temporary ${read} read failures keep retrying and recover`, async () => {
    const root = await sourceFixture();
    const manifest = await fs.readFile(join(root, 'manifest.json'), 'utf8');
    const candidate = run(`transient-${read}`, 'paused', {
      wait: timeWait,
    });
    mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
    mockDeferWorkflowContinuation.mockClear();
    const resume = mock(async () => {
      await loadWorkflowSource(root);
      return {
        kind: 'accepted' as const,
        run: candidate,
        workflow,
        settled: Promise.resolve({ success: true as const, workflowRunId: candidate.id }),
      };
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      const cause = Object.assign(new Error('temporary descriptor shortage'), { code: 'EMFILE' });
      const reader =
        read === 'directory'
          ? spyOn(fs, 'readdir').mockRejectedValue(cause)
          : (() => {
              const fileReader = spyOn(fs, 'readFile').mockRejectedValue(cause);
              if (read === 'file') fileReader.mockResolvedValueOnce(manifest);
              return fileReader;
            })();
      const now = new Date(Date.parse('2026-08-24T11:00:00Z') + attempt * 60_000);
      try {
        await wakeDueWorkflowContinuations(store, now, resume);
        expect(mockDeferWorkflowContinuation).toHaveBeenLastCalledWith(
          candidate.id,
          new Date(now.getTime() + 60_000).toISOString(),
          timeCursor,
          undefined
        );
      } finally {
        reader.mockRestore();
      }
    }
    const outcomes = await wakeDueWorkflowContinuations(
      store,
      new Date('2026-08-24T12:00:00Z'),
      resume
    );
    expect(resume).toHaveBeenCalledTimes(6);
    expect(outcomes[0]?.kind).toBe('accepted');
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(5);
  });
}

test('temporary discovery reads keep retrying through resolution and recover', async () => {
  const root = await sourceFixture();
  const manifest = { ...(await loadWorkflowSource(root)).manifest };
  await fs.unlink(join(root, 'source.txt'));
  const relativePath = 'project/.archon/workflows/deliver.yaml';
  const workflowPath = join(root, relativePath);
  const content =
    'name: deliver\ndescription: Test workflow\nnodes:\n  - id: done\n    bash: echo done\n';
  await fs.mkdir(join(root, 'project/.archon/workflows'), { recursive: true });
  await fs.writeFile(workflowPath, content);
  const manifestPath = join(root, 'manifest.json');
  const hash = createHash('sha256').update(content).digest('hex');
  manifest.digest = createHash('sha256').update(`${relativePath}\0${hash}\n`).digest('hex');
  manifest.byte_count = content.length;
  manifest.scopes = ['project'];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const capture = await loadWorkflowSource(root);
  const candidate = run('transient-discovery', 'paused', {
    wait: timeWait,
    workflow_source: { ...capture.manifest, root },
  });
  const { resolveRunWorkflow } = await import('./resolve-run-workflow');
  const { createWorkflowDeps } = await import('./store-adapter');
  const deps = createWorkflowDeps();
  mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
  mockDeferWorkflowContinuation.mockClear();
  mockWarn.mockClear();
  const resume = mock(async () => {
    const result = await resolveRunWorkflow(deps, candidate, root, {});
    return result.ok
      ? {
          kind: 'accepted' as const,
          run: candidate,
          workflow,
          settled: Promise.resolve({ success: true as const, workflowRunId: candidate.id }),
        }
      : { kind: 'unavailable' as const, reason: result.message, sourceError: result.sourceError };
  });
  const cause = Object.assign(new Error('temporary descriptor shortage'), { code: 'EMFILE' });
  const readFile = fs.readFile;
  for (let attempt = 0; attempt < 5; attempt++) {
    const reader = spyOn(fs, 'readFile')
      .mockImplementation(readFile)
      .mockImplementationOnce(readFile)
      .mockImplementationOnce(readFile)
      .mockImplementationOnce(readFile)
      .mockImplementationOnce(readFile)
      .mockRejectedValueOnce(cause);
    try {
      const now = new Date(Date.parse('2026-08-24T11:00:00Z') + attempt * 60_000);
      const outcomes = await wakeDueWorkflowContinuations(store, now, resume);
      expect(outcomes[0]?.kind).toBe('failed');
      expect(reader.mock.calls[4]).toEqual([workflowPath, 'utf-8']);
      expect(mockDeferWorkflowContinuation).toHaveBeenLastCalledWith(
        candidate.id,
        new Date(now.getTime() + 60_000).toISOString(),
        timeCursor,
        undefined
      );
    } finally {
      reader.mockRestore();
    }
  }
  const outcomes = await wakeDueWorkflowContinuations(
    store,
    new Date('2026-08-24T12:00:00Z'),
    resume
  );
  expect(resume).toHaveBeenCalledTimes(6);
  expect(outcomes[0]?.kind).toBe('accepted');
  expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(5);
  expect(
    mockWarn.mock.calls.filter(([, message]) => message.includes('This host stopped'))
  ).toHaveLength(0);
  expect(candidate.status).toBe('paused');
});

// A manifest that does not parse, a capture that is not the run's, a record that cannot be
// read, and a workflow gone from the capture: workflow-source tests own each detection.
for (const failure of ['json', 'identity', 'record', 'workflow'] as const) {
  test(`structural ${failure} refusal survives resolution and stops retrying`, async () => {
    const root = await sourceFixture();
    const manifestPath = join(root, 'manifest.json');
    const manifest = (await loadWorkflowSource(root)).manifest;
    const candidate = run(`structural-${failure}`, 'paused', {
      wait: timeWait,
      workflow_source: {
        ...manifest,
        root,
        ...(failure === 'identity' ? { digest: 'different-run-digest' } : {}),
      },
    });
    if (failure === 'json') await fs.writeFile(manifestPath, '{');
    if (failure === 'record') candidate.metadata.workflow_source = { version: 99 };
    const reasons = {
      json: 'not valid JSON',
      identity: 'not the one this run recorded',
      record: 'source record cannot be read',
      workflow: 'no longer contains that workflow',
    };
    const { resolveRunWorkflow } = await import('./resolve-run-workflow');
    const { createWorkflowDeps } = await import('./store-adapter');
    const deps = createWorkflowDeps();
    mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
    mockDeferWorkflowContinuation.mockClear();
    mockWarn.mockClear();
    const resume = mock(async () => {
      const result = await resolveRunWorkflow(deps, candidate, root, {});
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('invalid source admitted');
      expect(result.message).toContain(reasons[failure]);
      return {
        kind: 'unavailable' as const,
        reason: result.message,
        sourceError: result.sourceError,
      };
    });
    for (let i = 0; i < 8; i++)
      await wakeDueWorkflowContinuations(store, new Date('2026-08-24T12:00:00Z'), resume);
    expect(resume).toHaveBeenCalledTimes(3);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(2);
    const warnings = mockWarn.mock.calls.filter(([, message]) =>
      message.includes('This host stopped')
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[0]).toMatchObject({
      runId: candidate.id,
      path: failure === 'record' ? undefined : failure === 'json' ? manifestPath : root,
    });
    expect(warnings[0]?.[1]).toContain(`archon workflow resume --run ${candidate.id}`);
    expect(warnings[0]?.[1]).toContain(`archon workflow abandon --run ${candidate.id}`);
    if (failure === 'record') expect(warnings[0]?.[1]).toContain('path unavailable');
    expect(candidate.status).toBe('paused');
  });
}

for (const replacement of [false, true]) {
  test(`a missing captured file${replacement ? ' with an equal-count replacement' : ''} reaches the bound and warns once`, async () => {
    const root = await sourceFixture();
    await fs.unlink(join(root, 'source.txt'));
    if (replacement) await fs.writeFile(join(root, 'other.txt'), 'frozen');
    const candidate = run(`missing-entry-${replacement}`, 'paused', {
      wait: timeWait,
    });
    mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
    mockDeferWorkflowContinuation.mockClear();
    mockWarn.mockClear();
    const resume = mock(async () => {
      await loadWorkflowSource(root);
      return {
        kind: 'refused' as const,
        refusal: { kind: 'already_continuing' as const, message: 'continuing' },
      };
    });
    for (let i = 0; i < 8; i++)
      await wakeDueWorkflowContinuations(store, new Date('2026-08-24T12:00:00Z'), resume);
    expect(resume).toHaveBeenCalledTimes(3);
    expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(2);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0]?.[0]).toMatchObject({ path: root, runId: candidate.id });
    expect(candidate.status).toBe('paused');
  });
}

test('a run this host gave up on is left out of its pass, and the others are taken', async () => {
  const candidates = Array.from({ length: 3 }, (_, i) =>
    run(`queue-${i}`, 'paused', {
      wait: timeWait,
    })
  );
  mockListDueWorkflowContinuations.mockResolvedValue(candidates);
  const resume = mock(async (candidate: WorkflowRun) =>
    candidate.id === 'queue-2'
      ? {
          kind: 'accepted' as const,
          run: candidate,
          workflow,
          settled: Promise.resolve({ success: true as const, workflowRunId: candidate.id }),
        }
      : {
          kind: 'unavailable' as const,
          reason: 'source unreadable',
          sourceError: new WorkflowSourceUnavailableError('/foreign/source', new Error('ENOENT')),
        }
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    await wakeDueWorkflowContinuations(store, new Date('2026-08-24T11:00:00Z'), resume);
  }
  resume.mockClear();
  const outcomes = await wakeDueWorkflowContinuations(
    store,
    new Date('2026-08-24T12:00:00Z'),
    resume
  );
  expect(resume).toHaveBeenCalledTimes(1);
  expect(outcomes).toEqual([expect.objectContaining({ runId: 'queue-2', kind: 'accepted' })]);
});

test('a manually recovered run can wake at its next occurrence and warns only once per process', async () => {
  const { createFileWorkflowStore } = await import('@archon/workflows/file-store');
  const root = trackTempRoot(await fs.mkdtemp(join(tmpdir(), 'continuation-recovery-')));
  const persisted = await createFileWorkflowStore({ root });
  const candidate = await persisted.createWorkflowRun({
    workflow_name: 'deliver',
    user_message: '',
  });
  await persisted.claimPendingWorkflowRun(candidate.id);
  const wait = {
    owner: 'node' as const,
    kind: 'time' as const,
    nodeId: 'delay',
    waitingSince: '2026-08-24T10:00:00Z',
    resumeAt: '2026-08-24T11:00:00Z',
  };
  await persisted.pauseWorkflowRunForWait(candidate.id, wait, {
    kind: 'started',
    stepName: 'delay',
  });
  mockWarn.mockClear();
  const refuse = mock(async () => ({
    kind: 'unavailable' as const,
    reason: 'source unavailable',
    sourceError: new WorkflowSourceUnavailableError('/foreign/source', new Error('missing')),
  }));
  for (let i = 0; i < 4; i++)
    await wakeDueWorkflowContinuations(
      persisted,
      new Date(Date.parse('2026-08-24T12:00:00Z') + i * 60_000),
      refuse
    );
  expect(refuse).toHaveBeenCalledTimes(3);
  await persisted.resumeWorkflowRun(candidate.id);
  await persisted.pauseWorkflowRunForWait(
    candidate.id,
    { ...wait, waitingSince: '2026-08-24T12:00:00Z', resumeAt: '2026-08-24T13:00:00Z' },
    { kind: 'started', stepName: 'delay' }
  );
  const accept = mock(async (_run: WorkflowRun, cursor: WorkflowResumeCursor) => {
    expect(cursor).toEqual({ kind: 'wait', nodeId: 'delay', resumeAt: '2026-08-24T13:00:00Z' });
    const resumed = await persisted.resumeWorkflowRun(candidate.id, cursor);
    return {
      kind: 'accepted' as const,
      run: resumed,
      workflow,
      settled: Promise.resolve({ success: true as const, workflowRunId: candidate.id }),
    };
  });
  expect(
    (await wakeDueWorkflowContinuations(persisted, new Date('2026-08-24T14:00:00Z'), accept))[0]
      ?.kind
  ).toBe('accepted');
  expect(accept).toHaveBeenCalledTimes(1);
  await persisted.pauseWorkflowRunForWait(
    candidate.id,
    {
      ...wait,
      nodeId: 'later',
      waitingSince: '2026-08-24T14:00:00Z',
      resumeAt: '2026-08-24T15:00:00Z',
    },
    { kind: 'started', stepName: 'later' }
  );
  for (let i = 0; i < 4; i++)
    await wakeDueWorkflowContinuations(
      persisted,
      new Date(Date.parse('2026-08-24T16:00:00Z') + i * 60_000),
      refuse
    );
  expect(refuse).toHaveBeenCalledTimes(6);
  expect(
    mockWarn.mock.calls.filter(([, message]) => message.includes('This host stopped'))
  ).toHaveLength(1);
  expect((await persisted.getWorkflowRun(candidate.id))?.status).toBe('paused');
});

async function discoveryRecoveryFixture(
  id: string,
  files: Record<string, string>,
  config = DEFAULT_WORKFLOW_SOURCE_CONFIG,
  workflowName = 'deliver'
) {
  const root = await sourceFixture();
  const manifest = { ...(await loadWorkflowSource(root)).manifest };
  await fs.unlink(join(root, 'source.txt'));
  const digest = createHash('sha256');
  for (const [relative, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    await fs.mkdir(join(root, relative, '..'), { recursive: true });
    await fs.writeFile(join(root, relative), content);
    digest.update(`${relative}\0${createHash('sha256').update(content).digest('hex')}\n`);
  }
  manifest.digest = digest.digest('hex');
  manifest.file_count = Object.keys(files).length;
  manifest.byte_count = Object.values(files).reduce(
    (total, content) => total + Buffer.byteLength(content),
    0
  );
  manifest.source_config = config;
  await fs.writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  const capture = await loadWorkflowSource(root);
  const candidate = run(id, 'paused', {
    workflow_source: { ...capture.manifest, root },
    wait: timeWait,
  });
  candidate.workflow_name = workflowName;
  const { resolveRunWorkflow } = await import('./resolve-run-workflow');
  const { createWorkflowDeps } = await import('./store-adapter');
  const deps = createWorkflowDeps();
  expect(await resolveRunWorkflow(deps, candidate, root, {})).toMatchObject({ ok: true });
  const resume = mock(async () => {
    const result = await resolveRunWorkflow(deps, candidate, root, {});
    return result.ok
      ? {
          kind: 'accepted' as const,
          run: candidate,
          workflow,
          settled: Promise.resolve({ success: true as const, workflowRunId: candidate.id }),
        }
      : { kind: 'unavailable' as const, reason: result.message, sourceError: result.sourceError };
  });
  mockListDueWorkflowContinuations.mockResolvedValue([candidate]);
  mockDeferWorkflowContinuation.mockClear();
  mockWarn.mockClear();
  return { root, candidate, resume };
}

async function expectDiscoveryRecovery(
  { candidate, resume }: Awaited<ReturnType<typeof discoveryRecoveryFixture>>,
  restore: () => void
) {
  try {
    for (let i = 0; i < 5; i++) {
      const now = new Date(Date.parse('2026-08-24T12:00:00Z') + i * 60_000);
      expect((await wakeDueWorkflowContinuations(store, now, resume))[0]?.kind).toBe('failed');
      expect(mockDeferWorkflowContinuation).toHaveBeenLastCalledWith(
        candidate.id,
        new Date(now.getTime() + 60_000).toISOString(),
        timeCursor,
        undefined
      );
    }
  } finally {
    restore();
  }
  expect(
    (await wakeDueWorkflowContinuations(store, new Date('2026-08-24T13:00:00Z'), resume))[0]?.kind
  ).toBe('accepted');
  expect(resume).toHaveBeenCalledTimes(6);
  expect(mockDeferWorkflowContinuation).toHaveBeenCalledTimes(5);
  expect(
    mockWarn.mock.calls.filter(([, message]) => message.includes('This host stopped'))
  ).toHaveLength(0);
}

for (const scope of ['packaged', 'project', 'configured'] as const) {
  const operations = scope === 'packaged' ? (['read'] as const) : (['read', 'inspect'] as const);
  for (const operation of operations) {
    test(`temporary ${scope} command ${operation} keeps retrying and recovers`, async () => {
      const dir =
        scope === 'packaged'
          ? 'project/.archon/workflows/pack/block/commands'
          : scope === 'project'
            ? 'project/.archon/commands'
            : 'project/custom-commands';
      const commandName =
        scope === 'packaged' ? '__archon_pack__project:pack:block::review' : 'review';
      const fixture = await discoveryRecoveryFixture(
        `command-recovery-${scope}-${operation}`,
        {
          'project/.archon/workflows/deliver.yaml':
            'name: deliver\ndescription: Test\nnodes:\n  - id: inc\n    include: nested\n',
          'project/.archon/workflows/nested.yaml':
            'name: nested\ndescription: Test\nnodes:\n  - id: inc\n    include: block\n',
          'project/.archon/workflows/block.yaml': JSON.stringify({
            name: 'block',
            description: 'Test',
            nodes:
              scope === 'project' && operation === 'inspect'
                ? [
                    {
                      id: 'group',
                      loop: {
                        until_bash: 'true',
                        max_iterations: 1,
                        nodes: [{ id: 'act', command: commandName }],
                      },
                    },
                  ]
                : [{ id: 'act', command: commandName }],
          }),
          [`${dir}/review.md`]: 'Review the changes.',
        },
        {
          ...DEFAULT_WORKFLOW_SOURCE_CONFIG,
          ...(scope === 'configured' ? { command_folder: 'custom-commands' } : {}),
        }
      );
      const cause = Object.assign(new Error('temporary I/O failure'), { code: 'EMFILE' });
      const readFile = fs.readFile;
      const findCommandFiles = paths.findCommandFiles;
      const fault =
        operation === 'read'
          ? spyOn(fs, 'readFile').mockImplementation(
              new Proxy(readFile, {
                apply(target, receiver, args) {
                  if (args[0] === join(fixture.root, dir, 'review.md') && args[1] === 'utf-8')
                    return Promise.reject(cause);
                  return Reflect.apply(target, receiver, args);
                },
              })
            )
          : spyOn(paths, 'findCommandFiles').mockImplementation(async directory => {
              if (directory === join(fixture.root, dir)) throw cause;
              return findCommandFiles(directory);
            });
      await expectDiscoveryRecovery(fixture, () => fault.mockRestore());
    });
  }
}

for (const scope of ['project', 'installed', 'project-shared'] as const) {
  test(`${scope} script inspection failure blocks the capture and retries until readable`, async () => {
    const shared = scope === 'project-shared';
    const base = scope === 'installed' ? 'installed/acme.pack' : 'project/.archon/workflows/pack';
    const fixture = await discoveryRecoveryFixture(
      `script-recovery-${scope}`,
      {
        [`${base}/deliver/workflow.yaml`]:
          'name: deliver\ndescription: Test\nnodes:\n  - id: act\n    script: task\n    runtime: bun\n',
        [`${base}/deliver/scripts/task.ts`]: 'console.log("done");',
        [`${base}/healthy/healthy.yaml`]:
          'name: healthy\ndescription: Test\nnodes:\n  - id: act\n    script: task\n    runtime: bun\n',
        [`${base}/healthy/scripts/task.ts`]: 'console.log("healthy");',
        ...(shared
          ? {
              'project/.archon/workflows/shared.yaml':
                'name: shared\ndescription: Test\nnodes:\n  - id: act\n    script: unrelated\n    runtime: bun\n',
              'project/.archon/workflows/healthy-shared.yaml':
                'name: healthy-shared\ndescription: Test\nnodes:\n  - id: act\n    script: good\n    runtime: bun\n',
              [`project/.archon/scripts/good.ts`]: 'console.log("healthy");',
              [`project/.archon/scripts/unrelated.ts`]: 'console.log("unrelated");',
            }
          : {}),
        ...(scope === 'installed'
          ? {
              [`${base}/archon-plugin.json`]: JSON.stringify({
                schemaVersion: 1,
                kind: 'workflow-pack',
                name: 'pack',
                description: 'Test',
                entrypoints: { deliver: 'deliver/workflow.yaml', healthy: 'healthy/healthy.yaml' },
              }),
            }
          : {}),
      },
      DEFAULT_WORKFLOW_SOURCE_CONFIG,
      scope === 'installed' ? 'acme/pack:deliver' : shared ? 'shared' : 'deliver'
    );
    const cause = Object.assign(new Error('temporary I/O failure'), {
      code: 'EIO',
      syscall: 'stat',
    });
    const stat = fs.stat;
    const inspect = spyOn(fs, 'stat').mockImplementation(
      new Proxy(stat, {
        apply(target, receiver, args) {
          if (
            args[0] ===
            join(
              fixture.root,
              shared ? `project/.archon/scripts/unrelated.ts` : `${base}/deliver/scripts/task.ts`
            )
          )
            return Promise.reject(cause);
          return Reflect.apply(target, receiver, args);
        },
      })
    );
    try {
      const { resolveRunWorkflow } = await import('./resolve-run-workflow');
      const { createWorkflowDeps } = await import('./store-adapter');
      const healthy = {
        ...fixture.candidate,
        workflow_name: scope === 'installed' ? 'acme/pack:healthy' : 'healthy',
      };
      // A transient read failure is a fault, not a refusal: it propagates.
      await expect(
        resolveRunWorkflow(createWorkflowDeps(), healthy, fixture.root, {})
      ).rejects.toThrow();
      if (shared) {
        await expect(
          resolveRunWorkflow(
            createWorkflowDeps(),
            { ...fixture.candidate, workflow_name: 'healthy-shared' },
            fixture.root,
            {}
          )
        ).rejects.toThrow();
      }
      await expectDiscoveryRecovery(fixture, () => inspect.mockRestore());
    } finally {
      inspect.mockRestore();
    }
  });
}
