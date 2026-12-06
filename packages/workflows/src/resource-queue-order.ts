/**
 * The orders admission compares by, shared by every store: text in code-unit order, a place
 * in a resource's start queue (rank by item priority, then queue position), and the place of
 * each run that waits paused for a slot (`CapacityWaiter`) and what it reserves
 * (`reservedAhead`). The blockers in `resource-start-store` and the host drain read them, so a
 * start, a drain and a resume agree on which waiters go first and which take a slot.
 */
import { readCapacityWait, type WorkflowRun } from './schemas/workflow-run';
import { checkoutHolder, checkoutKeys, queuedItemHolder } from './resource-checkouts';
import { itemHoldKey } from './item-hold';
import type { ResourceSlotOccupancy } from './resource-start-store';
import type { PreparedWorkflowLaunch } from './schemas/resource-start';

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
  /**
   * A queued resume's admitted launch: the checkout and item it takes back only when its
   * resume is admitted (`reservedAhead`). Absent for a paused waiter, which still holds them.
   */
  launch?: PreparedWorkflowLaunch;
}

/**
 * The waiters among `candidates`, in the order they keep. A store passes its paused runs
 * that have an admitted request on the resource and no run holder there.
 */
export function capacityWaiters(
  candidates: Iterable<
    Pick<WorkflowRun, 'id' | 'status' | 'metadata'> & {
      item_id?: string | null;
      launch?: PreparedWorkflowLaunch;
    }
  >
): CapacityWaiter[] {
  const waiters: CapacityWaiter[] = [];
  for (const run of candidates) {
    const wait = run.status === 'paused' ? readCapacityWait(run.metadata) : undefined;
    if (wait)
      waiters.push({
        id: run.id,
        since: wait.since,
        ...(wait.after === undefined || run.launch === undefined
          ? {}
          : { queuedAfter: wait.after, launch: run.launch }),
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

/**
 * The run a queued resume waits on before it can take a slot: the live run holding its
 * checkout or its item, by the rule that holds a queued request (`runnableQueue`). Until that
 * run ends the queued resume keeps its place and reserves nothing. Undefined for a paused
 * waiter, which still holds its own.
 */
export function queuedResumeHolder(
  slot: ResourceSlotOccupancy,
  waiter: CapacityWaiter
): string | undefined {
  const { launch } = waiter;
  if (launch === undefined) return undefined;
  return (
    checkoutHolder(slot, launch) ??
    queuedItemHolder(slot.heldItems, { launch, itemId: waiter.itemId })
  );
}

/**
 * The waiters that `ahead` selects and that take capacity, in queue order, and the slot as
 * the work behind them sees it. A paused waiter takes its unit. A queued resume that can run
 * now (`queuedResumeHolder`) takes its unit, its checkout and its item, as an admitted start
 * would; one that cannot takes nothing, so it never keeps a free slot from runnable work.
 * Every capacity, checkout and item decision about waiters reads this one rule.
 */
export function reservedAhead(
  slot: ResourceSlotOccupancy,
  ahead: (waiter: CapacityWaiter) => boolean
): { waiters: CapacityWaiter[]; slot: ResourceSlotOccupancy } {
  const ordered = slot.waiters
    .filter(ahead)
    .sort((a, b) => (waiterBefore(slot, a, b) ? -1 : waiterBefore(slot, b, a) ? 1 : 0));
  const waiters: CapacityWaiter[] = [];
  let view = slot;
  for (const waiter of ordered) {
    if (queuedResumeHolder(view, waiter) !== undefined) continue;
    waiters.push(waiter);
    if (waiter.launch !== undefined) view = reserve(view, waiter.id, waiter.launch, waiter.itemId);
  }
  return { waiters, slot: view };
}

/** `slot` with run `id`'s checkout keys and item held, as an admitted start's row holds them. */
function reserve(
  slot: ResourceSlotOccupancy,
  id: string,
  launch: PreparedWorkflowLaunch,
  itemId: string | null
): ResourceSlotOccupancy {
  const heldCheckouts = new Map(slot.heldCheckouts);
  for (const key of checkoutKeys(launch, launch.run.working_path, slot.reusableCheckouts))
    if (!heldCheckouts.has(key)) heldCheckouts.set(key, id);
  const heldItems = new Map(slot.heldItems);
  const item = itemId === null ? undefined : itemHoldKey(launch.run.workflow_name, itemId);
  if (item !== undefined && !heldItems.has(item)) heldItems.set(item, id);
  return { ...slot, heldCheckouts, heldItems };
}
