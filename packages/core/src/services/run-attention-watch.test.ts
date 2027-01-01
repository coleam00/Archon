// @archon-test-isolated
import { describe, test, expect, mock, afterEach, beforeEach, jest } from 'bun:test';
import { hostname } from 'node:os';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunLiveOwnerWatchEvent, RunLiveOwnerWatchResult } from './run-live-owner';
import { executionClaim, type AttentionSignal } from '@archon/workflows/store';
import { DEFAULT_TEST_TIMEOUT_MS } from '@archon/paths/test-utils';

/**
 * The rows the waiter can see, keyed by run id. Mutating this between reads is how a
 * test simulates another process committing a transition.
 */
const rows = new Map<string, WorkflowRun>();
const mockGetWorkflowRun = mock((id: string) => Promise.resolve(rows.get(id) ?? null));

const store = {
  getWorkflowRun: mockGetWorkflowRun,
  findChildRuns: (id: string) =>
    Promise.resolve([...rows.values()].filter(run => run.parent_run_id === id)),
};
let subscribeAttention: AttentionSignal | undefined;

const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
};
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

let reachableOwners: Set<string> | null = null;
const ownerEvents = new Map<string, (event: RunLiveOwnerWatchEvent) => void>();
const ownerUnsubscribes: ReturnType<typeof mock>[] = [];
const mockWatchRunLiveOwner = mock(
  (
    runId: string,
    onEvent: (event: RunLiveOwnerWatchEvent) => void
  ): Promise<RunLiveOwnerWatchResult> => {
    if (reachableOwners !== null && !reachableOwners.has(runId))
      return Promise.resolve({ kind: 'unreachable' });
    ownerEvents.set(runId, onEvent);
    const unsubscribe = mock(() => undefined);
    ownerUnsubscribes.push(unsubscribe);
    return Promise.resolve({ kind: 'attached', handle: { unsubscribe } });
  }
);
let ownedInProcess = new Set<string>();
const realRunLiveOwner = { ...(await import('./run-live-owner')) };
mock.module('./run-live-owner', () => ({
  ...realRunLiveOwner,
  isRunOwnedByThisProcess: (runId: string): boolean => ownedInProcess.has(runId),
  watchRunLiveOwner: mockWatchRunLiveOwner,
}));

const { observeRunOwner, observeStartExecutor, runOwnerLossWatch, waitForRunAttention } =
  await import('./run-attention-watch');
