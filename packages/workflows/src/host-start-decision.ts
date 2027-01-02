/**
 * What a host's drain does with its queued starts, decided in one place. The drain admits
 * from it, a new start of the host is ordered behind it, and the run-limit report reads its
 * reasons from it, so what is reported waiting is what the next drain would hold as of the
 * report's snapshot.
 */
import { checkoutKeys, holdCheckout, type CheckoutHolders } from './checkout-keys';
import { itemHoldKey } from './item-hold';
import {
  type ItemsLimitedStart,
  type QueuedStart,
  type ResourceSlotOccupancy,
  type RunHeldStart,
  type UsageLimitedStart,
} from './resource-start-store';
import type { UsageLimit } from './provider-usage-limits';
import { observesItemRecorded } from './schemas/item-role';
import type { ItemsLimit } from './schemas/items-limit';
import { readAdmissionCheckoutGuard } from './schemas/prepared-launch';
import type { CountedRunLimit } from './schemas/run-limit';
import { decideStart, slotOccupants } from './start-admission';
import { validQueuedStarts } from './start-queue';

/**
 * One queued start of the host and what its drain does with it: admit it, or hold it, for
 * a provider's usage limit (`usage-limit`, with the limit that holds it), or for runs (`run`,
 * with what they hold: its resource, a checkout, its item or the run limit's places), or for the
 * items limit of its resource (`items-limit`, with the newest run of each item that counts). A start
 * this walk admitted is among those runs.
 */
export type HostStartVerdict = { start: QueuedStart; resource: string } & (
  | { verdict: 'admit' }
  | ({ verdict: 'held' } & HeldBy)
);

type HeldBy =
  | ({ by: 'run' } & Pick<RunHeldStart, 'holds' | 'runs'>)
  | { by: 'usage-limit'; usageLimit: UsageLimit }
  | { by: 'items-limit'; itemsLimit: ItemsLimit; runs: readonly string[] };

/** One host's drain of its queued requests on one resource (`drainResourceStarts`). */
export interface HostQueueDrain {
  resource: string;
  hostId: string;
  /**
   * The requests the drain may admit; absent for all. Any other keeps its place and is passed
   * over, as one whose checkout is held.
   */
  only?: ReadonlySet<string>;
}

/** One resource as the walk leaves it: its admitted starts hold a unit and their checkouts. */
interface SlotState {
  slot: ResourceSlotOccupancy;
  holders: { id: string }[];
  held: Map<string, CheckoutHolders>;
  foreign: Map<string, CheckoutHolders>;
  /** With an items limit, the items in work, those this walk admitted among them. */
  inWork?: { limit: number; items: Map<string, string> };
}

/**
 * Walk `hostId`'s queued starts in its queue order (`order`, the host's request ids in that
 * order) across every resource it queues on, and decide each as a drain would
 * (`decideStart`). An admitted start takes a unit of its resource's capacity, a place in
 * `runLimit` (absent without a limit), its item, which then counts as in work, and its checkout: on its own resource, and as
 * a foreign holder on every other, as the stores read an admitted run's row afterwards. A start
 * whose checkout or item a live run or an earlier admit holds keeps its place and is passed
 * over. A start that is not a valid queued start of the host on one of `slots` is left out,
 * as a drain leaves it.
 */
export function decideHostStarts(input: {
  hostId: string;
  slots: ReadonlyMap<string, ResourceSlotOccupancy>;
  order: readonly string[];
  runLimit?: CountedRunLimit;
}): HostStartVerdict[] {
  const states = new Map<string, SlotState>();
  const queued = new Map<
    string,
    { entry: { start: QueuedStart; resource: string }; state: SlotState }
  >();
  const heldItems = new Map<string, string>();
  for (const [resource, slot] of input.slots) {
    const state = slotState(slot);
    states.set(resource, state);
    for (const [key, holder] of slot.heldItems) heldItems.set(key, holder);
    for (const start of validQueuedStarts(slot))
      if (start.hostId === input.hostId)
        queued.set(start.id, { entry: { start, resource }, state });
  }
  // An admitted start is a run tree of its own.
  let runLimit = input.runLimit;
  const verdicts: HostStartVerdict[] = [];
  for (const id of input.order) {
    const found = queued.get(id);
    if (found === undefined) continue;
    const { entry, state } = found;
    const held = heldBy(state, heldItems, entry.start, runLimit);
    if (held) {
      verdicts.push({ ...entry, verdict: 'held', ...held });
      continue;
    }
    if (runLimit) runLimit = { ...runLimit, trees: [...runLimit.trees, id] };
    admit(states, heldItems, entry);
    verdicts.push({ ...entry, verdict: 'admit' });
  }
  return verdicts;
}

/** A resource before the walk, copied so that an admit changes only the walk's own state. */
function slotState(slot: ResourceSlotOccupancy): SlotState {
  const { itemsInWork } = slot;
  return {
    slot,
    holders: [...slot.holders],
    held: new Map(slot.heldCheckouts),
    foreign: new Map(slot.foreignHeldCheckouts),
    inWork: itemsInWork && { limit: itemsInWork.limit, items: new Map(itemsInWork.items) },
  };
}

