/**
 * The one decision whether a start may run now. A store reads the facts under its locks and
 * asks `decideStart`, so the order of what holds a start is written only here:
 *
 * holds → item → older request of the same host → checkout → resource → usage limit → run limit
 *
 * A fact that does not apply to a caller is absent, and its step is skipped. Refusals that
 * belong to one path (a run no longer pending, retired files, a released or moved checkout, a
 * revoked admission, a start limit, a promised branch) stay with that path. The usage limit and
 * the run limit come last: they clear by themselves. The usage limit is the start's own fact and
 * shares no room, so a start held by it and by a full resource reports the resource. The run
 * limit is last of all: the run a start waits for often frees the rest.
 */
import { checkoutHolder } from './checkout-keys';
import {
  compareCapacityWaiters,
  hasPriority,
  queuedItemHolder,
  runnableQueue,
  type QueuedStart,
  type ResourceBlocker,
  type ResourceSlotOccupancy,
  type StartBlocker,
} from './resource-start-store';
import { usageLimitHolder, type UsageLimit } from './provider-usage-limits';
import { readAdmissionCheckoutGuard, type ResourceStartIntent } from './schemas/resource-start';
import { readStartProviders } from './schemas/prepared-launch';
import type { Hold } from './schemas/hold';
import type { CountedRunLimit, RunLimit } from './schemas/run-limit';
import {
  readCapacityWait,
  type RunResumableStatus,
  type WorkflowRun,
} from './schemas/workflow-run';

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
  | (CountedRunLimit & { ahead?: readonly Pick<QueuedStart, 'id' | 'itemId'>[] });

/**
 * An admitted resumable run taking a unit of its resource back, with the resource as its
 * store read it under the slot's lock.
 */
export interface ResumeFacts {
  slot: ResourceSlotOccupancy;
  run: Pick<WorkflowRun, 'id' | 'metadata'> & { status: RunResumableStatus };
}

export interface StartFacts {
  /** The holds that keep the start (`keepingHolds`); absent or empty when none does. */
  holds?: readonly Hold[];
  /** For a run that exists (a claim or a resume): the live run holding its item, if any. */
  itemHolder?: string;
  /** For a run that exists: the live run holding its checkout (`decideCheckout`), if any. */
  checkoutHolder?: string;
  /** A new start on its resource. */
  resource?: ResourceFacts;
  /** A resume on its admitted resource. */
  resume?: ResumeFacts;
  runLimit?: RunLimitFact;
}

/**
 * What holds a start, typed by the step that held it. Only `{ kind, id }` is ever stored: a
 * usage limit stores the run that waits for it (`storedBlocker`).
 */
export type StartHeldBy =
  | { holds: 'hold'; by: readonly Hold[] }
  | StartBlocker
  | { holds: 'usage-limit'; usageLimit: UsageLimit }
  | {
      holds: 'run-limit';
      runLimit: RunLimit;
      /** The run trees that count, as the fact gave them (`CountedRunLimit`). */
      trees: readonly string[];
      blocker: ResourceBlocker;
    };

/** What holds a queued start decided in its host's queue order: a run, never its turn or a hold. */
export type QueuedStartHeldBy =
  | { kind: 'run'; id: string; holds: Exclude<StartBlocker['holds'], 'turn'> }
  | Extract<StartHeldBy, { holds: 'usage-limit' | 'run-limit' }>;

/** What keeps the start described by `facts` from running now, or null when it may run. */
export function decideStart(
  facts: StartFacts & { holds?: undefined; resource: ResourceFacts & { queued: true } }
): QueuedStartHeldBy | null;
export function decideStart(
  facts: StartFacts & { holds?: undefined; runLimit?: undefined; resource?: undefined }
): StartBlocker | null;
export function decideStart(
  facts: StartFacts & { holds?: undefined; runLimit?: undefined }
): Exclude<StartHeldBy, { holds: 'hold' | 'run-limit' }> | null;
export function decideStart(facts: StartFacts): StartHeldBy | null;
export function decideStart(facts: StartFacts): StartHeldBy | null {
  if (facts.holds && facts.holds.length > 0) return { holds: 'hold', by: facts.holds };
  const start = facts.resource;
  if (start && !start.queued) {
    readAdmissionCheckoutGuard(start.launch);
    readStartProviders(start.launch);
    if (start.slot.queueError) throw start.slot.queueError;
  }
  const held = itemTurnOrCheckout(facts, start) ?? slotHolder(facts, start);
  if (held) return held;
  // A new start only: a resume or a claim already has its run, and keeps its place.
  const usageLimit = start && usageLimitHolder(start.slot.usageLimits, start.launch);
  if (usageLimit) return { holds: 'usage-limit', usageLimit };
  return facts.runLimit ? runLimitHold(facts.runLimit, start) : null;
}

/**
 * The item, turn and checkout steps. A live run of the same workflow on the start's item holds
 * it whatever the capacity or queue: one item is worked by one run of a workflow at a time. An
 * older request of the same host that could run keeps FIFO even when a slot is free: that host
 * is acting now, and its own queue goes first. A start on an item with priority
 * (`hasPriority`) is held only by an older priority request, and passes ordinary ones. A
 * request of another host waits only for that host to drain it, so it holds nothing here.
 */
