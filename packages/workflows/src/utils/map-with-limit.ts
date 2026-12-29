/**
 * Bounded-concurrency map with a sliding-window pool (#2121 slice 2, PR-C).
 *
 * Runs `fn` over `items` with at most `limit` invocations in flight at once, refilling
 * the window as each task settles (a sliding window — NOT fixed batches). Results are
 * returned in INPUT ORDER regardless of settle order, each wrapped as a
 * `PromiseSettledResult` so one rejection never aborts the rest (error isolation,
 * `Promise.allSettled` semantics).
 *
 * Pure and dependency-free: the fan-out executor uses it to bound how many child
 * sub-runs execute concurrently (the top-level DAG layer loop is an UNBOUNDED
 * `Promise.allSettled` — a fan-out over a runtime-length list must NOT inherit that,
 * or an author could spawn a runaway N-wide layer, #1961).
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  if (items.length === 0) return results;

  // Clamp: at least one worker, never more workers than items. A non-finite/<=0
  // `limit` is coerced to serial rather than throwing — a bad cap must not crash a run.
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));

  await runPool(items, workerCount, fn, results, {});
  return results;
}

/** What ends a worker of {@link mapWithHeldSlots} before the items run out. */
interface SlotRules<R> {
  /** A worker whose fulfilled value satisfies this keeps its slot and claims no further item. */
  holdsSlot?: (value: R) => boolean;
  /** Asked before each item is claimed, while one is left; true claims no further item. */
  stop?: () => Promise<boolean | undefined>;
}

/**
 * Like {@link mapWithLimit}, but a worker can end while items are left. Both fan-out
 * executors use it: `holdsSlot` so a paused child keeps its `max_parallel` slot (#4044): it is
 * unfinished work that may hold edits in a shared checkout, so the next item must not start
 * beside it; `stop` so an operator's pause starts no further item.
 *
 * Indices no worker claimed stay `undefined`. `slots <= 0` starts no worker.
 */
export async function mapWithHeldSlots<T, R>(
  items: readonly T[],
  slots: number,
  fn: (item: T, index: number) => Promise<R>,
  rules: SlotRules<R>
): Promise<(PromiseSettledResult<R> | undefined)[]> {
  const results = new Array<PromiseSettledResult<R> | undefined>(items.length).fill(undefined);
  const workerCount = Math.max(0, Math.min(Math.floor(slots) || 0, items.length));
  await runPool(items, workerCount, fn, results, rules);
  return results;
}

async function runPool<T, R>(
  items: readonly T[],
  workerCount: number,
  fn: (item: T, index: number) => Promise<R>,
  results: (PromiseSettledResult<R> | undefined)[],
  { holdsSlot, stop }: SlotRules<R>
): Promise<void> {
  // Shared cursor. Claims run one after another, because `stop` is awaited between the check
  // that an item is left and taking it: no two workers claim one index, and none asks `stop`
  // about an item another worker is taking.
  let cursor = 0;
  let lastClaim: Promise<number | undefined> = Promise.resolve(undefined);
  const claim = (): Promise<number | undefined> => {
    lastClaim = lastClaim.then(async () =>
      cursor >= items.length || (await stop?.()) ? undefined : cursor++
    );
    return lastClaim;
  };

  const worker = async (): Promise<void> => {
    for (let index = await claim(); index !== undefined; index = await claim()) {
      try {
        const value = await fn(items[index], index);
        results[index] = { status: 'fulfilled', value };
        if (holdsSlot?.(value)) return;
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}