/** What holds a queued start (`decideStart`) as the walk has left its resource and the items. */
function heldBy(
  state: SlotState,
  heldItems: ReadonlyMap<string, string>,
  start: QueuedStart,
  runLimit: CountedRunLimit | undefined
): HeldBy | null {
  const slot = {
    ...state.slot,
    holders: state.holders,
    heldCheckouts: state.held,
    foreignHeldCheckouts: state.foreign,
    itemsInWork: state.inWork,
    heldItems,
  };
  const blocker = decideStart({
    resource: {
      slot,
      launch: start.launch,
      hostId: start.hostId,
      itemId: start.itemId,
      rank: start.rank,
      queued: true,
    },
    runLimit,
  });
  if (!blocker) return null;
  if (blocker.holds === 'usage-limit') return { by: 'usage-limit', usageLimit: blocker.usageLimit };
  if (blocker.holds === 'items-limit') {
    const { itemsLimit, runs } = blocker;
    return { by: 'items-limit', itemsLimit, runs };
  }
  if (blocker.holds === 'run-limit') return { by: 'run', holds: 'run-limit', runs: blocker.trees };
  const { holds, id } = blocker;
  return {
    by: 'run',
    holds,
    runs: holds === 'slot' ? slotOccupants(slot).map(run => run.id) : [id],
  };
}

/**
 * Record what an admitted start holds: the checkout keys its run row gives a store's next
 * read (its launch checkout, its recorded working path and their registered aliases), local
 * on its own resource and foreign on the others, its item, and the item's place under its
 * resource's items limit, which an item with priority takes above the limit too.
 */
function admit(
  states: ReadonlyMap<string, SlotState>,
  heldItems: Map<string, string>,
  { start, resource }: { start: QueuedStart; resource: string }
): void {
  // A queued start reaches the walk only when its declaration reads (`validQueuedStarts`).
  const mayMutate = readAdmissionCheckoutGuard(start.launch);
  for (const [name, state] of states) {
    const keys = checkoutKeys(
      start.launch,
      start.launch.run.working_path,
      state.slot.reusableCheckouts
    );
    const held = name === resource ? state.held : state.foreign;
    holdCheckout(held, keys, { id: start.id, mayMutate });
    if (name !== resource) continue;
    state.holders.push({ id: start.id });
    if (start.itemId !== null && !observesItemRecorded(start.launch.run.metadata))
      state.inWork?.items.set(start.itemId, start.id);
  }
  if (start.itemId !== null)
    heldItems.set(itemHoldKey(start.launch.run.workflow_name, start.itemId), start.id);
}

/**
 * What a drain by `hostId` on one resource does with its queued starts, with no run limit:
 * `decideHostStarts` for that resource alone, in its queue order. A request of another host is
 * passed over: it waits only for its own host's drain and blocks no other host (see
 * `decideStart`). `resource` names the resource on the verdicts.
 */
export function drainDecision(
  slot: ResourceSlotOccupancy,
  hostId: string,
  resource = '',
  only?: HostQueueDrain['only']
): HostStartVerdict[] {
  return decideHostStarts({
    hostId,
    slots: new Map([[resource, slot]]),
    order: slot.queue.map(start => start.id).filter(id => only?.has(id) ?? true),
  });
}

/** The queued requests a drain by `hostId` admits now on one resource (`drainDecision`), in order. */
export function drainableStarts(
  slot: ResourceSlotOccupancy,
  hostId: string,
  only?: HostQueueDrain['only']
): QueuedStart[] {
  return admittedStarts(drainDecision(slot, hostId, '', only));
}

/** The starts `verdicts` admit, in their order. */
export function admittedStarts(verdicts: readonly HostStartVerdict[]): QueuedStart[] {
  return verdicts.flatMap(verdict => (verdict.verdict === 'admit' ? [verdict.start] : []));
}

/**
 * The starts `verdicts` hold for runs, each with what those hold and which runs they are: for the
 * items limit, the newest run of each item that counts.
 */
export function runHeldStarts(verdicts: readonly HostStartVerdict[]): RunHeldStart[] {
  return verdicts.flatMap(verdict =>
    verdict.verdict === 'held' && verdict.by !== 'usage-limit'
      ? [
          {
            requestId: verdict.start.id,
            resource: verdict.resource,
            holds: verdict.by === 'items-limit' ? verdict.by : verdict.holds,
            runs: verdict.runs,
          },
        ]
      : []
  );
}

/** The starts `verdicts` hold for the items limit of their resource, each with that limit. */
export function itemsLimitedStarts(verdicts: readonly HostStartVerdict[]): ItemsLimitedStart[] {
  return verdicts.flatMap(({ start, resource, ...verdict }) =>
    verdict.verdict === 'held' && verdict.by === 'items-limit'
      ? [{ requestId: start.id, resource, ...verdict.itemsLimit }]
      : []
  );
}

/**
 * The starts `verdicts` hold for a provider's usage limit, each with that limit: what a report
 * of usage-limited starts lists, as the next drain decides them. The store adds `queuedAt`.
 */
export function usageLimitedStarts(
  verdicts: readonly HostStartVerdict[]
): Omit<UsageLimitedStart, 'queuedAt'>[] {
  return verdicts.flatMap(verdict =>
    verdict.verdict === 'held' && verdict.by === 'usage-limit'
      ? [
          {
            requestId: verdict.start.id,
            resource: verdict.resource,
            hostId: verdict.start.hostId,
            workflow: verdict.start.launch.run.workflow_name,
            codebaseId: verdict.start.launch.run.codebase_id,
            itemId: verdict.start.itemId,
            usageLimit: verdict.usageLimit,
          },
        ]
      : []
  );
}
