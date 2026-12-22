// @archon-test-isolated
import { describe, test, expect, mock, beforeEach, jest } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunLiveOwnerWatchResult } from './run-live-owner';

/** The rows the waiters read; mutating one simulates another process committing a change. */
const rows = new Map<string, WorkflowRun>();
const store = {
  getWorkflowRun: (id: string) => Promise.resolve(rows.get(id) ?? null),
  findChildRuns: (id: string) =>
    Promise.resolve([...rows.values()].filter(run => run.parent_run_id === id)),
};
/** The item's runs as a re-read returns them, in start order. */
let itemRunIds: string[] = [];
const reread = (): Promise<WorkflowRun[]> =>
  Promise.resolve(itemRunIds.flatMap(id => rows.get(id) ?? []));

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

const waitOnItem = (deadlineMs = 3000) =>
  waitForItemAttention(store, [...(itemRunIds.map(id => rows.get(id)) as WorkflowRun[])], reread, {
    pollIntervalMs: 5,
    deadlineMs,
  });

beforeEach(() => {
  rows.clear();
  itemRunIds = [];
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
      [rows.get('first') as WorkflowRun],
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
    expect(results.map(result => result.runId)).toContain('second');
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
        [rows.get('first') as WorkflowRun],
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
      expect((await waiting).map(wait => wait.result.kind)).toEqual(['deadline']);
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
    expect(results[0]?.runId).toBe('gated');
    expect(results[0]?.result).toMatchObject({
      kind: 'attention',
      attention: { kind: 'attention', runId: 'gated', nodeId: 'review' },
    });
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
    expect(results.map(r => r.runId)).toEqual(['late']);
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
    expect(results.map(r => [r.runId, r.result.kind])).toEqual([['old', 'attention']]);
  });

  test('a failed run resumed and failed again between two re-reads is reported', async () => {
    putRun('old', { status: 'failed', completed_at: new Date('2026-11-16T09:00:00.000Z') });
    putRun('busy');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    putRun('old', { status: 'failed', completed_at: new Date('2026-11-16T10:05:00.000Z') });

    const results = await waiting;
    expect(results.map(r => [r.runId, r.result.kind])).toEqual([['old', 'attention']]);
  });

  test('runs that end together are all reported, in start order', async () => {
    const a = putRun('a');
    const b = putRun('b');
    const waiting = waitOnItem();
    await Bun.sleep(20);
    b.status = 'completed';
    a.status = 'cancelled';

    const results = await waiting;
    expect(results.map(r => [r.runId, r.result.kind])).toEqual([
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
        [rows.get('a') as WorkflowRun],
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
      [live],
      () => (++reads === 1 ? new Promise<never>(() => {}) : reread()),
      { pollIntervalMs: 5, deadlineMs: 3000 }
    );
    await Bun.sleep(20);
    live.status = 'failed';

    const results = await waiting;
    expect(results.map(r => [r.runId, r.result.kind])).toEqual([['live', 'attention']]);
  });

  test('a re-read pending at the deadline gives way, and its late failure is dropped', async () => {
    const live = putRun('live');
    const startedAt = Date.now();
    const results = await waitForItemAttention(
      store,
      [live],
      () => Bun.sleep(150).then(() => Promise.reject(new Error('late failure'))),
      { pollIntervalMs: 5, deadlineMs: 40 }
    );

    expect(Date.now() - startedAt).toBeLessThan(120);
    expect(results.map(r => [r.runId, r.result.kind])).toEqual([['live', 'deadline']]);
    // Outlive the read, so an unhandled late rejection would fail this test.
    await Bun.sleep(150);
  });
});
