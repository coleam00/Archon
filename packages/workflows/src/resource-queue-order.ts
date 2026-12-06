/**
 * The orders admission compares by, shared by every store: text in code-unit order, a place
 * in a resource's start queue (rank by item priority, then queue position), and the place of
 * each run that waits paused for a slot (`CapacityWaiter`). The blockers in
 * `resource-start-store` count capacity through `waiterAhead`, so a start, a drain and a
 * resume agree on which waiters go first.
 */
import { readCapacityWait, type WorkflowRun } from './schemas/workflow-run';
import type { ResourceSlotOccupancy } from './resource-start-store';

/**
 * Ascending code-unit order, as SQLite's default BINARY collation sorts text. In-process
 * stores use it instead of localeCompare, whose result depends on the runtime's locale.
 * Postgres sorts by the database collation, so mixed-case values may order differently there.
 */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether a start on `itemId` queues ahead of ordinary starts: its item has priority. */
export function hasPriority(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  itemId: string | null
): boolean {
  return itemId !== null && slot.priorityItems.has(itemId);
}

/**
 * A paused admitted run that waits for a slot on its resource (`readCapacityWait`). It has
 * not lost its admission, so it counts against capacity like a holder for the work queued
 * behind it. A paused run whose continuation was refused (no `queuedAfter`) goes ahead of
 * every queued new start; such waiters keep the order of their first refusal. A queued
 * resume (`queuedAfter` set) holds the place in the start queue it took when it was refused:
 * see `waiterAhead`.
 */
export interface CapacityWaiter {
  id: string;
  since: string;
  /** The highest start-request queue position on the resource when the resume was refused. */
  queuedAfter?: number;
  /** The run's item, which gives a queued resume its rank (`hasPriority`). */
  itemId: string | null;
}

/**
 * The waiters among `candidates`, in the order they keep. A store passes its paused runs
 * that have an admitted request on the resource and no run holder there.
 */
export function capacityWaiters(
  candidates: Iterable<
    Pick<WorkflowRun, 'id' | 'status' | 'metadata'> & { item_id?: string | null }
  >
): CapacityWaiter[] {
  const waiters: CapacityWaiter[] = [];
  for (const run of candidates) {
    const wait = run.status === 'paused' ? readCapacityWait(run.metadata) : undefined;
    if (wait)
      waiters.push({
        id: run.id,
        since: wait.since,
        ...(wait.after === undefined ? {} : { queuedAfter: wait.after }),
        itemId: run.item_id ?? null,
      });
  }
  return waiters.sort(compareCapacityWaiters);
}

function compareCapacityWaiters(a: CapacityWaiter, b: CapacityWaiter): number {
  return compareCodeUnits(a.since, b.since) || compareCodeUnits(a.id, b.id);
}

/**
 * A place in a resource's start queue: its rank (0 on an item with priority, else 1), then
 * its queue position. Core's SQL restates it as `queuedAheadSql`.
 */
export interface QueuePlace {
  rank: number;
  position: number;
}

/** Place `a` is ahead of place `b` in queue order. */
export function isQueuedAhead(a: QueuePlace, b: QueuePlace): boolean {
  return a.rank < b.rank || (a.rank === b.rank && a.position < b.position);
}

/** The place of a queued start, or of a new start (`position` absent), at the tail of its rank. */
export function startPlace(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  start: { itemId: string | null; position?: number }
): QueuePlace {
  return {
    rank: hasPriority(slot, start.itemId) ? 0 : 1,
    position: start.position ?? Number.POSITIVE_INFINITY,
  };
}

/** A queued resume's place: just behind the requests that were queued when it was refused. */
export function queuedResumePlace(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  waiter: CapacityWaiter
): QueuePlace | undefined {
  return waiter.queuedAfter === undefined
    ? undefined
    : { ...startPlace(slot, waiter), position: waiter.queuedAfter + 0.5 };
}

/**
 * Whether `waiter` goes before work at `place`. Every count of the capacity a waiter takes
 * reads this one rule. A paused run whose continuation was refused is ahead of everything
 * queued; a queued resume is ahead of what queues behind its place.
 */
export function waiterAhead(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  waiter: CapacityWaiter,
  place: QueuePlace
): boolean {
  const own = queuedResumePlace(slot, waiter);
  return own === undefined || isQueuedAhead(own, place);
}

/** Whether waiter `a` goes before waiter `b`: by `waiterAhead`, then by first refusal. */
export function waiterBefore(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  a: CapacityWaiter,
  b: CapacityWaiter
): boolean {
  const placeA = queuedResumePlace(slot, a);
  const placeB = queuedResumePlace(slot, b);
  if (placeB === undefined) return placeA === undefined && compareCapacityWaiters(a, b) < 0;
  if (placeA === undefined || isQueuedAhead(placeA, placeB)) return true;
  return !isQueuedAhead(placeB, placeA) && compareCapacityWaiters(a, b) < 0;
}
