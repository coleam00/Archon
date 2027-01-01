// @archon-test-isolated
import { describe, test, expect, mock, beforeEach, jest } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { RunLiveOwnerWatchResult } from './run-live-owner';
import type { ItemStartWait, ItemWait, ItemWork } from './item-attention-watch';

/** The rows the waiters read; mutating one simulates another process committing a change. */
const rows = new Map<string, WorkflowRun>();
const store = {
  getWorkflowRun: (id: string) => Promise.resolve(rows.get(id) ?? null),
  findChildRuns: (id: string) =>
    Promise.resolve([...rows.values()].filter(run => run.parent_run_id === id)),
  getResourceStartRequest: (async id =>
    requests.get(id) ?? null) as IWorkflowStore['getResourceStartRequest'],
  findStart: async (id: string) => (requests.has(id) ? ORIGIN : null),
  getStartReceipt: (async (id: string) => ({
    id,
    reason: null,
    damagedBindings: [],
    bindings: [{ startId: NEXT, bindingId: ORIGIN.bindingId, ...binding }],
  })) as unknown as IWorkflowStore['getStartReceipt'],
};
/** The item's work as a re-read returns it: runs in start order, and starts with no run yet. */
let itemRunIds: string[] = [];
let itemStarts: ItemStart[] = [];
const reread = async (): Promise<ItemWork> => ({
  starts: itemStarts,
  runs: itemRunIds.flatMap(id => rows.get(id) ?? []),
});

/** The id of the start under test, which its run gets. */
const NEXT = '11111111-1111-4111-8111-111111111111';
const ORIGIN = { receiptId: '22222222-2222-4222-8222-222222222222', bindingId: 'build' };
/** The start requests by id, and the receipt binding (`ORIGIN`) that made them. */
const requests = new Map<string, unknown>();
let binding: Record<string, unknown> = {};

/** List a queued start on the item, or change where its request stands. */
function putRequest(id: string, status = 'queued'): void {
  binding = {
    status: 'complete',
    withdrawn: status === 'withdrawn',
    requestId: id,
    disposition: { status, requestId: id, runId: id },
  };
  requests.set(id, { id, status, launch: { run: { metadata: { resource_start: ORIGIN } } } });
  itemStarts =
    status === 'queued'
      ? [
          {
            phase: 'queued',
            requestId: id,
            workflow: 'demo',
            receivedAt: null,
            cause: null,
            role: 'step',
          },
        ]
      : [];
}
/** A drain admits the start: its run has the request's id. */
function admit(id: string, over: Partial<WorkflowRun> = {}): WorkflowRun {
  putRequest(id, 'admitted');
  return putRun(id, over);
}

/** What each result is about, and how it ended or where it stood. */
const summary = (waits: ItemWait[]): [string | null, string][] =>
  waits.map(wait =>
    'result' in wait ? [wait.runId, wait.result.kind] : [wait.start.runId, wait.start.state.status]
  );

const realRunLiveOwner = { ...(await import('./run-live-owner')) };
mock.module('./run-live-owner', () => ({
  ...realRunLiveOwner,
  watchRunLiveOwner: (): Promise<RunLiveOwnerWatchResult> =>
    Promise.resolve({ kind: 'unreachable' }),
}));

const { waitForItemAttention } = await import('./item-attention-watch');

