import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { AttentionList, AttentionQueueItem } from '@archon/workflows/attention-queue';
import {
  decodeFeedCursor,
  encodeFeedCursor,
  feedBatch,
  feedChangeId,
  feedEntry,
  feedPage,
  waitForAttentionChange,
  type FeedChange,
  type FeedCursor,
} from './attention-feed-cursor';

/** An ask a completed run left, as the queue lists it. */
function ask(ref: string, runId: string, labels: Record<string, string> = {}): AttentionQueueItem {
  return {
    kind: 'ask',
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

/** A cursor holding `items` as they are. */
function holding(...items: AttentionQueueItem[]): FeedCursor {
  return { seed: 'seed', entries: items.map(feedEntry) };
}
const empty = holding();

/** A change as `ref:change`, the item's own text left out. */
const named = (change: FeedChange) => `${change.entry.ref} ${change.change}`;

describe('feed cursor', () => {
  const entries = [feedEntry(ask('ask:a', 'run-a')), { ref: 'x', digest: 'd' }];
  const held: FeedCursor = { seed: 'seed', entries };

  test('decodes what it encodes under the same key', () => {
    expect(entries[0]).toEqual({ ref: 'ask:a', digest: expect.any(String), runId: 'run-a' });
    expect(decodeFeedCursor(encodeFeedCursor(held, key), key)).toEqual(held);
  });

  test('refuses another key, an altered body, another version and text that is no cursor', () => {
    const cursor = encodeFeedCursor(held, key);
    const [version, body, tag] = cursor.split('.') as [string, string, string];
    const other = encodeFeedCursor(
      { seed: 'seed', entries: [{ ref: 'y', digest: 'd' }] },
      key
    ).split('.')[1];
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
  const cursor = holding(a, b);

  test('without a cursor every item is opened, and the next cursor holds them', () => {
    const batch = feedBatch(list([a, b]), undefined);
    expect(batch).toMatchObject({ differs: true, open: ['ask:a', 'ask:b'] });
    expect(batch.changes.map(named)).toEqual(['ask:a opened', 'ask:b opened']);
    expect(batch.next.entries).toEqual(cursor.entries);
  });

  test('the same items do not differ, and the cursor stays the one given', () => {
    expect(feedBatch(list([a, b]), cursor)).toEqual({
      differs: false,
      changes: [],
      open: ['ask:a', 'ask:b'],
      next: cursor,
    });
  });

  test('a changed item, a new one and a closed one each differ, the closed first', () => {
    const labeled = ask('ask:b', 'run-b', { lane: 'x' });
    const batch = feedBatch(list([labeled, ask('ask:c', 'run-c')]), cursor);
    expect(batch.changes.map(named)).toEqual(['ask:a closed', 'ask:b changed', 'ask:c opened']);
    expect(batch.open).toEqual(['ask:b', 'ask:c']);
  });

  test('an item whose run does not read stays open with its old entry', () => {
    const batch = feedBatch(list([a], ['run-b']), cursor);
    expect(batch).toEqual({ differs: false, changes: [], open: ['ask:a', 'ask:b'], next: cursor });
  });

  test("a page's cursor, given back, returns exactly the rest", () => {
    // a closed, b changed, c and d opened, and e's run does not read, so it is held.
    const start = holding(a, b, ask('ask:e', 'run-e'));
    const now = list(
      [ask('ask:b', 'run-b', { lane: 'x' }), ask('ask:c', 'run-c'), ask('ask:d', 'run-d')],
      ['run-e']
    );
    const pages: string[][] = [];
    for (let since = start, more = true; more; ) {
      const page = feedPage(since, feedBatch(now, since), 2);
      pages.push(page.changes.map(named));
      since = page.next;
      more = page.hasMore;
      if (!more) expect(feedBatch(now, since)).toMatchObject({ differs: false });
    }
    expect(pages).toEqual([
      ['ask:a closed', 'ask:b changed'],
      ['ask:c opened', 'ask:d opened'],
    ]);
  });

  test('a change keeps its id on a replay, and an item back in an earlier state gets a new one', () => {
    const labeled = ask('ask:a', 'run-a', { lane: 'x' });
    let since = holding();
    const ids: string[] = [];
    // Opened, changed, back, changed again, closed, opened again.
    for (const items of [[a], [labeled], [a], [labeled], [], [a]]) {
      const read = () => feedBatch(list(items), since);
      const [change] = read().changes;
      const [again] = read().changes;
      if (change === undefined || again === undefined) throw new Error('nothing changed');
      expect(feedChangeId(since, again)).toBe(feedChangeId(since, change));
      ids.push(feedChangeId(since, change));
      since = read().next;
    }
    expect(new Set(ids).size).toBe(ids.length);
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
    const waited = await waitForAttentionChange(async () => reads[read++] ?? list([]), empty, {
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
      empty,
      { deadlineAt: 5000, wake: { everyMs: 2000 }, ...time }
    );
    expect(waited).toMatchObject({ kind: 'timeout', batch: { differs: false, next: empty } });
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
    const waiting = waitForAttentionChange(async () => reads[read++] ?? list([]), empty, {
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
      empty,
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
      empty,
      { deadlineAt: 240_000, wake: { signal: hand.signal }, ...time }
    );
    expect(waited.kind).toBe('timeout');
    // One read before blocking, one at the deadline: no interval read came between.
    expect(read).toBe(2);
    expect(time.sleeps).toEqual([240_000]);
  });

  test('a deadline already passed reads once', async () => {
    const time = clock();
    const waited = await waitForAttentionChange(async () => list([]), empty, {
      deadlineAt: 0,
      wake: { everyMs: 2000 },
      ...time,
    });
    expect(waited.kind).toBe('timeout');
    expect(time.sleeps).toEqual([]);
  });
});