const { DETACHED_RUN_STOP_HANDOFF_GRACE_MS, DETACHED_RUN_TERMINATION_MAX_MS } = await import(
  './run-stop-bounds'
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const localUid = process.getuid?.();
const localOwner = {
  execution_owner: {
    host: hostname(),
    pid: 4242,
    ...(localUid === undefined ? {} : { uid: localUid }),
  },
};
const foreignOwner = { execution_owner: { host: 'other-host.invalid', pid: 4242 } };

/** Rows carry this host's execution-owner stamp unless a test says otherwise. */
function putRun(id: string, over: Partial<WorkflowRun> = {}): WorkflowRun {
  const run = {
    origin: { conversationId: 'conv-1' },
    id,
    workflow_name: 'demo',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    user_message: 'go',
    metadata: localOwner,
    started_at: new Date('2026-08-28T10:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    ...over,
  } as WorkflowRun;
  rows.set(id, run);
  return run;
}

/** A run paused at an approval-form attention wait at `nodeId`. */
const ask = (nodeId = 'review', over: Record<string, unknown> = {}) => ({
  wait: {
    owner: 'node',
    nodeId,
    kind: 'attention',
    pauseId: `${nodeId}-1`,
    waitingSince: '2026-08-28T10:00:00.000Z',
    message: 'Approve the plan.',
    form: 'approval',
    ...over,
  },
});

/** A run paused at `nodeId` on its sub-runs. */
const children = (nodeId: string, ...childRunIds: string[]) => ({
  wait: {
    owner: 'node',
    nodeId,
    kind: 'children',
    pauseId: `${nodeId}-1`,
    waitingSince: '2026-08-28T10:00:00.000Z',
    childRunIds,
  },
});

const stopRequest = { at: '2026-12-01T10:00:00.000Z', by: 'ana' };

const stalledCall = {
  streamId: 'stream',
  nodeId: 'implement',
  provider: 'codex',
  toolCallId: 'tool',
  name: 'bash',
  startedAt: '2026-10-01T00:00:00.000Z',
  lastProgressAt: '2026-10-01T00:00:00.000Z',
  raisedAt: '2026-10-01T00:30:00.000Z',
  thresholdMs: 1800000,
};

/** A run paused on a timer: the clock, not a person, owns its resumption. */
const timeWait = {
  wait: {
    owner: 'node',
    nodeId: 'hold',
    kind: 'time',
    waitingSince: '2026-08-28T10:00:00.000Z',
    resumeAt: '2026-08-28T11:00:00.000Z',
  },
};

/** A wait of `kind` a host resumes at its deadline. */
const hostedWait = (kind: string) => ({
  owner: 'node',
  nodeId: 'hold',
  kind,
  pauseId: 'hold-1',
  waitingSince: '2026-08-28T10:00:00.000Z',
  resumeAt: '2026-08-28T11:00:00.000Z',
  ...(kind === 'event' ? { event: 'checks' } : {}),
});

/** A run paused at `hostedWait(kind)` that a host gave up on, at that wait unless `cursor` says. */
function givenUp(kind: string, reason?: 'checkout_gone', cursor: Record<string, unknown> = {}) {
  const pause = hostedWait(kind);
  const { nodeId, resumeAt, pauseId } = pause;
  return {
    ...localOwner,
    wait: pause,
    continuation_given_up: {
      ...(reason === undefined ? {} : { reason }),
      at: '2026-08-28T11:05:00.000Z',
      attempts: 3,
      path: '/tmp/gone',
      cursor: { kind: 'wait', nodeId, resumeAt, pauseId, ...cursor },
    },
  };
}

const wait = (runId: string, over: Record<string, unknown> = {}) =>
  waitForRunAttention({ ...store, subscribeAttention }, runId, {
    pollIntervalMs: 5,
    deadlineMs: 3000,
    ...over,
  });

async function waitForOwner(runId: string): Promise<void> {
  const deadline = Date.now() + DEFAULT_TEST_TIMEOUT_MS;
  while (!ownerEvents.has(runId)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for owner ${runId}`);
    await Bun.sleep(5);
  }
}

beforeEach(() => {
  rows.clear();
  mockGetWorkflowRun.mockImplementation((id: string) => Promise.resolve(rows.get(id) ?? null));
  mockGetWorkflowRun.mockClear();
  subscribeAttention = undefined;
  reachableOwners = null;
  ownedInProcess = new Set();
  ownerEvents.clear();
  ownerUnsubscribes.length = 0;
  mockWatchRunLiveOwner.mockClear();
});

// Not in a test's own `finally`: a test that times out never reaches it.
afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------

describe('waitForRunAttention', () => {
  test.each([false, true])(
    'running advisory returns the affected child identity: %s',
    async child => {
      const affected = putRun('affected', { metadata: { tool_call_attention: [stalledCall] } });
      if (child)
        putRun('parent', {
          status: 'paused',
          metadata: children('sub', 'affected'),
        });
      const result = await wait(child ? 'parent' : 'affected');
      expect(result).toMatchObject({
        kind: 'attention',
        attention: {
          kind: 'stalled_tool_calls',
          runId: 'affected',
          status: 'running',
          calls: [{ nodeId: 'implement', toolCallId: 'tool' }],
        },
      });
      expect(affected.status).toBe('running');
      expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
      affected.metadata = {};
      expect(await wait('affected', { deadlineMs: 10 })).toMatchObject({
        kind: 'deadline',
        observedStatus: 'running',
      });
    }
  );
  test('returns not_found for an id that names no run', async () => {
    // Distinct from every other outcome: waiting on an id that does not exist must
    // not look like waiting on a live run.
    expect(await wait('nope')).toEqual({ kind: 'not_found', runId: 'nope' });
  });

  test('an already-terminal run answers on the first read, with no waiting and no attachment', async () => {
    // AC4: durable, not live-only. A host that attaches after the transition gets
    // the same value one that attached before it would have.
    const at = new Date('2026-08-28T11:00:00.000Z');
    putRun('r1', { status: 'completed', completed_at: at });
    const attached: string[] = [];

    const result = await wait('r1', { onAttached: (status: string) => attached.push(status) });

    expect(result).toEqual({
      kind: 'attention',
      attention: { kind: 'terminal', runId: 'r1', status: 'completed', at },
    });
    expect(mockGetWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
    // Nothing was ever waited for, so there is no watch to announce.
    expect(attached).toEqual([]);
  });

  test('reports owner_lost after a second active read without mutating the row', async () => {
    const before = putRun('r1', { status: 'running' });
    reachableOwners = new Set();

    expect(await wait('r1')).toEqual({
      kind: 'owner_lost',
      runId: 'r1',
      observedStatus: 'running',
      lost: { id: 'r1', status: 'running' },
    });
    expect(mockGetWorkflowRun.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(rows.get('r1')).toEqual(before);
  });

  test('owner_lost carries the stop request of the watched run', async () => {
    putRun('r1', { metadata: { ...localOwner, stop_requested: stopRequest } });
    reachableOwners = new Set();

    expect(await wait('r1')).toMatchObject({
      kind: 'owner_lost',
      lost: { id: 'r1', status: 'running', stopRequested: stopRequest },
    });
  });

  test.each([
    ['never began', { status: 'pending' }, {}],
    [
      'was asked to stop',
      { status: 'running', metadata: { ...localOwner, stop_requested: stopRequest } },
      { stopRequested: stopRequest },
    ],
  ] as const)('owner_lost of a paused parent names its sub-run that %s', async (_, sub, stop) => {
    putRun('P', { status: 'paused', metadata: { ...localOwner, ...children('work', 'C') } });
    putRun('C', { ...sub, parent_run_id: 'P' });
    reachableOwners = new Set();

    expect(await wait('P')).toEqual({
      kind: 'owner_lost',
      runId: 'P',
      observedStatus: 'paused',
      lost: { id: 'C', status: sub.status, ...stop },
    });
  });

  test('an owner on another host is unknown, not lost, and the wait keeps watching', async () => {
    const before = putRun('r1', { status: 'running', metadata: foreignOwner });
    reachableOwners = new Set();
    const announced: unknown[] = [];

    const result = await wait('r1', {
      deadlineMs: 50,
      onAttached: (...args: unknown[]) => {
        announced.push(args);
      },
    });

    expect(result).toEqual({ kind: 'deadline', runId: 'r1', observedStatus: 'running' });
    expect(announced).toEqual([
      ['running', { kind: 'unknown', recordedOwner: foreignOwner.execution_owner }],
    ]);
    expect(rows.get('r1')).toEqual(before);
  });

  test.skipIf(localUid === undefined)(
    'an owner on this host under another user is unknown, not lost',
    async () => {
      putRun('r1', {
        status: 'running',
        metadata: { execution_owner: { host: hostname(), pid: 4242, uid: (localUid ?? 0) + 1 } },
      });
      reachableOwners = new Set();

      expect(await wait('r1', { deadlineMs: 50 })).toMatchObject({ kind: 'deadline' });
    }
  );

  test('a run that records no owner is unknown, not lost', async () => {
    putRun('r1', { status: 'running', metadata: {} });
    reachableOwners = new Set();
    const announced: unknown[] = [];

    expect(
      await wait('r1', {
        deadlineMs: 50,
        onAttached: (...args: unknown[]) => {
          announced.push(args);
        },
      })
    ).toMatchObject({ kind: 'deadline' });
    expect(announced).toEqual([['running', { kind: 'unknown', recordedOwner: undefined }]]);
  });

  test('a wait on an owner on another host still answers from the durable row', async () => {
    putRun('r1', { status: 'running', metadata: foreignOwner });
    reachableOwners = new Set();

    expect(
      await wait('r1', {
        onAttached: () => {
          putRun('r1', {
            status: 'completed',
            metadata: foreignOwner,
            completed_at: new Date(),
          });
        },
      })
    ).toMatchObject({ kind: 'attention', attention: { kind: 'terminal', status: 'completed' } });
  });

  test('keeps an unproven ancestor waiting even when the child endpoint is absent', async () => {
    putRun('parent', { status: 'running' });
    putRun('child', { status: 'running', parent_run_id: 'parent' });
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unreachable' }));
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unproven' }));
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unreachable' }));
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unproven' }));

    expect(await wait('child', { deadlineMs: 0 })).toEqual({
      kind: 'deadline',
      runId: 'child',
      observedStatus: 'running',
    });
    expect(mockWatchRunLiveOwner.mock.calls.map(call => call[0])).toEqual([
      'child',
      'parent',
      'child',
      'parent',
    ]);
  });

  test('a terminal row racing a missing owner wins', async () => {
    const running = putRun('r1', { status: 'running' });
    const completed = { ...running, status: 'completed', completed_at: new Date() } as WorkflowRun;
    reachableOwners = new Set();
    let reads = 0;
    mockGetWorkflowRun.mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? running : completed;
    });

    expect(await wait('r1')).toMatchObject({
      kind: 'attention',
      attention: { kind: 'terminal', status: 'completed' },
    });
  });

  test('owner attention wakes a durable re-read without waiting for the interval', async () => {
    putRun('r1', { status: 'running' });
    const pending = waitForRunAttention(store, 'r1', { pollIntervalMs: 60_000, deadlineMs: 3000 });
    await waitForOwner('r1');
    putRun('r1', { status: 'completed', completed_at: new Date() });
    ownerEvents.get('r1')?.('attention');

    expect(await pending).toMatchObject({
      kind: 'attention',
      attention: { kind: 'terminal', status: 'completed' },
    });
  });

  test('an unexpected owner disconnect wakes immediately as owner_lost', async () => {
    putRun('r1', { status: 'running' });
    const pending = waitForRunAttention(store, 'r1', { pollIntervalMs: 60_000, deadlineMs: 3000 });
    await waitForOwner('r1');
    reachableOwners = new Set();
    ownerEvents.get('r1')?.('disconnected');

    expect(await pending).toEqual({
      kind: 'owner_lost',
      runId: 'r1',
      observedStatus: 'running',
      lost: { id: 'r1', status: 'running' },
    });
  });

  test('does not lose a disconnect delivered with the owner handshake', async () => {
    putRun('r1', { status: 'running' });
    reachableOwners = new Set(['r1']);
    mockWatchRunLiveOwner.mockImplementationOnce((runId, onEvent) => {
      ownerEvents.set(runId, onEvent);
      const unsubscribe = mock(() => undefined);
      ownerUnsubscribes.push(unsubscribe);
      reachableOwners = new Set();
      onEvent('disconnected');
      return Promise.resolve({ kind: 'attached', handle: { unsubscribe } });
    });

    expect(await wait('r1')).toEqual({
      kind: 'owner_lost',
      runId: 'r1',
      observedStatus: 'running',
      lost: { id: 'r1', status: 'running' },
    });
    expect(ownerUnsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  test('a stop handoff gives the controller bounded time to persist cancellation', async () => {
    putRun('r1', { status: 'running' });
    const pending = waitForRunAttention(store, 'r1', { pollIntervalMs: 20, deadlineMs: 3000 });
    await waitForOwner('r1');
    ownerEvents.get('r1')?.('control_handoff');
    reachableOwners = new Set();
    ownerEvents.get('r1')?.('disconnected');
    await Bun.sleep(5);
    putRun('r1', { status: 'cancelled', completed_at: new Date() });

    expect(await pending).toMatchObject({
      kind: 'attention',
      attention: { kind: 'terminal', status: 'cancelled' },
    });
  });

  test('a stop handoff outlasts the slowest stop the controller can still finish', async () => {
    // A Windows stop can list the process table several times after the owner is gone,
    // each listing bounded only by its command timeout. A waiter that gave up before the
    // controller's own bound would report owner_lost for a run that ends cancelled.
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      putRun('r1', { status: 'running' });
      let settled = false;
      const pending = waitForRunAttention(store, 'r1', { pollIntervalMs: 5 }).finally(() => {
        settled = true;
      });
      await waitForOwner('r1');
      ownerEvents.get('r1')?.('control_handoff');
      reachableOwners = new Set();
      ownerEvents.get('r1')?.('disconnected');

      now += DETACHED_RUN_TERMINATION_MAX_MS;
      await Bun.sleep(20);
      expect(settled).toBe(false);
      putRun('r1', { status: 'cancelled', completed_at: new Date() });

      expect(await pending).toMatchObject({
        kind: 'attention',
        attention: { kind: 'terminal', status: 'cancelled' },
      });
    } finally {
      Date.now = realNow;
    }
  });

  test('a stop handoff expires when the controller never persists a transition', async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      putRun('r1', { status: 'running' });
      let settled = false;
      const pending = waitForRunAttention(store, 'r1', { pollIntervalMs: 5 }).finally(() => {
        settled = true;
      });
      await waitForOwner('r1');
      ownerEvents.get('r1')?.('control_handoff');
      reachableOwners = new Set();
      ownerEvents.get('r1')?.('disconnected');

      await Bun.sleep(20);
      expect(settled).toBe(false);
      now += DETACHED_RUN_STOP_HANDOFF_GRACE_MS + 1;

      expect(await pending).toEqual({
        kind: 'owner_lost',
        runId: 'r1',
        observedStatus: 'running',
        lost: { id: 'r1', status: 'running' },
      });
    } finally {
      Date.now = realNow;
    }
  });

  test('announces the attachment once, with the status the opening read saw', async () => {
    // The one moment a caller cannot infer for itself. A transition after it reached
    // the caller as a wake; the same transition before it would have been an ordinary
    // read of a row that had already settled. Several re-reads happen inside this
    // deadline, and none of them is a second attachment.
    putRun('r1', { status: 'running' });
    const attached: string[] = [];

    const result = await waitForRunAttention(store, 'r1', {
      pollIntervalMs: 5,
      deadlineMs: 40,
      onAttached: status => {
        attached.push(status);
      },
    });

    expect(result).toMatchObject({ kind: 'deadline', observedStatus: 'running' });
    expect(attached).toEqual(['running']);
    expect(ownerUnsubscribes).toHaveLength(1);
    expect(ownerUnsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  test.each(['recheck', 'verify'] as const)(
    'announces attachment before the deadline when the %s read no longer needs an owner',
    async branch => {
      const running = putRun('r1');
      putRun('r1', {
        status: 'paused',
        metadata: timeWait,
      });
      mockGetWorkflowRun.mockResolvedValueOnce(running);
      reachableOwners = new Set(branch === 'verify' ? ['r1'] : []);
      const events: string[] = [];
      const onAttached = mock(async () => {
        await Promise.resolve();
        events.push('attached');
      });

      const result = await waitForRunAttention(store, 'r1', {
        pollIntervalMs: 60_000,
        deadlineMs: 0,
        onAttached,
      });
      events.push(result.kind);

      expect(result).toEqual({ kind: 'deadline', runId: 'r1', observedStatus: 'paused' });
      expect(onAttached).toHaveBeenCalledWith('paused');
      expect(events).toEqual(['attached', 'deadline']);
      expect(ownerUnsubscribes).toHaveLength(branch === 'verify' ? 1 : 0);
      for (const unsubscribe of ownerUnsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['completed', 'failed', 'cancelled'] as const)(
    'wakes on a %s written after the wait began',
    async status => {
      putRun('r1', { status: 'running' });
      const pending = wait('r1');
      await Bun.sleep(20);
      putRun('r1', { status, completed_at: new Date('2026-08-28T11:00:00.000Z') });

      const result = await pending;

      expect(result).toMatchObject({ kind: 'attention', attention: { kind: 'terminal', status } });
    }
  );

  test('wakes with attention when the run parks on an attention wait', async () => {
    putRun('r1', { status: 'running' });
    const pending = wait('r1');
    await Bun.sleep(20);
    putRun('r1', { status: 'paused', metadata: ask() });

    expect(await pending).toMatchObject({
      kind: 'attention',
      attention: {
        kind: 'attention',
        runId: 'r1',
        nodeId: 'review',
        occurrence: 'review-1',
        ref: 'r1:review-1',
        message: 'Approve the plan.',
        form: 'approval',
      },
    });
  });

  test('a `wait:` pause does not wake the waiter', async () => {
    // AC3. The clock owns the resumption, not a person.
    putRun('r1', {
      status: 'paused',
      metadata: timeWait,
    });

    expect(await wait('r1', { deadlineMs: 60 })).toEqual({
      kind: 'deadline',
      runId: 'r1',
      observedStatus: 'paused',
    });
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
  });

  describe.each([
    ['its worktree was removed', 'checkout_gone'],
    ['its source could not be read', undefined],
  ] as const)('a run a host gave up on because %s', (_why, reason) => {
    test.each(['time', 'event', 'quota'])(
      'ends a wait on it, and one on its parent, at a %s wait',
      async kind => {
        putRun('parent', { status: 'paused', metadata: children('sub', 'r1') });
        putRun('r1', {
          status: 'paused',
          parent_run_id: 'parent',
          metadata: givenUp(kind, reason),
        });
        const needed = {
          kind: 'attention',
          attention: { kind: 'unreadable', reason: 'continuation_given_up', runId: 'r1' },
        };

        expect(await wait('r1', { deadlineMs: 60 })).toMatchObject(needed);
        expect(await wait('parent', { deadlineMs: 60 })).toMatchObject(needed);
      }
    );
  });

  test.each(['time', 'event'])(
    'a give-up at an earlier pause leaves a %s wait open: a host still resumes it',
    async kind => {
      putRun('r1', {
        status: 'paused',
        metadata: givenUp(kind, undefined, { pauseId: 'earlier-1' }),
      });

      expect(await wait('r1', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
    }
  );

  test('a given-up run asked to stop waits for the process that records it cancelled', async () => {
    putRun('r1', {
      status: 'paused',
      metadata: { ...givenUp('time', 'checkout_gone'), stop_requested: stopRequest },
    });

    expect(await wait('r1', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
  });

  test('a root pending row is intentionally ownerless', async () => {
    putRun('r1', { status: 'pending' });

    expect(await wait('r1', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
  });

  test('an attention wait an older version recorded without a pause id wakes as needing the operator', async () => {
    putRun('r1', {
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'rerun-ci',
          kind: 'attention',
          waitingSince: '2026-08-28T10:00:00.000Z',
          message: 'Rerun the failed check.',
        },
      },
    });

    expect(await wait('r1')).toEqual({
      kind: 'attention',
      attention: {
        kind: 'unreadable',
        runId: 'r1',
        reason: 'wait_without_pause_id',
        detail: expect.stringContaining("attention wait 'rerun-ci'"),
      },
    });
  });

  test('an answered wait awaiting its continuation does not wake the waiter', async () => {
    putRun('r1', {
      status: 'paused',
      metadata: ask('review', { answer: { decision: 'approve', text: '' } }),
    });

    expect(await wait('r1', { deadlineMs: 60 })).toMatchObject({ kind: 'deadline' });
  });

  describe('the sub-run chain', () => {
    const blockedOn = (childRunId: string) => children('sub', childRunId);

    test('a parent blocked on a merely running child wakes nobody', async () => {
      // The dangerous direction the parent row alone gets wrong: this is normal
      // progress, and asserting attention here would wake a host constantly.
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'running' });

      expect(await wait('parent', { deadlineMs: 60 })).toMatchObject({ kind: 'deadline' });
    });

    test('the same parent wakes once the child pauses at its own attention wait', async () => {
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'running' });
      const pending = wait('parent');
      await Bun.sleep(20);
      putRun('child', { status: 'paused', metadata: ask('child-gate') });

      expect(await pending).toMatchObject({
        kind: 'attention',
        attention: {
          kind: 'attention',
          runId: 'child',
          nodeId: 'child-gate',
          occurrence: 'child-gate-1',
          ref: 'child:child-gate-1',
          message: 'Approve the plan.',
        },
      });
    });

    test('a chain resolves to the deepest run that needs a human', async () => {
      putRun('grandparent', { status: 'paused', metadata: blockedOn('parent') });
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'paused', metadata: ask('deep-gate') });

      expect(await wait('grandparent')).toMatchObject({
        kind: 'attention',
        attention: { kind: 'attention', runId: 'child', nodeId: 'deep-gate' },
      });
    });

    test('a terminal child keeps the waiter waiting for the parent to re-enter', async () => {
      // `maybeResumeParentRun` is opportunistic, so a waiter cannot tell "resume in
      // flight" from "resume dropped" — and must not guess.
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'completed', completed_at: new Date() });

      expect(await wait('parent', { deadlineMs: 60 })).toMatchObject({ kind: 'deadline' });
    });

    test('a blocked parent watches its process-entry ancestor and reports its own status', async () => {
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'running', parent_run_id: 'parent' });
      reachableOwners = new Set(['parent']);
      const pending = waitForRunAttention(store, 'parent', {
        pollIntervalMs: 60_000,
        deadlineMs: 3000,
      });
      await waitForOwner('parent');
      expect(mockWatchRunLiveOwner.mock.calls.map(call => call[0]).slice(0, 2)).toEqual([
        'child',
        'parent',
      ]);

      reachableOwners = new Set();
      ownerEvents.get('parent')?.('disconnected');
      expect(await pending).toEqual({
        kind: 'owner_lost',
        runId: 'parent',
        observedStatus: 'paused',
        lost: { id: 'child', status: 'running' },
      });
    });

    test.each([
      ['another host', foreignOwner, 'deadline'],
      ['this host', localOwner, 'owner_lost'],
    ] as const)(
      'an unclaimed child reads its owner from the parent on %s',
      async (_where, parentOwner, expected) => {
        putRun('parent', {
          status: 'paused',
          metadata: { ...blockedOn('child'), ...parentOwner },
        });
        putRun('child', { status: 'pending', parent_run_id: 'parent', metadata: {} });
        reachableOwners = new Set();

        expect(await wait('parent', { deadlineMs: 50 })).toMatchObject({ kind: expected });
      }
    );

    test.each([
      ['another host', foreignOwner, 'deadline'],
      ['this host', localOwner, 'owner_lost'],
    ] as const)(
      'a direct wait on an unstamped running child reads its owner from the parent on %s',
      async (_where, parentOwner, expected) => {
        // A claimed child is `running` before its own stamp lands; its process is the parent's.
        putRun('parent', {
          status: 'paused',
          metadata: { ...blockedOn('child'), ...parentOwner },
        });
        putRun('child', {
          status: 'running',
          parent_run_id: 'parent',
          metadata: {},
          last_activity_at: new Date(),
        });
        reachableOwners = new Set();

        expect(await wait('child', { deadlineMs: 50 })).toMatchObject({ kind: expected });
      }
    );

    test('a direct child wait can attach to the same ancestor owner', async () => {
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'running', parent_run_id: 'parent' });
      reachableOwners = new Set(['parent']);

      expect(await wait('child', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
      expect(mockWatchRunLiveOwner.mock.calls.map(call => call[0]).slice(0, 2)).toEqual([
        'child',
        'parent',
      ]);
    });

    test('a separately resumed child prefers its own owner endpoint', async () => {
      putRun('parent', { status: 'paused', metadata: blockedOn('child') });
      putRun('child', { status: 'running', parent_run_id: 'parent' });
      reachableOwners = new Set(['child', 'parent']);

      expect(await wait('child', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
      expect(mockWatchRunLiveOwner.mock.calls[0]?.[0]).toBe('child');
      expect(mockWatchRunLiveOwner.mock.calls.some(call => call[0] === 'parent')).toBe(false);
    });

    test('a dangling child pointer is unreadable, not an assumed state', async () => {
      putRun('parent', { status: 'paused', metadata: blockedOn('ghost') });

      expect(await wait('parent')).toMatchObject({
        kind: 'attention',
        attention: { kind: 'unreadable', runId: 'parent', reason: 'child_run_missing' },
      });
    });

    describe('a fan-out parent blocked on several children', () => {
      const blockedOnAll = (...childRunIds: string[]) => children('work', ...childRunIds);

      test('wakes with the first child that needs an answer, never the parent', async () => {
        putRun('parent', { status: 'paused', metadata: blockedOnAll('c1', 'c2') });
        putRun('c1', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        putRun('c2', {
          status: 'paused',
          parent_run_id: 'parent',
          metadata: ask('c2-gate'),
        });

        expect(await wait('parent')).toMatchObject({
          kind: 'attention',
          attention: { kind: 'attention', runId: 'c2', nodeId: 'c2-gate' },
        });
      });

      test('with no child needing an answer, watches the running child', async () => {
        putRun('parent', { status: 'paused', metadata: blockedOnAll('c1', 'c2') });
        putRun('c1', { status: 'running', parent_run_id: 'parent' });
        putRun('c2', {
          status: 'paused',
          parent_run_id: 'parent',
          metadata: timeWait,
        });
        reachableOwners = new Set(['c1']);

        expect(await wait('parent', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
        expect(mockWatchRunLiveOwner.mock.calls[0]?.[0]).toBe('c1');
      });

      // A finished child's hook stands down while the gate still waits on a sibling,
      // so nothing owns that child: it must not be the run the waiter watches.
      test('a finished child does not need an owner while a sibling is unfinished', async () => {
        putRun('parent', { status: 'paused', metadata: blockedOnAll('c1', 'c2') });
        putRun('c1', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        putRun('c2', { status: 'running', parent_run_id: 'parent' });
        reachableOwners = new Set(['c2']);

        expect(await wait('parent', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
        expect(mockWatchRunLiveOwner.mock.calls.map(call => call[0])).not.toContain('c1');
      });

      test('the finished child needs an owner once it released the gate', async () => {
        // The parent's own process could continue it too, so it must be recorded and gone.
        putRun('parent', {
          status: 'paused',
          metadata: { ...localOwner, ...blockedOnAll('c1', 'c2') },
        });
        putRun('c1', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        putRun('c2', { status: 'failed', completed_at: new Date(), parent_run_id: 'parent' });
        reachableOwners = new Set();

        expect(await wait('parent', { deadlineMs: 50 })).toMatchObject({ kind: 'owner_lost' });
      });

      // Only the child that finished last continues the parent, and the rows do not say
      // which one that was.
      test('once released, any finished child can be the live owner', async () => {
        putRun('parent', { status: 'paused', metadata: blockedOnAll('c1', 'c2') });
        putRun('c1', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        putRun('c2', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        reachableOwners = new Set(['c2']);

        expect(await wait('parent', { deadlineMs: 30 })).toMatchObject({ kind: 'deadline' });
      });

      test('once released, an unreachable child on another host keeps the parent unknown', async () => {
        putRun('parent', { status: 'paused', metadata: blockedOnAll('c1', 'c2') });
        putRun('c1', { status: 'completed', completed_at: new Date(), parent_run_id: 'parent' });
        putRun('c2', {
          status: 'completed',
          completed_at: new Date(),
          parent_run_id: 'parent',
          metadata: foreignOwner,
        });
        reachableOwners = new Set();

        expect(await wait('parent', { deadlineMs: 50 })).toMatchObject({ kind: 'deadline' });
      });
    });

    test('a chain longer than the bound is unreadable, not an assumed state', async () => {
      for (let i = 0; i < 520; i += 1) {
        putRun(`r${String(i)}`, { status: 'paused', metadata: blockedOn(`r${String(i + 1)}`) });
      }
      putRun('r520', { status: 'paused', metadata: ask('deep') });

      expect(await wait('r0')).toMatchObject({
        kind: 'attention',
        attention: { kind: 'unreadable', runId: 'r0', reason: 'child_chain_too_deep' },
      });
    });
  });

  test('an abort returns its own variant and leaves the run row untouched', async () => {
    const before = putRun('r1', { status: 'running' });
    const controller = new AbortController();
    const pending = wait('r1', { signal: controller.signal, deadlineMs: 5000 });
    await Bun.sleep(20);
    controller.abort();

    expect(await pending).toEqual({ kind: 'aborted', runId: 'r1' });
    expect(rows.get('r1')).toEqual(before);
    expect(ownerUnsubscribes).toHaveLength(1);
    expect(ownerUnsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  test('an already-aborted signal returns before any read', async () => {
    putRun('r1', { status: 'running' });

    expect(await wait('r1', { signal: AbortSignal.abort() })).toEqual({
      kind: 'aborted',
      runId: 'r1',
    });
    expect(mockGetWorkflowRun).not.toHaveBeenCalled();
  });

  test('two concurrent waiters on one run both receive the attention', async () => {
    putRun('r1', { status: 'running' });
    const first = wait('r1');
    const second = wait('r1');
    await Bun.sleep(20);
    putRun('r1', { status: 'failed', completed_at: new Date() });

    const [a, b] = await Promise.all([first, second]);

    expect(a).toEqual(b);
    expect(a).toMatchObject({ attention: { kind: 'terminal', status: 'failed' } });
  });

  describe('the attention signal', () => {
    /** A signal the test moves by hand; `unsubscribe` counts the waits that left. */
    function handSignal() {
      let move: (() => void) | undefined;
      const unsubscribe = mock(async () => undefined);
      subscribeAttention = async onMove => {
        move = onMove;
        return unsubscribe;
      };
      return { move: () => move?.(), unsubscribe };
    }

    test('a move wakes a run on a timer at once, and no poll re-reads it meanwhile', async () => {
      const hand = handSignal();
      putRun('r1', { status: 'paused', metadata: { ...localOwner, ...timeWait } });
      let attached: () => void = () => undefined;
      const ready = new Promise<void>(resolve => {
        attached = resolve;
      });
      const pending = wait('r1', { onAttached: () => attached() });
      await ready;
      await Bun.sleep(50);
      // The poll is 5 ms: only owner observation takes it, and this run needs no owner.
      expect(mockGetWorkflowRun.mock.calls.length).toBe(1);
      putRun('r1', { status: 'cancelled', completed_at: new Date() });
      const movedAt = Date.now();
      hand.move();
      expect(await pending).toMatchObject({ attention: { kind: 'terminal', status: 'cancelled' } });
      expect(Date.now() - movedAt).toBeLessThan(500);
      expect(hand.unsubscribe).toHaveBeenCalledTimes(1);
    });

    test('a move re-reads a run whose owner is attached; the row stays the answer', async () => {
      const hand = handSignal();
      putRun('r1', { status: 'running' });
      const pending = wait('r1', { pollIntervalMs: 60_000 });
      await waitForOwner('r1');
      const reads = mockGetWorkflowRun.mock.calls.length;
      hand.move();
      await Bun.sleep(20);
      expect(mockGetWorkflowRun.mock.calls.length).toBeGreaterThan(reads);
      putRun('r1', { status: 'completed', completed_at: new Date() });
      hand.move();
      expect(await pending).toMatchObject({ attention: { kind: 'terminal' } });
      expect(hand.unsubscribe).toHaveBeenCalledTimes(1);
    });

    test('a run whose owner no watch observes is re-read when the signal moves, not on the poll', async () => {
      const hand = handSignal();
      reachableOwners = new Set();
      putRun('r1', { status: 'running', metadata: foreignOwner });
      let attached: () => void = () => undefined;
      const ready = new Promise<void>(resolve => {
        attached = resolve;
      });
      const pending = wait('r1', { onAttached: () => attached() });
      await ready;
      const reads = mockGetWorkflowRun.mock.calls.length;
      putRun('r1', { status: 'completed', completed_at: new Date() });
      // The poll is 5 ms: the host's observer, through the signal, finds this owner instead.
      await Bun.sleep(50);
      expect(mockGetWorkflowRun.mock.calls.length).toBe(reads);
      hand.move();
      expect(await pending).toMatchObject({ attention: { kind: 'terminal' } });
    });

    test('a stop handoff ends its grace with no move, and reports the owner lost', async () => {
      handSignal();
      putRun('r1', { status: 'running' });
      const pending = wait('r1', { deadlineMs: undefined });
      await waitForOwner('r1');
      ownerEvents.get('r1')?.('control_handoff');
      reachableOwners = new Set();
      await Bun.sleep(20);
      jest.useFakeTimers();
      ownerEvents.get('r1')?.('disconnected');
      // The disconnect's re-read arms the grace timer, on the fake clock.
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      jest.advanceTimersByTime(DETACHED_RUN_STOP_HANDOFF_GRACE_MS + 1);
      // The woken wait reads the clock again, so it has to end before the real one is back.
      expect(await pending).toEqual({
        kind: 'owner_lost',
        runId: 'r1',
        observedStatus: 'running',
        lost: { id: 'r1', status: 'running' },
      });
    });

    test('unsubscribes on abort', async () => {
      const hand = handSignal();
      const controller = new AbortController();
      putRun('r1', { status: 'pending' });
      const pending = wait('r1', {
        signal: controller.signal,
        onAttached: () => controller.abort(),
      });
      expect(await pending).toEqual({ kind: 'aborted', runId: 'r1' });
      expect(hand.unsubscribe).toHaveBeenCalledTimes(1);
    });
  });
});

describe('runOwnerLossWatch', () => {
  test.each([null, 'old-claim'])('checks only the requested execution claim %s', async claim => {
    putRun('orphan', {
      metadata: { ...localOwner, execution_claim: 'new-claim' },
    });
    reachableOwners = new Set();
    const watchOwner = runOwnerLossWatch(store);
    const signal = new AbortController().signal;

    expect(await watchOwner('orphan', signal, claim)).toBeNull();
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
    expect(await watchOwner('orphan', signal, 'new-claim')).toEqual({
      observedStatus: 'running',
    });
  });

  test('related runs retain their own claims during an owner check', async () => {
    putRun('parent', { metadata: { ...localOwner, execution_claim: 'parent-claim' } });
    putRun('child', {
      parent_run_id: 'parent',
      metadata: { ...localOwner, execution_claim: 'child-claim' },
    });
    reachableOwners = new Set(['parent']);
    const controller = new AbortController();
    const pending = runOwnerLossWatch(store)('child', controller.signal, 'child-claim');
    try {
      await waitForOwner('parent');
    } finally {
      controller.abort();
      await pending;
    }
    expect(mockWatchRunLiveOwner.mock.calls.map(([id]) => id)).toEqual(['child', 'parent']);
  });

  test('reports a lost owner with its observed status, and any other end as null', async () => {
    putRun('orphan', { status: 'running' });
    putRun('asking', { status: 'paused', metadata: { ...localOwner, ...ask() } });
    reachableOwners = new Set();
    const watchOwner = runOwnerLossWatch(store);
    const signal = new AbortController().signal;

    expect(await watchOwner('orphan', signal, null)).toEqual({ observedStatus: 'running' });
    expect(await watchOwner('asking', signal, null)).toBeNull();
    expect(rows.get('orphan')?.status).toBe('running');
  });

  test('a loss carries a stop that was requested after the watch began', async () => {
    putRun('r1', { metadata: localOwner });
    reachableOwners = new Set(['r1']);
    const loss = runOwnerLossWatch(store)('r1', new AbortController().signal, null);
    await waitForOwner('r1');
    putRun('r1', { metadata: { ...localOwner, stop_requested: stopRequest } });
    reachableOwners = new Set();
    ownerEvents.get('r1')?.('disconnected');

    expect(await loss).toEqual({ observedStatus: 'running', stopRequested: stopRequest });
  });

  test('keeps watching a running run through its tool-call attention, and reports its lost owner', async () => {
    putRun('stalled', { metadata: { ...localOwner, tool_call_attention: [stalledCall] } });
    putRun('malformed', { metadata: { ...localOwner, tool_call_attention: 'garbage' } });
    reachableOwners = new Set();
    const watchOwner = runOwnerLossWatch(store);
    const signal = new AbortController().signal;

    expect(await watchOwner('stalled', signal, null)).toEqual({ observedStatus: 'running' });
    expect(await watchOwner('malformed', signal, null)).toEqual({ observedStatus: 'running' });
    expect(rows.get('stalled')?.metadata).toMatchObject({ tool_call_attention: [stalledCall] });
  });
});

/** A local owner record for process `pid`. */
const localAt = (pid: number) => ({
  execution_owner: { ...localOwner.execution_owner, pid },
});

/** Whether `promise` is still pending after the event loop has had a moment to settle it. */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await Bun.sleep(30);
  return !settled;
}

// The list and the single read observe a paused parent's owner with `observeRunOwner`, `workflow
// wait` with `waitForRunAttention`, and the attention watch with `runOwnerLossWatch`. Each case
// asserts all three on the same rows.
describe('a paused parent whose sub-runs finished', () => {
  const lossWatch = (runId: string, claim: string | null = null) => {
    const controller = new AbortController();
    const result = runOwnerLossWatch(store)(runId, controller.signal, claim);
    return { result, abort: () => controller.abort() };
  };

  test('recorded on another host, with its finished sub-run local and gone, is unknown, not lost', async () => {
    const parent = putRun('P', {
      status: 'paused',
      metadata: { ...foreignOwner, ...children('work', 'C') },
    });
    putRun('C', { status: 'completed', completed_at: new Date(), parent_run_id: 'P' });
    reachableOwners = new Set();

    expect(await observeRunOwner(store, parent)).toBe('unknown');
    expect(await wait('P', { deadlineMs: 50 })).toMatchObject({ kind: 'deadline' });
    const watch = lossWatch('P');
    expect(await isPending(watch.result)).toBe(true);
    watch.abort();
    expect(await watch.result).toBeNull();
  });

  test("nested and unrecorded, is not lost while its grandparent's process answers", async () => {
    putRun('G', { status: 'paused', metadata: { ...localAt(1111), ...children('fan', 'P') } });
    const parent = putRun('P', {
      status: 'paused',
      parent_run_id: 'G',
      metadata: children('work', 'C'),
    });
    putRun('C', {
      status: 'completed',
      completed_at: new Date(),
      parent_run_id: 'P',
      metadata: localAt(4242),
    });
    reachableOwners = new Set(['G']);

    expect(await observeRunOwner(store, parent)).toBe('reachable');
    expect(await wait('P', { deadlineMs: 50 })).toMatchObject({ kind: 'deadline' });
    const watch = lossWatch('P');
    expect(await isPending(watch.result)).toBe(true);
    watch.abort();
    expect(await watch.result).toBeNull();

    // With the grandparent's process gone too, all three report the loss.
    reachableOwners = new Set();
    expect(await observeRunOwner(store, parent)).toBe('unreachable');
    expect(await wait('P', { deadlineMs: 50 })).toMatchObject({ kind: 'owner_lost' });
    expect(await lossWatch('P').result).toEqual({ observedStatus: 'paused' });
  });

  test('is not reported while a process that resumed its sub-run continues it, and is once that process is gone', async () => {
    const parent = putRun('P', {
      status: 'paused',
      metadata: { ...localAt(1111), ...children('work', 'C'), execution_claim: 'p-1' },
    });
    putRun('C', { status: 'failed', completed_at: new Date(), parent_run_id: 'P' });
    reachableOwners = new Set();
    const probe = mockWatchRunLiveOwner.getMockImplementation();
    if (probe === undefined) throw new Error('the owner probe mock has no implementation');
    let probesOfC = 0;
    // The wait's last probe of the failed sub-run's process ends it with owner_lost. Right then
    // another process resumes the sub-run and finishes it, so that process continues the parent.
    mockWatchRunLiveOwner.mockImplementation(async (runId, onEvent) => {
      const result = await probe(runId, onEvent);
      if (runId === 'C' && ++probesOfC === 2) {
        putRun('C', {
          status: 'completed',
          completed_at: new Date(),
          parent_run_id: 'P',
          metadata: { ...localAt(5555), execution_claim: 'c-2' },
        });
        reachableOwners = new Set(['C']);
      }
      return result;
    });
    try {
      const watch = lossWatch('P', 'p-1');
      // Two probes in the wait that found the loss, one in its confirmation, one by the next wait.
      while (probesOfC < 4) expect(await isPending(watch.result)).toBe(true);
      const continuing = ownerEvents.get('C');
      expect(await observeRunOwner(store, parent)).toBe('reachable');

      reachableOwners = new Set();
      continuing?.('disconnected');
      expect(await watch.result).toEqual({ observedStatus: 'paused' });
      expect(await observeRunOwner(store, parent)).toBe('unreachable');
    } finally {
      mockWatchRunLiveOwner.mockImplementation(probe);
    }
  });

  test('is not reported while its sub-run is resumed, since the sub-run is the run to name', async () => {
    putRun('P', { status: 'paused', metadata: { ...localAt(1111), ...children('work', 'C') } });
    putRun('C', { status: 'running', parent_run_id: 'P' });
    reachableOwners = new Set();

    expect(await wait('P', { deadlineMs: 50 })).toMatchObject({ kind: 'owner_lost' });
    expect(await lossWatch('P').result).toBeNull();
  });
});

describe('a sub-run whose process on another host went quiet', () => {
  const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
  const quietChild = (over: Partial<WorkflowRun> = {}): void => {
    putRun('parent', { status: 'paused', metadata: children('each', 'healthy', 'far') });
    putRun('healthy', { parent_run_id: 'parent' });
    putRun('far', {
      parent_run_id: 'parent',
      metadata: foreignOwner,
      owner_seen_at: minutesAgo(6),
      ...over,
    });
    reachableOwners = new Set(['healthy']);
  };
  const answer = (runId: string, observedStatus: string) => ({
    kind: 'owner_elsewhere',
    runId,
    observedStatus,
    elsewhere: {
      run: { id: 'far', parentRunId: 'parent' },
      owner: foreignOwner.execution_owner,
      lastSeenAt: expect.any(String),
      lastActivityAt: null,
    },
  });

  test('ends a wait on the parent, also behind a healthy sibling, and one on itself', async () => {
    quietChild();
    expect<unknown>(await wait('parent')).toEqual(answer('parent', 'paused'));
    expect<unknown>(await wait('far')).toEqual(answer('far', 'running'));
  });

  test('ends it in place of the stall its process left', async () => {
    quietChild({
      metadata: { ...foreignOwner, tool_call_attention: [stalledCall] },
    });
    expect<unknown>(await wait('parent')).toEqual(answer('parent', 'paused'));
  });

  test('keeps waiting while the process is seen, and ends once only time has passed', async () => {
    quietChild({ owner_seen_at: minutesAgo(1) });
    expect(await wait('parent', { deadlineMs: 40 })).toMatchObject({ kind: 'deadline' });
    // Quiet a moment from now, with no write to say so.
    quietChild({ owner_seen_at: new Date(Date.now() - 5 * 60_000 + 60) });
    expect<unknown>(await wait('parent')).toEqual(answer('parent', 'paused'));
  });

  test('is no lost owner to the stream', async () => {
    quietChild();
    const stop = new AbortController();
    const claim = executionClaim(rows.get('far')?.metadata ?? {});
    const watching = runOwnerLossWatch(store)('far', stop.signal, claim);
    expect(await Promise.race([watching, Bun.sleep(40).then(() => 'watching')])).toBe('watching');
    stop.abort();
    expect(await watching).toBeNull();
  });
});

describe('observeRunOwner', () => {
  test('an answering owner is reachable, and the probe lets go of it', async () => {
    const run = putRun('live');

    expect(await observeRunOwner(store, run)).toBe('reachable');
    expect(mockWatchRunLiveOwner).toHaveBeenCalledTimes(1);
    expect(ownerUnsubscribes).toHaveLength(1);
    expect(ownerUnsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  test('a run this process owns is reachable without a probe', async () => {
    ownedInProcess = new Set(['hosted']);
    reachableOwners = new Set();

    expect(await observeRunOwner(store, putRun('hosted'))).toBe('reachable');
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
  });

  test('a paused parent whose sub-run this process owns is reachable without a probe', async () => {
    const parent = putRun('parent', {
      status: 'paused',
      metadata: children('sub', 'child'),
    });
    putRun('child', { status: 'running', parent_run_id: 'parent' });
    ownedInProcess = new Set(['child']);
    reachableOwners = new Set();

    expect(await observeRunOwner(store, parent)).toBe('reachable');
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
  });

  test('a local owner absent on two reads is unreachable, and the row is untouched', async () => {
    const run = putRun('orphan', { last_activity_at: new Date() });
    reachableOwners = new Set();

    expect(await observeRunOwner(store, run)).toBe('unreachable');
    expect(mockGetWorkflowRun).toHaveBeenCalledWith('orphan');
    expect(rows.get('orphan')?.status).toBe('running');
  });

  test('a run that died mid tool call is still asked for its owner', async () => {
    const run = putRun('stalled', {
      metadata: { ...localOwner, tool_call_attention: [stalledCall] },
    });
    reachableOwners = new Set();

    expect(await observeRunOwner(store, run)).toBe('unreachable');
  });

  test('an owner this host cannot observe is unknown, never unreachable', async () => {
    reachableOwners = new Set();

    expect(await observeRunOwner(store, putRun('foreign', { metadata: foreignOwner }))).toBe(
      'unknown'
    );
    expect(await observeRunOwner(store, putRun('unrecorded', { metadata: {} }))).toBe('unknown');
  });

  test('an endpoint that does not answer in time is unknown', async () => {
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unproven' }));

    expect(await observeRunOwner(store, putRun('slow'))).toBe('unknown');
  });

  test('a run that finished between reads makes no ownership claim', async () => {
    const running = putRun('racing');
    rows.set('racing', { ...running, status: 'completed', completed_at: new Date() });
    reachableOwners = new Set();

    expect(await observeRunOwner(store, running)).toBeNull();
  });

  test.each(['paused', 'completed'] as const)('a %s row is not probed', async status => {
    expect(await observeRunOwner(store, putRun('settled', { status }))).toBeNull();
    expect(mockWatchRunLiveOwner).not.toHaveBeenCalled();
  });
});

describe('observeStartExecutor', () => {
  const handedOff = (over: Record<string, unknown> = {}) => ({
    start_executor: {
      kind: 'handed_off',
      host: hostname(),
      pid: process.pid,
      ...(localUid === undefined ? {} : { uid: localUid }),
      ...over,
    },
  });
  // No process has this id, so signal 0 reports ESRCH.
  const gonePid = 2147483646;
  const pending = (id: string, metadata: Record<string, unknown>): WorkflowRun =>
    putRun(id, { status: 'pending', metadata });

  test('only an answering endpoint is starting, and the probe lets go of it', async () => {
    const observed = await observeStartExecutor(store, pending('booted', {}));

    expect(observed?.state).toBe('starting');
    expect(ownerUnsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  test('a live recorded pid without an answering endpoint is unknown, never starting', async () => {
    // It may be an executor still booting, or another process that took the pid.
    reachableOwners = new Set();

    expect(await observeStartExecutor(store, pending('booting', handedOff()))).toEqual({
      state: 'unknown',
      executor: {
        host: hostname(),
        pid: process.pid,
        ...(localUid === undefined ? {} : { uid: localUid }),
      },
    });
  });

  test('a start with no record yet is unknown: a missing record proves nothing', async () => {
    reachableOwners = new Set();

    expect(await observeStartExecutor(store, pending('unrecorded', {}))).toEqual({
      state: 'unknown',
      executor: null,
    });
  });

  test('a start is unowned when its hand-off started nothing or its process is gone', async () => {
    reachableOwners = new Set();
    const failed = { start_executor: { kind: 'hand_off_failed' } };

    expect((await observeStartExecutor(store, pending('failed', failed)))?.state).toBe('unowned');
    expect(
      (await observeStartExecutor(store, pending('died', handedOff({ pid: gonePid }))))?.state
    ).toBe('unowned');
  });

  test('ownership is judged from the run as it is now, not the caller copy', async () => {
    reachableOwners = new Set();
    const stale = pending('recorded-later', {});
    rows.set('recorded-later', { ...stale, metadata: handedOff({ pid: gonePid }) });

    expect((await observeStartExecutor(store, stale))?.state).toBe('unowned');
  });

  test('an executor this process cannot see is unknown, even when its pid is free here', async () => {
    reachableOwners = new Set();
    const remote = handedOff({ host: 'other-host.invalid', pid: gonePid });

    expect((await observeStartExecutor(store, pending('remote', remote)))?.state).toBe('unknown');
    mockWatchRunLiveOwner.mockImplementationOnce(async () => ({ kind: 'unproven' }));
    const failed = { start_executor: { kind: 'hand_off_failed' } };
    expect((await observeStartExecutor(store, pending('slow', failed)))?.state).toBe('unknown');
  });

  test('a start its executor claimed between reads is no longer awaiting execution', async () => {
    reachableOwners = new Set();
    const run = pending('claimed', handedOff({ pid: gonePid }));
    let reads = 0;
    mockGetWorkflowRun.mockImplementation(async (id: string) => {
      const row = rows.get(id) ?? null;
      // The first read still finds it pending; the executor claims it before the second.
      return row && ++reads > 1 ? { ...row, status: 'running' } : row;
    });

    expect(await observeStartExecutor(store, run)).toBeNull();
    expect(await observeStartExecutor(store, putRun('running'))).toBeNull();
  });
});