function itemTurnOrCheckout(
  facts: StartFacts,
  start: ResourceFacts | undefined
): StartBlocker | null {
  const item = facts.itemHolder ?? (start && queuedItemHolder(start.slot.heldItems, start));
  if (item !== undefined) return { kind: 'run', id: item, holds: 'item' };
  if (start && !start.queued) {
    const { slot, hostId } = start;
    const priority = hasPriority(slot, start.itemId);
    const older = runnableQueue(slot).find(
      other => other.hostId === hostId && (!priority || hasPriority(slot, other.itemId))
    );
    if (older) return { kind: 'request', id: older.id, holds: 'turn' };
  }
  const checkout = facts.checkoutHolder ?? (start && checkoutHolder(start.slot, start.launch));
  return checkout === undefined ? null : { kind: 'run', id: checkout, holds: 'checkout' };
}

/**
 * The runs whose end a new start waits for on a full slot, the one it reports as its blocker
 * first; none while the slot has room. Holders that fill the slot alone are the whole answer: a
 * waiter cannot go on before one of them ends either.
 */
export function slotOccupants({
  capacity,
  holders,
  waiters,
}: Pick<ResourceSlotOccupancy, 'capacity' | 'holders' | 'waiters'>): readonly { id: string }[] {
  if (holders.length >= capacity) return holders;
  const all = [...holders, ...waiters];
  return all.length >= capacity ? all : [];
}

/** The resource step: a new start's slot, or a resume's (`resumeSlotHolder`). */
function slotHolder(facts: StartFacts, start: ResourceFacts | undefined): StartBlocker | null {
  let blocker: ResourceBlocker | null = null;
  if (start) {
    const first = slotOccupants(start.slot)[0];
    if (first) blocker = { kind: 'run', id: first.id };
  } else if (facts.resume) blocker = resumeSlotHolder(facts.resume);
  return blocker && { ...blocker, holds: 'slot' };
}

/**
 * What keeps an admitted failed or paused run from taking its slot back: a run
 * (`resumeRunHolder`), or for a failed run a queued request of any host that could run. A
 * failed run's claim ended, so its resume is a new decision and must not pass promised work. A
 * paused run never lost its admission, so it never waits for queued new starts.
 */
function resumeSlotHolder({ slot, run }: ResumeFacts): ResourceBlocker | null {
  if (slot.queueError) throw slot.queueError;
  const blocker = resumeRunHolder(slot, run);
  if (blocker || run.status === 'paused' || slot.holders.some(holder => holder.id === run.id))
    return blocker;
  const queued = runnableQueue(slot)[0];
  return queued ? { kind: 'request', id: queued.id } : null;
}

/**
 * The run that keeps an admitted failed or paused run from taking its slot back, or null when
 * none does. A run that still holds its slot keeps it. Otherwise it waits for the other holders
 * and for the waiters ahead of it, when together they fill the slot: for a paused run those
 * refused before it, for a failed run every one.
 */
export function resumeRunHolder(
  slot: Pick<ResourceSlotOccupancy, 'capacity' | 'holders' | 'waiters'>,
  run: ResumeFacts['run']
): ResourceBlocker | null {
  const others = slot.holders.filter(holder => holder.id !== run.id);
  if (others[0] && others.length >= slot.capacity) return { kind: 'run', id: others[0].id };
  if (others.length < slot.holders.length) return null;
  const own = run.status === 'paused' ? readCapacityWait(run.metadata) : undefined;
  const ahead = slot.waiters.filter(
    waiter =>
      waiter.id !== run.id &&
      (own === undefined || compareCapacityWaiters(waiter, { id: run.id, ...own }) < 0)
  );
  return ahead[0] && others.length + ahead.length >= slot.capacity
    ? { kind: 'run', id: ahead[0].id }
    : null;
}

/**
 * The run-limit step: full once `limit` trees count, its blocker the oldest of them; else
 * held by the host's first start admitted on another resource. Only a priority start there
 * holds a start on an item with priority.
 */
function runLimitHold(fact: RunLimitFact, resource: ResourceFacts | undefined): StartHeldBy | null {
  if ('unreadable' in fact) throw fact.unreadable;
  const { limit, trees } = fact;
  const held = { holds: 'run-limit' as const, runLimit: { limit, live: trees.length }, trees };
  // A limit is at least 1, so a full one has an oldest tree.
  if (trees.length >= limit) return { ...held, blocker: { kind: 'run', id: trees[0] } };
  const priority =
    resource && hasPriority(resource.slot, resource.itemId) ? resource.slot : undefined;
  const first = fact.ahead?.find(start => !priority || hasPriority(priority, start.itemId));
  return first ? { ...held, blocker: { kind: 'request', id: first.id } } : null;
}

/**
 * The blocker a queued or skipped request stores for `held`: the run or request that holds it,
 * for a usage limit the paused run that waits for it.
 * A full run limit names its oldest counted tree. A binding checks the holds before it asks, so
 * a hold never reaches a stored request.
 */
export function storedBlocker(held: StartHeldBy | null): ResourceBlocker | null {
  if (held === null) return null;
  if (held.holds === 'hold') throw new Error('A hold is not a stored blocker');
  if (held.holds === 'usage-limit') return { kind: 'run', id: held.usageLimit.runId };
  return held.holds === 'run-limit' ? held.blocker : { kind: held.kind, id: held.id };
}

/**
 * The status a held binding start's request records under its binding's `overlap`. `skip`
 * refuses the start, except when a provider's usage limit is what holds it: that clears by
 * itself at a recorded reset, so the request queues in its place and the first drain after the
 * reset decides it again, rather than waiting for a fire that may not come.
 */
export function heldRequestStatus(
  held: StartHeldBy,
  overlap: ResourceStartIntent['overlap']
): 'queued' | 'skipped' {
  return overlap === 'skip' && held.holds !== 'usage-limit' ? 'skipped' : 'queued';
}
