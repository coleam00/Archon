import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { AttentionList, AttentionQueueItem } from '@archon/workflows/attention-queue';
import {
  decodeFeedCursor,
  encodeFeedCursor,
  feedBatch,
  feedEntry,
  waitForAttentionChange,
  type FeedEntry,
} from './attention-feed-cursor';

/** An ask a completed run left, as the queue lists it. */
function ask(ref: string, runId: string, labels: Record<string, string> = {}): AttentionQueueItem {
  return {
    kind: 'attention',
    ref,
    project: null,
    priority: false,
    revision: 1,
    labels,
    pausedAt: '2026-12-01T00:00:00.000Z',
    message: 'Ship it?',
    form: 'approval',
    options: [],
    askedIn: { runId, workflow: 'plan' },
  };
}

function list(items: AttentionQueueItem[], unreadable: string[] = []): AttentionList {
  return { items, degraded: [], unreadableRunIds: new Set(unreadable) };
}

const key = randomBytes(32);

describe('feed cursor', () => {
  const entries: FeedEntry[] = [feedEntry(ask('ask:a', 'run-a')), { ref: 'x', digest: 'd' }];

  test('decodes what it encodes under the same key', () => {
    expect(entries[0]).toEqual({ ref: 'ask:a', digest: expect.any(String), runId: 'run-a' });
    expect(decodeFeedCursor(encodeFeedCursor(entries, key), key)).toEqual(entries);
  });

  test('refuses another key, an altered body, another version and text that is no cursor', () => {
    const cursor = encodeFeedCursor(entries, key);
    const [version, body, tag] = cursor.split('.') as [string, string, string];
    const other = encodeFeedCursor([{ ref: 'y', digest: 'd' }], key).split('.')[1];
    expect(decodeFeedCursor(cursor, randomBytes(32))).toBeUndefined();
    expect(decodeFeedCursor(`${version}.${String(other)}.${tag}`, key)).toBeUndefined();
    expect(decodeFeedCursor(`af0.${body}.${tag}`, key)).toBeUndefined();
    expect(decodeFeedCursor('not-a-cursor', key)).toBeUndefined();
  });

  test('the digest changes with anything delivered, and not with what is not', () => {
    const base = feedEntry(ask('ask:a', 'run-a')).digest;
    expect(feedEntry(ask('ask:a', 'run-a', { lane: 'x' })).digest).not.toBe(base);
    // A key the schema does not deliver, as a reader may carry.
    const undelivered: AttentionQueueItem = Object.assign(ask('ask:a', 'run-a'), { internal: 1 });
    expect(feedEntry(undelivered).digest).toBe(base);
  });
});

describe('feed batch', () => {
  const a = ask('ask:a', 'run-a');
  const b = ask('ask:b', 'run-b');
  const cursor = [a, b].map(feedEntry);

  test('without a cursor every item is changed', () => {
    expect(feedBatch(list([a, b]), undefined)).toEqual({
      differs: true,
      changed: [a, b],
      open: ['ask:a', 'ask:b'],
      next: cursor,
    });
  });

  test('the same items do not differ', () => {
    expect(feedBatch(list([a, b]), cursor)).toMatchObject({ differs: false, changed: [] });
  });

  test('a changed item is delivered, and a missing one is absent from open', () => {
    const labeled = ask('ask:a', 'run-a', { lane: 'x' });
    expect(feedBatch(list([labeled, b]), cursor)).toMatchObject({
      differs: true,
      changed: [labeled],
    });
    expect(feedBatch(list([a]), cursor)).toMatchObject({
      differs: true,
      changed: [],
      open: ['ask:a'],
    });
  });

  test('an item whose run does not read stays open with its old entry', () => {
    const batch = feedBatch(list([a], ['run-b']), cursor);
    expect(batch).toEqual({ differs: false, changed: [], open: ['ask:a', 'ask:b'], next: cursor });
  });
});

describe('waiting for a change', () => {
  /** A clock that moves only when the wait sleeps, and the reads it saw. */
  function clock() {
    let now = 0;
    const sleeps: number[] = [];
    return {
      now: () => now,
      sleeps,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
    };
  }

  test('a store with no signal reads at each interval until the list differs', async () => {
    const time = clock();
    const reads = [list([]), list([]), list([ask('ask:a', 'run-a')])];
    let read = 0;
    const waited = await waitForAttentionChange(async () => reads[read++] ?? list([]), [], {
      deadlineAt: 10_000,
      wake: { everyMs: 2000 },
      ...time,
    });
    expect(waited.kind).toBe('changed');
    expect(read).toBe(3);
    expect(time.sleeps).toEqual([2000, 2000]);
  });

  test('reads once more at the deadline, then times out', async () => {
    const time = clock();
    let read = 0;
    const waited = await waitForAttentionChange(
      async () => {
        read += 1;
        return list([]);
      },
      [],
      { deadlineAt: 5000, wake: { everyMs: 2000 }, ...time }
    );
    expect(waited).toMatchObject({ kind: 'timeout', batch: { differs: false, next: [] } });
    expect(time.sleeps).toEqual([2000, 2000, 1000]);
    expect(read).toBe(4);
  });

  /** A signal the test moves by hand, and how many subscribe. */
  function handSignal() {
    const moves = new Set<() => void>();
    return {
      subscribed: () => moves.size,
      move: () => {
        for (const onMove of moves) onMove();
      },
      signal: async (onMove: () => void) => {
        moves.add(onMove);
        return async () => {
          moves.delete(onMove);
        };
      },
    };
  }

  test('a wake reads at once', async () => {
    const hand = handSignal();
    const reads = [list([]), list([ask('ask:a', 'run-a')])];
    let read = 0;
    const waiting = waitForAttentionChange(async () => reads[read++] ?? list([]), [], {
      deadlineAt: Date.now() + 60_000,
      wake: { signal: hand.signal },
    });
    await Bun.sleep(10);
    expect(read).toBe(1);
    hand.move();
    expect((await waiting).kind).toBe('changed');
    expect(read).toBe(2);
    expect(hand.subscribed()).toBe(0);
  });

  test('a wake during a read runs the next read without sleeping', async () => {
    const hand = handSignal();
    const time = clock();
    let read = 0;
    const waited = await waitForAttentionChange(
      async () => {
        read += 1;
        if (read === 1) hand.move();
        return read === 2 ? list([ask('ask:a', 'run-a')]) : list([]);
      },
      [],
      {
        deadlineAt: 10_000,
        wake: { signal: hand.signal },
        now: time.now,
        sleep: async (ms, wake) => {
          if (!wake.aborted) await time.sleep(ms);
        },
      }
    );
    expect(waited.kind).toBe('changed');
    expect(time.sleeps).toEqual([]);
  });

  test('an idle wait with a signal reads once, then only at a wake or the deadline', async () => {
    const hand = handSignal();
    const time = clock();
    let read = 0;
    const waited = await waitForAttentionChange(
      async () => {
        read += 1;
        return list([]);
      },
      [],
      { deadlineAt: 240_000, wake: { signal: hand.signal }, ...time }
    );
    expect(waited.kind).toBe('timeout');
    // One read before blocking, one at the deadline: no interval read came between.
    expect(read).toBe(2);
    expect(time.sleeps).toEqual([240_000]);
  });

  test('a deadline already passed reads once', async () => {
    const time = clock();
    const waited = await waitForAttentionChange(async () => list([]), [], {
      deadlineAt: 0,
      wake: { everyMs: 2000 },
      ...time,
    });
    expect(waited.kind).toBe('timeout');
    expect(time.sleeps).toEqual([]);
  });
});