function putRun(id: string, over: Partial<WorkflowRun> = {}): WorkflowRun {
  const run = {
    id,
    workflow_name: 'demo',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    user_message: 'go',
    metadata: {},
    started_at: new Date('2026-11-16T10:00:00.000Z'),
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
  if (!itemRunIds.includes(id)) itemRunIds.push(id);
  return run;
}

const waitOnItem = async (deadlineMs = 3000, onStartWaiting?: (start: ItemStartWait) => void) =>
  waitForItemAttention(store, await reread(), reread, {
    pollIntervalMs: 5,
    deadlineMs,
    onStartWaiting,
  });
const onlyRuns = (...runs: (WorkflowRun | undefined)[]): ItemWork => ({
  runs: runs.flatMap(run => run ?? []),
  starts: [],
});

beforeEach(() => {
  rows.clear();
  itemRunIds = [];
  itemStarts = [];
  requests.clear();
  binding = {};
});

describe('waitForItemAttention', () => {
  test('a move of the attention signal rereads the item at once; no poll rereads it meanwhile', async () => {
    const paused = {
      status: 'paused' as const,
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'hold',
          kind: 'time',
          waitingSince: '2026-11-16T10:00:00.000Z',
          resumeAt: '2026-11-16T11:00:00.000Z',
        },
      },
    };
    putRun('first', paused);
    let move: () => void = () => undefined;
    let rereads = 0;
    const waiting = waitForItemAttention(
      {
        ...store,
        subscribeAttention: async onMove => {
          move = onMove;
          return async () => undefined;
        },
      },
      onlyRuns(rows.get('first')),
      () => {
        rereads += 1;
        return reread();
      },
      { pollIntervalMs: 5, deadlineMs: 3000 }
    );
    await Bun.sleep(50);
    expect(rereads).toBe(0);
    putRun('second', { status: 'failed', completed_at: new Date() });
    const movedAt = Date.now();
    move();
    const results = await waiting;
    expect(Date.now() - movedAt).toBeLessThan(500);
    expect(rereads).toBe(1);
    expect(summary(results).map(([id]) => id)).toContain('second');
  });

  test('with a signal that never moves, an idle wait never rereads the item, only its deadline ends it', async () => {
    putRun('first', {
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'hold',
          kind: 'time',
          waitingSince: '2026-11-16T10:00:00.000Z',
          resumeAt: '2026-11-16T11:00:00.000Z',
        },
      },
    });
    let rereads = 0;
    jest.useFakeTimers();
    try {
      const waiting = waitForItemAttention(
        { ...store, subscribeAttention: async () => async () => undefined },
        onlyRuns(rows.get('first')),
        () => {
          rereads += 1;
          return reread();
        },
        { deadlineMs: 60_000 }
      );
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      // Far past any interval a waiter used to reread on.
      jest.advanceTimersByTime(30_000);
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      expect(rereads).toBe(0);
      jest.advanceTimersByTime(30_001);
      expect(summary(await waiting)).toEqual([['first', 'deadline']]);
      expect(rereads).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a run that ended before the call is history; the wait returns when a live run ends', async () => {
    putRun('old', { status: 'completed', completed_at: new Date() });
    const live = putRun('live');

    const waiting = waitOnItem();
    await Bun.sleep(30);
    live.status = 'failed';

    const results = await waiting;
    expect(results).toEqual([
      {
        runId: 'live',
        result: {
          kind: 'attention',
          attention: expect.objectContaining({ kind: 'terminal', runId: 'live', status: 'failed' }),
        },
      },
    ]);
  });

  test('a run already paused at an attention wait at call time is reported at once', async () => {
    putRun('gated', {
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          pauseId: 'review-1',
          waitingSince: '2026-11-16T10:00:00.000Z',
          message: 'Approve the plan.',
        },
      },
    });
    putRun('busy');

    const results = await waitOnItem();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      runId: 'gated',
      result: {
        kind: 'attention',
        attention: { kind: 'attention', runId: 'gated', nodeId: 'review' },
      },
    });
  });

  test('a run a host gave up on while the item is waited for is reported', async () => {
    const hold = {
      owner: 'node',
      nodeId: 'hold',
      kind: 'time',
      waitingSince: '2026-11-16T10:00:00.000Z',
      resumeAt: '2026-11-16T11:00:00.000Z',
    };
    const run = putRun('held', { status: 'paused', metadata: { wait: hold } });
    const waiting = waitOnItem();
    await Bun.sleep(20);
    run.metadata = {
      wait: hold,
      continuation_given_up: {
        reason: 'checkout_gone',
        at: '2026-11-16T11:05:00.000Z',
        attempts: 1,
        path: '/tmp/gone',
        cursor: { kind: 'wait', nodeId: hold.nodeId, resumeAt: hold.resumeAt },
      },
    };

    expect(await waiting).toMatchObject([
      {
        runId: 'held',
        result: {
          kind: 'attention',
          attention: { kind: 'unreadable', reason: 'continuation_given_up', runId: 'held' },
        },
      },
    ]);
  });

  test('a run that starts on the item during the wait is watched and reported', async () => {
    putRun('first');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    const late = putRun('late');
    await Bun.sleep(20);
    late.status = 'paused';
    late.metadata = {
      wait: {
        owner: 'node',
        nodeId: 'gate',
        kind: 'attention',
        pauseId: 'gate-1',
        waitingSince: '2026-11-16T10:00:00.000Z',
        message: 'Go?',
      },
    };

    const results = await waiting;
    expect(summary(results)).toEqual([['late', 'attention']]);
  });

  test('a run that had failed and is resumed in place is watched again', async () => {
    const old = putRun('old', { status: 'failed', completed_at: new Date() });
    putRun('busy');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    old.status = 'running';
    await Bun.sleep(20);
    old.status = 'paused';
    old.metadata = {
      wait: {
        owner: 'node',
        nodeId: 'gate',
        kind: 'attention',
        pauseId: 'gate-1',
        waitingSince: '2026-11-16T10:00:00.000Z',
        message: 'Go?',
      },
    };

    const results = await waiting;
    expect(summary(results)).toEqual([['old', 'attention']]);
  });

  test('a failed run resumed and failed again between two re-reads is reported', async () => {
    putRun('old', { status: 'failed', completed_at: new Date('2026-11-16T09:00:00.000Z') });
    putRun('busy');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    putRun('old', { status: 'failed', completed_at: new Date('2026-11-16T10:05:00.000Z') });

    const results = await waiting;
    expect(summary(results)).toEqual([['old', 'attention']]);
  });

  test('runs that end together are all reported, in start order', async () => {
    const a = putRun('a');
    const b = putRun('b');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    b.status = 'completed';
    a.status = 'cancelled';

    const results = await waiting;
    expect(summary(results)).toEqual([
      ['a', 'attention'],
      ['b', 'attention'],
    ]);
  });

  test('at the deadline every watched run reports deadline with its status', async () => {
    putRun('a');
    putRun('b', { status: 'pending' });

    const results = await waitOnItem(40);
    expect(results).toEqual([
      { runId: 'a', result: { kind: 'deadline', runId: 'a', observedStatus: 'running' } },
      { runId: 'b', result: { kind: 'deadline', runId: 'b', observedStatus: 'pending' } },
    ]);
  });

  test('a failed re-read stops every watch and is thrown', async () => {
    putRun('a');
    await expect(
      waitForItemAttention(
        store,
        onlyRuns(rows.get('a')),
        () => Promise.reject(new Error('item unreadable')),
        { pollIntervalMs: 5 }
      )
    ).rejects.toThrow('item unreadable');
  });

  test('a run that reports during a slow re-read returns without waiting for the read', async () => {
    const live = putRun('live');
    let reads = 0;
    const waiting = waitForItemAttention(
      store,
      onlyRuns(live),
      () => (++reads === 1 ? new Promise<never>(() => {}) : reread()),
      { pollIntervalMs: 5, deadlineMs: 3000 }
    );
    await Bun.sleep(20);
    live.status = 'failed';

    const results = await waiting;
    expect(summary(results)).toEqual([['live', 'attention']]);
  });

  test('a re-read pending at the deadline gives way, and its late failure is dropped', async () => {
    const live = putRun('live');
    const startedAt = Date.now();
    const results = await waitForItemAttention(
      store,
      onlyRuns(live),
      () => Bun.sleep(150).then(() => Promise.reject(new Error('late failure'))),
      { pollIntervalMs: 5, deadlineMs: 40 }
    );

    expect(Date.now() - startedAt).toBeLessThan(120);
    expect(summary(results)).toEqual([['live', 'deadline']]);
    // Outlive the read, so an unhandled late rejection would fail this test.
    await Bun.sleep(150);
  });

  test('a queued start is waited for until it is admitted, then its run is reported', async () => {
    putRun('old', { status: 'completed', completed_at: new Date() });
    putRequest(NEXT);
    const announced: ItemStartWait[] = [];
    const waiting = waitOnItem(3000, start => announced.push(start));
    await Bun.sleep(20);
    const run = admit(NEXT);
    await Bun.sleep(20);
    run.status = 'completed';

    expect(summary(await waiting)).toEqual([[NEXT, 'attention']]);
    expect(announced.map(({ runId, state }) => [runId, state.status])).toEqual([[NEXT, 'queued']]);
  });

  test('a run that was admitted and ended between the call-time reads is reported, not history', async () => {
    putRequest(NEXT);
    const { starts } = await reread();
    admit(NEXT, { status: 'completed', completed_at: new Date() });
    putRun('old', { status: 'completed', completed_at: new Date() });
    const { runs } = await reread();

    const waits = await waitForItemAttention(store, { starts, runs }, reread, { deadlineMs: 3000 });
    expect(summary(waits)).toEqual([[NEXT, 'attention']]);
  });

  test('at the deadline a start still queued is reported, however short the deadline', async () => {
    putRequest(NEXT);
    for (const deadlineMs of [0, 40])
      expect(await waitOnItem(deadlineMs)).toEqual([
        {
          start: {
            ...ORIGIN,
            runId: NEXT,
            workflow: 'demo',
            state: { status: 'queued', requestId: NEXT },
          },
        },
      ]);
  });

  test('a withdrawn start ends the wait when nothing else is left, and only then', async () => {
    const live = putRun('live');
    putRequest(NEXT);
    const beside = waitOnItem();
    await Bun.sleep(20);
    putRequest(NEXT, 'withdrawn');
    await Bun.sleep(20);
    live.status = 'completed';
    live.completed_at = new Date();
    expect(summary(await beside)).toEqual([
      ['live', 'attention'],
      [NEXT, 'withdrawn'],
    ]);

    putRequest(NEXT);
    const alone = waitOnItem();
    await Bun.sleep(20);
    putRequest(NEXT, 'withdrawn');
    expect(summary(await alone)).toEqual([[NEXT, 'withdrawn']]);
  });

  test('a start sent back and queued again is one start, announced once', async () => {
    putRequest(NEXT);
    const announced: ItemStartWait[] = [];
    const waiting = waitOnItem(150, start => announced.push(start));
    await Bun.sleep(20);
    binding = { status: 'pending' };
    await Bun.sleep(20);
    putRequest(NEXT);

    expect(summary(await waiting)).toEqual([[NEXT, 'queued']]);
    expect(announced).toHaveLength(1);
  });

  test('an item with nothing live and nothing waiting has nothing to wait for', async () => {
    putRun('old', { status: 'completed', completed_at: new Date() });
    expect(await waitOnItem()).toEqual([]);
  });
});
