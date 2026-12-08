/**
 * The one decision whether a start may run now. A store reads the facts under its locks and
 * asks `decideStart`, so the order of what holds a start is written here:
 *
 * install hold → item → older request of the same host → checkout → resource → run limit
 *
 * A fact that does not apply to a caller is absent, and its step is skipped. Refusals that
 * belong to one path (a run no longer pending, a start limit, a promised branch) stay with
 * that path, before the decision. A binding start, a hand start's slot and each start of a
 * host's queue walk (`decideHostStarts`) decide here; a pending run's claim and a failed or
 * paused run's resume still apply their own checks.
 */
import { checkoutHolder } from './checkout-keys';
import {
  hasPriority,
  queuedItemHolder,
  runnableQueue,
  type QueuedStart,
  type ResourceBlocker,
  type ResourceSlotOccupancy,
  type StartBlocker,
} from './resource-start-store';
import { readAdmissionCheckoutGuard, type InstallHold } from './schemas/resource-start';
import type { RunLimit } from './schemas/run-limit';

/** The start on its resource, with the resource as its store read it under the slot's lock. */
export interface ResourceFacts {
  slot: ResourceSlotOccupancy;
  launch: QueuedStart['launch'];
  hostId: string;
  itemId: string | null;
  /**
   * A queued start decided in its host's queue order (`decideHostStarts`). Its older requests
   * were decided before it and its guard was read with the queue, so it has no turn step.
   */
  queued?: true;
}

/**
 * The run limit as one start meets it. Absent when no limit is set or the start's tree already
 * counts. `ahead` lists the host's starts its own decision admits on other resources: they go
 * first, as an older request of the host does on the same resource. A config that cannot be
 * read is carried, and thrown only when the decision reaches the limit.
 */
export type RunLimitFact =
  | { unreadable: unknown }
  | (RunLimit & { oldest?: string; ahead?: readonly Pick<QueuedStart, 'id' | 'itemId'>[] });

export interface StartFacts {
  /** The install hold, null when none is set. */
  hold?: InstallHold | null;
  resource?: ResourceFacts;
  runLimit?: RunLimitFact;
}

/** What holds a start, typed by the step that held it. Only `{ kind, id }` is ever stored. */
export type StartHeldBy =
  | { holds: 'install'; hold: InstallHold }
  | StartBlocker
  | { holds: 'run-limit'; runLimit: RunLimit; blocker: ResourceBlocker | null };

/** What keeps the start described by `facts` from running now, or null when it may run. */
export function decideStart(facts: { resource: ResourceFacts }): StartBlocker | null;
export function decideStart(facts: StartFacts): StartHeldBy | null;
export function decideStart(facts: StartFacts): StartHeldBy | null {
  if (facts.hold) return { holds: 'install', hold: facts.hold };
  const resource = facts.resource && resourceBlocker(facts.resource);
  if (resource) return resource;
  return facts.runLimit ? runLimitHold(facts.runLimit, facts.resource) : null;
}

/**
 * The item, turn, checkout and slot steps. A live run of the same workflow on the start's item
 * holds it whatever the capacity or queue: one item is worked by one run of a workflow at a
 * time. An older request of the same host that could run keeps FIFO even when a slot is free:
 * that host is acting now, and its own queue goes first. A start on an item with priority
 * (`hasPriority`) is held only by an older priority request, and passes ordinary ones. A
 * request of another host waits only for that host to drain it, so it holds nothing here.
 */
function resourceBlocker({
  slot,
  launch,
  hostId,
  itemId,
  queued,
}: ResourceFacts): StartBlocker | null {
  if (!queued) {
    readAdmissionCheckoutGuard(launch);
    if (slot.queueError) throw slot.queueError;
  }
  const itemRun = queuedItemHolder(slot.heldItems, { launch, itemId });
  if (itemRun !== undefined) return { kind: 'run', id: itemRun, holds: 'item' };
  if (!queued) {
    const priority = hasPriority(slot, itemId);
    const older = runnableQueue(slot).find(
      start => start.hostId === hostId && (!priority || hasPriority(slot, start.itemId))
    );
    if (older) return { kind: 'request', id: older.id, holds: 'turn' };
  }
  const holder = checkoutHolder(slot, launch);
  if (holder !== undefined) return { kind: 'run', id: holder, holds: 'checkout' };
  const first = slot.holders[0] ?? slot.waiters[0];
  return first && slot.holders.length + slot.waiters.length >= slot.capacity
    ? { kind: 'run', id: first.id, holds: 'slot' }
    : null;
}

/**
 * The run-limit step: full while `live >= limit`, its blocker the oldest counted tree; else
 * held by the host's first start admitted on another resource. Only a priority start there
 * holds a start on an item with priority.
 */
function runLimitHold(fact: RunLimitFact, resource: ResourceFacts | undefined): StartHeldBy | null {
  if ('unreadable' in fact) throw fact.unreadable;
  const runLimit = { limit: fact.limit, live: fact.live };
  if (fact.live >= fact.limit) {
    const blocker = fact.oldest === undefined ? null : { kind: 'run' as const, id: fact.oldest };
    return { holds: 'run-limit', runLimit, blocker };
  }
  const priority =
    resource && hasPriority(resource.slot, resource.itemId) ? resource.slot : undefined;
  const first = fact.ahead?.find(start => !priority || hasPriority(priority, start.itemId));
  return first
    ? { holds: 'run-limit', runLimit, blocker: { kind: 'request', id: first.id } }
    : null;
}

/**
 * The blocker a queued or skipped request stores for `held`: the run or request that holds it.
 * A full run limit names its oldest counted tree; only the queue walk, which stores nothing,
 * meets a full limit with no tree to name. A binding checks the install hold before it asks,
 * so a hold never reaches a stored request.
 */
export function storedBlocker(held: StartHeldBy | null): ResourceBlocker | null {
  if (held === null) return null;
  if (held.holds === 'install') throw new Error('An install hold is not a stored blocker');
  return held.holds === 'run-limit' ? held.blocker : { kind: held.kind, id: held.id };
}
