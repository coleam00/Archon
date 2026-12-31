import { describe, it, expect } from 'bun:test';
import { mapWithHeldSlots, mapWithLimit } from './map-with-limit';

/** Resolve after a microtask-ish delay so concurrency is actually observable. */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('mapWithLimit', () => {
  it('returns results in INPUT order regardless of settle order', async () => {
    // Later items settle FIRST (inverse delay) — output must still be item order.
    const items = [0, 1, 2, 3, 4];
    const results = await mapWithLimit(items, 5, async n => {
      await delay((items.length - n) * 5);
      return n * 10;
    });
    expect(results.map(r => (r.status === 'fulfilled' ? r.value : null))).toEqual([
      0, 10, 20, 30, 40,
    ]);
  });

  it('never exceeds the concurrency limit (sliding window)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    await mapWithLimit(items, 3, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(5);
      inFlight--;
    });
    expect(maxInFlight).toBe(3);
  });

  it('isolates errors — one rejection does not abort the rest', async () => {
    const results = await mapWithLimit([0, 1, 2, 3], 2, async n => {
      if (n === 1) throw new Error(`boom ${n}`);
      return n;
    });
    expect(results[0]).toEqual({ status: 'fulfilled', value: 0 });
    expect(results[1].status).toBe('rejected');
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect(String((results[1] as PromiseRejectedResult).reason)).toContain('boom 1');
    expect(results[2]).toEqual({ status: 'fulfilled', value: 2 });
    expect(results[3]).toEqual({ status: 'fulfilled', value: 3 });
  });

  it('runs every item exactly once and passes the correct index', async () => {
    const seenIndexes: number[] = [];
    const items = ['a', 'b', 'c', 'd', 'e'];
    const results = await mapWithLimit(items, 2, async (item, index) => {
      seenIndexes.push(index);
      return `${item}:${String(index)}`;
    });
    expect([...seenIndexes].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    expect(results.map(r => (r.status === 'fulfilled' ? r.value : null))).toEqual([
      'a:0',
      'b:1',
      'c:2',
      'd:3',
      'e:4',
    ]);
  });

  it('handles an empty item list', async () => {
    let called = false;
    const results = await mapWithLimit([], 5, async () => {
      called = true;
      return 1;
    });
    expect(results).toEqual([]);
    expect(called).toBe(false);
  });

  it('clamps a limit larger than the item count (no idle workers spin)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = [0, 1];
    await mapWithLimit(items, 100, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(5);
      inFlight--;
    });
    // Only 2 items → at most 2 concurrent even though the cap was 100.
    expect(maxInFlight).toBe(2);
  });

  it('coerces a non-positive limit to serial rather than throwing', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = [0, 1, 2];
    const results = await mapWithLimit(items, 0, async n => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(3);
      inFlight--;
      return n;
    });
    expect(maxInFlight).toBe(1);
    expect(results.map(r => (r.status === 'fulfilled' ? r.value : null))).toEqual([0, 1, 2]);
  });
});

describe('mapWithHeldSlots', () => {
  it('a worker whose value holds its slot claims no further item', async () => {
    let inFlight = 0;
    const inFlightAtStart: number[] = [];
    const results = await mapWithHeldSlots(
      [0, 1, 2, 3],
      2,
      async n => {
        inFlightAtStart[n] = ++inFlight;
        await delay(n === 0 ? 1 : 5);
        inFlight--;
        return n;
      },
      { holdsSlot: n => n === 0 }
    );
    // Item 0 settles first and holds its slot, so items 2 and 3 wait for item 1's worker
    // instead of starting beside it.
    expect(inFlightAtStart).toEqual([1, 2, 1, 1]);
    expect(results.map(r => (r?.status === 'fulfilled' ? r.value : null))).toEqual([0, 1, 2, 3]);

    const held = await mapWithHeldSlots([0, 1, 2, 3], 2, async n => n, { holdsSlot: () => true });
    // Both workers hold after their first item; indices 2 and 3 are never claimed.
    expect(held.map(r => (r?.status === 'fulfilled' ? r.value : r))).toEqual([
      0,
      1,
      undefined,
      undefined,
    ]);
  });

  it('starts no worker with no free slot', async () => {
    let calls = 0;
    const results = await mapWithHeldSlots(
      [0, 1],
      0,
      async n => {
        calls++;
        return n;
      },
      {}
    );
    expect(calls).toBe(0);
    expect(results).toEqual([undefined, undefined]);
  });

  it('a rejection does not hold the slot', async () => {
    const results = await mapWithHeldSlots(
      [0, 1],
      1,
      async n => {
        if (n === 0) throw new Error('boom');
        return n;
      },
      { holdsSlot: () => true }
    );
    expect(results[0]?.status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: 1 });
  });

  it('claims nothing more once `stop` answers true, and asks only while an item is left', async () => {
    let stopping = false;
    let asked = 0;
    const run = (items: number[]) =>
      mapWithHeldSlots(
        items,
        2,
        async n => {
          if (n === 1) stopping = true;
          await delay(1);
          return n;
        },
        {
          stop: async () => {
            asked++;
            await delay(0);
            return stopping;
          },
        }
      );
    const stopped = await run([0, 1, 2, 3]);
    expect(stopped.map(r => r?.status)).toEqual(['fulfilled', 'fulfilled', undefined, undefined]);

    stopping = false;
    asked = 0;
    // Both workers finish with nothing left: neither asks again, though it would say stop.
    const complete = await run([0, 1]);
    expect(complete.every(r => r?.status === 'fulfilled')).toBe(true);
    expect(asked).toBe(2);
  });
});
