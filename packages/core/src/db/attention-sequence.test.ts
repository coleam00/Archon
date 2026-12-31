/**
 * The watcher's deadline wake, on an injected clock: a fake LISTEN carries the written wakes, so
 * nothing reads the sequence, and only the deadline timer can wake a subscriber with no write.
 */
import { expect, test } from 'bun:test';
import { ATTENTION_NOTIFY_PAYLOAD } from './adapters/types';
import { createAttentionSequenceWatcher } from './attention-sequence';

function harness(deadlines: (() => Promise<number | undefined>)[]) {
  let clock = 0;
  const timers: { fn: () => void; at: number; cancelled: boolean }[] = [];
  let notify: ((payload: string) => void) | undefined;
  let reads = 0;
  const signal = createAttentionSequenceWatcher(
    () => ({
      db: {
        dialect: 'sqlite',
        query: () => {
          throw new Error('the sequence is read only where no LISTEN carries the wake');
        },
      },
      listener: {
        listen: async (_channel, onNotify) => {
          notify = onNotify;
          return () => {
            notify = undefined;
          };
        },
      },
    }),
    {
      nextDeadline: () => {
        const next = deadlines[Math.min(reads, deadlines.length - 1)];
        reads += 1;
        if (next === undefined) throw new Error('no deadline scripted');
        return next();
      },
      now: () => clock,
      setTimer: (fn, ms) => {
        const timer = { fn, at: clock + ms, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    }
  );
  return {
    signal,
    armed: () => timers.filter(timer => !timer.cancelled).map(timer => timer.at),
    /** Move the clock to `to` and fire every timer due by then, or every armed one `early`. */
    async advance(to: number, early = false): Promise<void> {
      clock = to;
      for (const timer of timers.filter(t => !t.cancelled && (early || t.at <= to))) {
        timer.cancelled = true;
        timer.fn();
      }
      await Bun.sleep(0);
    },
    async notify(): Promise<void> {
      notify?.(ATTENTION_NOTIFY_PAYLOAD);
      await Bun.sleep(0);
    },
    reads: () => reads,
  };
}

test('a subscriber wakes once when the clock reaches the deadline, with no write', async () => {
  const watcher = harness([async () => 1000, async () => undefined]);
  let wakes = 0;
  const unsubscribe = await watcher.signal(() => {
    wakes += 1;
  });
  await watcher.advance(999);
  expect(wakes).toBe(0);
  await watcher.advance(1000);
  expect(wakes).toBe(1);
  // The wake read the deadlines again and found none left.
  expect(watcher.reads()).toBe(2);
  expect(watcher.armed()).toEqual([]);
  unsubscribe();
});

test('a write re-reads the deadline and moves the wake to it', async () => {
  const watcher = harness([async () => 1000, async () => 3000]);
  let wakes = 0;
  const unsubscribe = await watcher.signal(() => {
    wakes += 1;
  });
  await watcher.notify();
  expect(wakes).toBe(1);
  expect(watcher.armed()).toEqual([3000]);
  await watcher.advance(1000);
  expect(wakes).toBe(1);
  await watcher.advance(3000);
  expect(wakes).toBe(2);
  unsubscribe();
});

test('a failed deadline read is made up for with no write: every subscriber wakes and the next deadline is armed', async () => {
  const watcher = harness([
    async () => 1000,
    () => Promise.reject(new Error('read failed')),
    async () => 60_000,
  ]);
  let wakes = 0;
  const unsubscribe = await watcher.signal(() => {
    wakes += 1;
  });
  await watcher.advance(1000);
  expect(wakes).toBe(1);
  const [retryAt, ...others] = watcher.armed();
  if (retryAt === undefined) throw new Error('nothing is armed after the failed read');
  expect(others).toEqual([]);
  // A deadline that passed meanwhile is no longer the next one, so the retry wakes by itself.
  await watcher.advance(retryAt);
  expect(wakes).toBe(2);
  expect(watcher.armed()).toEqual([60_000]);
  unsubscribe();
});

test('a timer that fires before its deadline only re-arms', async () => {
  const watcher = harness([async () => 1000]);
  let wakes = 0;
  const unsubscribe = await watcher.signal(() => {
    wakes += 1;
  });
  // Fire it with the clock still short of the deadline, as the clamp on a far one does.
  await watcher.advance(500, true);
  expect(wakes).toBe(0);
  expect(watcher.armed()).toEqual([1000]);
  unsubscribe();
});

test('the last subscriber leaving clears the deadline timer', async () => {
  const watcher = harness([async () => 1000]);
  const unsubscribe = await watcher.signal(() => {});
  expect(watcher.armed()).toEqual([1000]);
  unsubscribe();
  expect(watcher.armed()).toEqual([]);
});
