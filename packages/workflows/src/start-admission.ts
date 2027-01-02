/**
 * The one decision whether a start may run now. A store reads the facts under its locks and
 * asks `decideStart`, so the order of what holds a start is written only here:
 *
 * holds → item → items limit → request of the same host ahead in queue order → checkout → resource
 * → usage limit → run limit
 *
 * The items limit comes before the queue: a start it holds could not run however empty the queue
 * and the slot are, and says so rather than name what it happens to queue behind.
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
  type QueuedStart,
  type ResourceBlocker,
  type ResourceSlotOccupancy,
  type StartBlocker,
} from './resource-start-store';
import {
  itemsLimitHolder,
  queuedItemHolder,
  runnableQueue,
  type HeldByItemsLimit,
} from './start-queue';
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
  /** The rank the start has or would queue with (`QueuedStart.rank`). */
  rank: number;
  /**
   * A queued start decided in its host's queue order (`decideHostStarts`). The requests ahead
   * of it were decided before it and its guard was read with the queue, so it has no turn step.
   */
  queued?: true;
}

/**
 * The run limit as one start meets it. Absent when no limit is set or the start's tree already
 * counts. `ahead` lists the host's starts its own decision admits on other resources: they go
 * first, as a request of the host ahead of it does on the same resource. A config that cannot be
 * read is carried, and thrown only when the decision reaches the limit.
 */
export type RunLimitFact =
  | { unreadable: unknown }
  | (CountedRunLimit & { ahead?: readonly Pick<QueuedStart, 'id' | 'rank'>[] });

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
 * What holds a start, typed by the step that held it. Only `{ kind, id }` is ever stored
 * (`storedBlocker`).
 */
export type StartHeldBy =
  | { holds: 'hold'; by: readonly Hold[] }
  | StartBlocker
  | HeldByItemsLimit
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
  | Extract<StartHeldBy, { holds: 'items-limit' | 'usage-limit' | 'run-limit' }>;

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
  const held =
    itemStep(facts, start) ??
    // A new start only: a claim or a resume is work underway.
    (start && itemsLimitHolder(start.slot, start)) ??
    turnOrCheckout(facts, start) ??
    slotHolder(facts, start);
  if (held) return held;
  // A new start only: a resume or a claim already has its run, and keeps its place.
  const usageLimit = start && usageLimitHolder(start.slot.usageLimits, start.launch);
  if (usageLimit) return { holds: 'usage-limit', usageLimit };
  return facts.runLimit ? runLimitHold(facts.runLimit, start) : null;
}

/**
 * The item step. A live run of the same workflow on the start's item holds it whatever the
 * capacity or queue: one item is worked by one run of a workflow at a time.
 */
function itemStep(facts: StartFacts, start: ResourceFacts | undefined): StartBlocker | null {
  const item = facts.itemHolder ?? (start && queuedItemHolder(start.slot.heldItems, start));
  return item === undefined ? null : { kind: 'run', id: item, holds: 'item' };
}

/**
 * The turn and checkout steps. A queued request of the same host that could run and is ahead of it
 * in queue order goes first even when a slot is free: that host is acting now. Every queued request
 * is older than a new start, so one of its own rank or a lower one is ahead, and it passes the
 * rest. A request of another host waits only for that host to drain it, so it holds nothing here.
 */
function turnOrCheckout(facts: StartFacts, start: ResourceFacts | undefined): StartBlocker | null {
  if (start && !start.queued) {
    const { slot, hostId } = start;
    const ahead = runnableQueue(slot).find(
      other => other.hostId === hostId && other.rank <= start.rank
    );
    if (ahead) return { kind: 'request', id: ahead.id, holds: 'turn' };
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
 * held by the host's first start admitted on another resource that is ahead of it in queue order.
 */
function runLimitHold(fact: RunLimitFact, resource: ResourceFacts | undefined): StartHeldBy | null {
  if ('unreadable' in fact) throw fact.unreadable;
  const { limit, trees } = fact;
  const held = { holds: 'run-limit' as const, runLimit: { limit, live: trees.length }, trees };
  // A limit is at least 1, so a full one has an oldest tree.
  if (trees.length >= limit) return { ...held, blocker: { kind: 'run', id: trees[0] } };
  const first = fact.ahead?.find(start => !resource || start.rank <= resource.rank);
  return first ? { ...held, blocker: { kind: 'request', id: first.id } } : null;
}

/**
 * The blocker a queued or skipped request stores for `held`: the run or request that holds it,
 * for a usage limit the paused run that waits for it, for the items limit the newest run of the
 * oldest item that counts.
 * A full run limit names its oldest counted tree. A binding checks the holds before it asks, so
 * a hold never reaches a stored request.
 */
export function storedBlocker(held: StartHeldBy | null): ResourceBlocker | null {
  if (held === null) return null;
  if (held.holds === 'hold') throw new Error('A hold is not a stored blocker');
  if (held.holds === 'usage-limit') return { kind: 'run', id: held.usageLimit.runId };
  if (held.holds === 'items-limit') return { kind: 'run', id: held.runs[0] };
  return held.holds === 'run-limit' ? held.blocker : { kind: held.kind, id: held.id };
}

/**
 * What holds a binding's new start, as its request records it. `readRunLimit` is asked only when
 * nothing else holds the start, as the run limit decides only then.
 *
 * `decideStart` reports the items limit ahead of a taken checkout or slot, and `skip` must still
 * drop a start that overlaps a run. So under `skip` a start the items limit holds is decided again
 * as one on no item, which that limit passes and whose item step is already behind it, and what
 * drops it then is what holds it.
 */
export async function decideBindingStart(
  resource: ResourceFacts,
  overlap: ResourceStartIntent['overlap'],
  readRunLimit: () => Promise<RunLimitFact | undefined>
): Promise<StartHeldBy | null> {
  const decide = async (start: ResourceFacts): Promise<StartHeldBy | null> =>
    decideStart({ resource: start }) ??
    decideStart({ resource: start, runLimit: await readRunLimit() });
  const held = await decide(resource);
  if (overlap !== 'skip' || held?.holds !== 'items-limit') return held;
  const other = await decide({ ...resource, itemId: null });
  return other && heldRequestStatus(other, overlap) === 'skipped' ? other : held;
}

/**
 * The status a held binding start's request records under its binding's `overlap`. `skip`
 * refuses the start, with two exceptions. A provider's usage limit clears by
 * itself at a recorded reset, so the request queues in its place and the first drain after the
 * reset decides it again, rather than waiting for a fire that may not come. Nor does the items
 * limit skip it when nothing else would (`decideBindingStart`): the start overlaps no run, and an
 * order dropped for the work of other items would be lost.
 */
export function heldRequestStatus(
  held: StartHeldBy,
  overlap: ResourceStartIntent['overlap']
): 'queued' | 'skipped' {
  const waitsOut = held.holds === 'usage-limit' || held.holds === 'items-limit';
  return overlap === 'skip' && !waitsOut ? 'skipped' : 'queued';
}
