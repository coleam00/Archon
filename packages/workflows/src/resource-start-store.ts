import type { ItemStart } from './schemas/item-role';
import type { IHandOffStore } from './store/hand-off';
export type * from './store/hand-off';
import type {
  HeldItemStart,
  ItemNamingHeldStart,
  WithdrawnItemStart,
} from './schemas/item-held-start';
export type { HeldItemStart } from './schemas/item-held-start';
import { checkoutHolder, type CheckoutHolders, type ReusableCheckout } from './checkout-keys';
export {
  checkoutKeys,
  heldCheckouts,
  type CheckoutHolders,
  type ReusableCheckout,
} from './checkout-keys';
import { createLogger, type ProjectStorageIdentity } from '@archon/paths';
import { AdmissionMetadataError, readAdmissionCheckoutGuard } from './schemas/resource-start';
import { DEFAULT_RESOURCE_CAPACITY } from './schemas/resource-name';
import { readStartProviders } from './schemas/prepared-launch';
import { usageLimitHolder, type UsageLimits, type UsageLimit } from './provider-usage-limits';
import type { RunLimitState } from './schemas/run-limit';
import type { ResourceCapacitySource, ResourceSlotInspection } from './schemas/resource-slot';
export type { ResourceCapacitySource, ResourceSlotInspection } from './schemas/resource-slot';
import type { CheckoutHeld } from './schemas/checkout-held';
import type { BindingSource, StartRefusalReason, TriggerFileReport } from './schemas/run-metadata';
import type { FileSettingRefusal } from './schemas/pack-settings';
import type { BindingRefusal, RefusalCause } from './schemas/binding-refusal';
import type { z } from 'zod';
import type {
  AllowTarget,
  HeldStart,
  Hold,
  HoldAllow,
  Holds,
  HoldStart,
  HoldTarget,
  SetTarget,
} from './schemas/hold';
import type { AwaitingExecution, StartExecutorObservation } from './schemas/start-executor';
import type {
  ForgeRefusal,
  PreparedWorkflowLaunch,
  QueuedItemStart,
  ResourceStartBindingIntent,
  ResourceStartDisposition,
  ResourceStartIntent,
  SourceReceiptInput,
  SourceReceiptAcceptance,
  startBindingInspectionSchema,
  resourceStartRequestStatusSchema,
} from './schemas/resource-start';
import {
  answeredPauseContinuation,
  pendingWorkflowWaitDeadline,
  workflowWaitDue,
  readCapacityWait,
  type WorkflowItem,
  type WorkflowRun,
  type WorkflowRunStatus,
} from './schemas/workflow-run';
import type { ProcessOwner } from '@archon/paths/process-owner';
import type { WorkflowResource } from './schemas/resource-name';
import type { ResumeClaimCursor, ResumeRefusedState } from './store';
import { itemHolder } from './item-hold';
import type { StartLimitStanding } from './start-limit';
import type { IStartAcceptanceStore } from './schemas/start-acceptance';
import type { IStartGrantStore } from './schemas/start-grant';

export type { AwaitingExecution, StartExecutorObservation } from './schemas/start-executor';

export class SourceReceiptDigestConflictError extends Error {}

export interface PreparedBindingInput {
  receiptId: string;
  bindingId: string;
  launch: PreparedWorkflowLaunch;
  resource?: WorkflowResource;
}

/**
 * The start a prepared binding asks admission for. The run holds its workflow's declared
 * resource in place of the binding's, so a binding start and a hand start of that workflow
 * count against one slot. Its capacity is the binding's, else the workflow's, else none; the
 * install config's number still wins at admission.
 */
export function preparedBindingStart(
  binding: ResourceStartBindingIntent,
  { receiptId, bindingId, launch, resource }: PreparedBindingInput
): ResourceStartIntent {
  return {
    resource: resource?.name ?? binding.resource,
    capacity: binding.capacity ?? resource?.capacity,
    hostId: binding.hostId,
    overlap: binding.overlap,
    launch,
    receipt: { receiptId, bindingId },
  };
}

/**
 * What a slot records as its capacity after a start: the capacity the start declares, or
 * what the slot already recorded, or the default for a new slot. A declared capacity
 * replaces the recorded one, so changing it takes effect at the next admission. A hand start
 * is checked against this number too, but records nothing (`admitPendingRun`).
 */
export function recordedResourceCapacity(
  recorded: number | undefined,
  declared: number | undefined
): number {
  return declared ?? recorded ?? DEFAULT_RESOURCE_CAPACITY;
}

/**
 * The limit admission applies to a slot, and where it comes from: the install config's
 * number (`installed`) wins over the capacity the slot recorded or the start declared. Every
 * admission and every read that reports a limit decides it here.
 */
export function admissionCapacity(
  installed: number | undefined,
  recorded: number
): { limit: number; source: ResourceCapacitySource } {
  return installed === undefined
    ? { limit: recorded, source: 'start' }
    : { limit: installed, source: 'install_config' };
}

/**
 * The install's own number for a resource (`concurrency.resources.<resource>`), read at
 * every admission. It wins over the slot's recorded capacity; `undefined` leaves that.
 */
export type ResourceCapacityOverride = (resource: string) => Promise<number | undefined>;

/**
 * The host ID recorded on the admitted request of a start no binding made (a direct
 * `archon workflow run`, chat or API start). No host drains it: it is admitted at once
 * or not recorded at all.
 */
export const DIRECT_START_HOST_ID = 'direct-start';

export type StartBindingInspection = z.infer<typeof startBindingInspectionSchema> & {
  requestStatus: ResourceStartRequestInspection['status'] | null;
  disposition: ResourceStartDisposition | null;
  /** The start was withdrawn before it ran (`startWithdrawn`). */
  withdrawn: boolean;
  /** Why a `rejected` binding was refused, as its row records it (`bindingRefusalSchema`). */
  refusal?: BindingRefusal;
  /** The receipt that retried this binding's refusal (`trigger retry`), or null. Not stored. */
  retriedBy: string | null;
};

/**
 * Whether a binding's start was withdrawn: before it was prepared, which only the binding
 * records (`withdrawnAt`), or once queued, which its request does.
 */
export function startWithdrawn(binding: {
  withdrawnAt: unknown;
  requestStatus: StartBindingInspection['requestStatus'];
}): boolean {
  return binding.withdrawnAt != null || binding.requestStatus === 'withdrawn';
}

export interface StartReceiptInspection {
  id: string;
  sourceInstanceId: string;
  deliveryId: string | null;
  contentDigest: string;
  receivedAt: string;
  occurredAt: string | null;
  sourceActor: SourceReceiptInput['sourceActor'];
  itemKey: string | null;
  /** The refused receipt this one retries (`archon trigger retry`), or null. */
  retries: string | null;
  /** The file `archon trigger fire --binding` fired for this receipt, or null. */
  firedSource: BindingSource | null;
  outcome: SourceReceiptAcceptance['outcome'];
  reason: string | null;
  bindings: StartBindingInspection[];
  /** Bindings that do not read, never prepared or run; `error` is text, as inspect prints JSON. */
  damagedBindings: { bindingId: string; error: string }[];
}

export interface ResourceStartRequestInspection {
  id: string;
  resource: string;
  hostId: string;
  overlap: ResourceStartIntent['overlap'];
  status: z.infer<typeof resourceStartRequestStatusSchema>;
  runStatus: WorkflowRunStatus | null;
  blocker: Extract<ResourceStartDisposition, { status: 'queued' }>['blocker'] | null;
  blockerRunStatus: WorkflowRunStatus | null;
  launch: PreparedWorkflowLaunch;
}

/**
 * A refused (`skipped`) start request as the item read lists it, with the run it recorded
 * as its blocker. It reads no joined run status and parses no full launch: a row this
 * binary cannot read in full must not fail the read of the item. `workflow` is null when
 * the stored launch does not read.
 */
export interface SkippedItemStart {
  requestId: string;
  workflow: string | null;
  resource: string;
  blockerRunId: string | null;
}

/** A start on an item withdrawn before it ran; `workflow` is null when its launch does not read. */
export type { WithdrawnItemStart } from './schemas/item-held-start';

/**
 * What `withdrawQueuedResourceStart` did: the launch the withdrawn request held (null when its
 * stored launch does not read), or the status of a request that was not queued.
 */
export type QueuedWithdrawal =
  | { launch: PreparedWorkflowLaunch | null }
  | { status: ResourceStartRequestInspection['status'] };

export type { HeldStart } from './schemas/hold';

/**
 * A binding start refused for a stored reason (`refusal`) and listed on its own item: no run
 * caused it (a fire, a schedule, a webhook or a label made it), or a run did (`causedBy`): on
 * another item, or on this one when its stop no longer shows it or the binding cannot start;
 * one on no item (`itemKey` null) is listed as its binding's newest start. Its `codebase` is the
 * project its checkout is registered as or, when that no longer resolves or was never
 * recorded, the project of the run that caused it; `item` is the item its key names there.
 */
export interface RefusedStart {
  receiptId: string;
  bindingId: string;
  hostId: string | null;
  workflow: string | null;
  itemKey: string | null;
  refusal: BindingRefusal;
  refusedAt: string;
  causedBy: RefusalCause | null;
  /** The run the start restarts, when it is `archon workflow restart`'s (`startCause`), or null. */
  restartOf: string | null;
  /** `archon trigger retry` can start it again: it recorded its start (`refusedStartRetryable`). */
  retryable: boolean;
  codebase: (ProjectStorageIdentity & { id: string }) | null;
  item: WorkflowItem | null;
}

/**
 * A binding preparation a process claimed and has not finished: the binding is `preparing`.
 * `preparer` is the process that claimed it, or null when an older binary claimed it or the
 * record does not read; only with it can a reader prove the preparer gone. `codebase` is the
 * project its checkout is registered as, and `item` the item it starts on once that exists.
 */
export interface PreparingStart {
  receiptId: string;
  bindingId: string;
  hostId: string | null;
  ownerId: string;
  preparer: ProcessOwner | null;
  workflow: string | null;
  itemKey: string | null;
  codebase: (ProjectStorageIdentity & { id: string }) | null;
  item: WorkflowItem | null;
  claimedAt: string;
}

/**
 * A queued start that a provider's usage limit holds now, as the next drain of its host
 * decides it (`decideHostStarts`), with that limit. `queuedAt` is null where the store records
 * no time.
 */
export interface UsageLimitedStart {
  requestId: string;
  resource: string;
  hostId: string;
  workflow: string;
  /** The codebase its launch runs in: the start's project when it names no item. */
  codebaseId: string;
  itemId: string | null;
  queuedAt: string | null;
  usageLimit: UsageLimit;
}

/** A queued request whose stored launch does not read, and what it holds behind it. */
export interface UnreadableQueuedStart {
  requestId: string;
  resource: string;
  hostId: string;
  itemId: string | null;
  queuedAt: string;
  /** How many requests are queued behind it on its resource and host. */
  behind: number;
}

/** A queued request on a host outside the set a reader drains (`listQueuedStartsOffHosts`). */
export interface OffHostQueuedStart {
  requestId: string;
  resource: string;
  hostId: string;
  itemId: string | null;
  /** Null in a store that records no time a request was queued. */
  queuedAt: string | null;
  /** The run it was queued behind, when a run held it; null when a request did. */
  blockerRunId: string | null;
}

/** A host whose latest drain failed (`recordHostDrain`): why, and since when it fails. */
export interface FailedHostDrain {
  hostId: string;
  cause: string;
  failedAt: string;
}

/**
 * A queued start its drain put back to preparation instead of admitting, as
 * `returnQueuedStartToPreparation` does: the worktree its branch names was promised to another
 * start while it waited. The caller releases the source `launch` captured.
 */
export interface ReturnedQueuedStart {
  status: 'returned';
  requestId: string;
  launch: PreparedWorkflowLaunch;
}

/** A binding preparation holds turned back (`keepingHolds`): the binding is pending again. */
export interface HeldPreparation {
  status: 'held';
  holds: Hold[];
}

/** What `withdrawHold` removed: the scope's hold with the allows that excepted it, its allows, or nothing. */
export type HoldWithdrawal =
  | { withdrawn: 'hold'; hold: Hold; allows: HoldAllow[] }
  | { withdrawn: 'allow'; allows: HoldAllow[] }
  | { withdrawn: null };

/**
 * A binding start admission refused at its binding's start limit on the item (`limit`), or
 * because a limited start names no item to count on. The binding is `rejected` with
 * `reason`; no request or run is written for it.
 */
export interface RefusedPreparation {
  status: 'refused';
  reason: string;
}

/**
 * The start limits on one item: each limit a start request on it counted under or raised,
 * with where it stands (`startLimitStanding`), and for each request that counted under a
 * limit, that limit's name by request id, which is the run id of its run.
 */
export interface ItemStartLimits {
  limits: StartLimitStanding[];
  countedUnder: Record<string, string>;
}

/**
 * What this process observes of a pending admitted start's executor. Null when the run is
 * no longer pending by the time it looks, so the start no longer awaits execution.
 */
export interface StartExecutorObserver {
  observe(run: WorkflowRun): Promise<StartExecutorObservation | null>;
}

/**
 * The start `request` holds when it is admitted but its run has not begun: no executor has
 * claimed it. Normally that lasts while the executor boots and prepares. If the process
 * that admitted it died before it handed the start over, or the executor died before its
 * claim, it stays so until an operator runs it once with
 * `archon trigger execute <requestId> --host <hostId>`; the observer tells the two apart
 * where it can prove which (`StartExecutorState`). Without an observer the state is `unknown`,
 * never `unowned`: a reader that cannot look never reports the executor absent. A hand
 * start's request is claimed by the process that made it, so it is never this.
 */
export async function awaitingExecution(
  request: Pick<ResourceStartRequestInspection, 'id' | 'hostId' | 'status' | 'runStatus'> | null,
  run: WorkflowRun,
  observer: StartExecutorObserver | undefined
): Promise<AwaitingExecution | null> {
  if (
    request?.status !== 'admitted' ||
    request.runStatus !== 'pending' ||
    request.hostId === DIRECT_START_HOST_ID
  )
    return null;
  const waiting = { requestId: request.id, hostId: request.hostId };
  if (observer === undefined) return { ...waiting, state: 'unknown', executor: null };
  const observed = await observer.observe(run);
  return observed === null ? null : { ...waiting, ...observed };
}

export function validateStartReceiptLimit(limit = 50): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error('Receipt limit must be an integer from 1 to 1000.');
  return limit;
}

// The receipt schema accepts UTC datetimes with optional seconds and arbitrary
// fractional precision; Date.parse would discard precision below milliseconds.
function receiptTimeKey(receivedAt: string): string {
  const dot = receivedAt.indexOf('.');
  const seconds = receivedAt.slice(0, dot === -1 ? -1 : dot).padEnd(19, ':00');
  const fraction = dot === -1 ? '' : receivedAt.slice(dot + 1, -1).replace(/0+$/, '');
  return `${seconds}.${fraction}`;
}

export function compareStartReceipts(
  a: Pick<SourceReceiptInput, 'id' | 'receivedAt'>,
  b: Pick<SourceReceiptInput, 'id' | 'receivedAt'>
): number {
  return (
    compareCodeUnits(receiptTimeKey(b.receivedAt), receiptTimeKey(a.receivedAt)) ||
    compareCodeUnits(b.id, a.id)
  );
}

/**
 * Ascending code-unit order, as SQLite's default BINARY collation sorts text. In-process
 * stores use it instead of localeCompare, whose result depends on the runtime's locale.
 * Postgres sorts by the database collation, so mixed-case values may order differently there.
 */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type ResourceBlocker = Extract<ResourceStartDisposition, { status: 'queued' }>['blocker'];
/**
 * A blocker with what it keeps from the start: its item, its turn in the queue, its checkout or
 * a slot. Told to a waiting hand start and never stored.
 */
export type StartBlocker = ResourceBlocker & { holds: 'item' | 'turn' | 'checkout' | 'slot' };

/**
 * A paused admitted run that gave back its slot and whose continuation was then refused
 * for capacity (`readCapacityWait`). It has not lost its admission, so it counts against
 * capacity like a holder and goes ahead of queued new starts; waiters keep the order of
 * their first refusal.
 */
export interface CapacityWaiter {
  id: string;
  since: string;
}

/**
 * The waiters among `candidates`, in the order they keep. A store passes its paused runs
 * that have an admitted request on the resource and no run holder there.
 */
export function capacityWaiters(
  candidates: Iterable<Pick<WorkflowRun, 'id' | 'status' | 'metadata'>>
): CapacityWaiter[] {
  const waiters: CapacityWaiter[] = [];
  for (const run of candidates) {
    const wait = run.status === 'paused' ? readCapacityWait(run.metadata) : undefined;
    if (wait) waiters.push({ id: run.id, since: wait.since });
  }
  return waiters.sort(compareCapacityWaiters);
}

export function compareCapacityWaiters(a: CapacityWaiter, b: CapacityWaiter): number {
  return compareCodeUnits(a.since, b.since) || compareCodeUnits(a.id, b.id);
}

/** A queued start request with what admission needs to decide it. */
export interface QueuedStart {
  id: string;
  hostId: string;
  launch: PreparedWorkflowLaunch;
  /** The item the start names; null for a start on no item. */
  itemId: string | null;
}

/**
 * What one resource slot holds, read inside the store's slot lock. Every store decides
 * admission, drain and resume from this through the functions below, so the rules agree.
 */
export interface ResourceSlotOccupancy {
  capacity: number;
  /** Live holders, oldest first. */
  holders: readonly { id: string }[];
  waiters: readonly CapacityWaiter[];
  /**
   * Valid prefix of queued start requests in queue order: starts on an item with priority
   * first, then ordinary ones, each group oldest first.
   */
  queue: readonly QueuedStart[];
  /** Damage at the next queue position prevents admitting successors. */
  queueError?: Error;
  /** Checkouts requiring local serialization, including holders not provably foreign. */
  heldCheckouts: ReadonlyMap<string, CheckoutHolders>;
  foreignHeldCheckouts: ReadonlyMap<string, CheckoutHolders>;
  /** Oldest foreign holder whose missing or corrupt launch and absent path hide its checkout. */
  unknownForeignCheckoutHolder?: string;
  reusableCheckouts: readonly ReusableCheckout[];
  /**
   * Every item a live run holds for its workflow, across all resources (`itemHolders`): two
   * starts of one workflow on one item can name different resources.
   */
  heldItems: ReadonlyMap<string, string>;
  /** Every item with priority, its own or through an item it is `part_of` (`hasPriority`). */
  priorityItems: ReadonlySet<string>;
  /**
   * The live usage limits across the install (`liveUsageLimits`), with the credential choices
   * read in the same transaction: a start that would spend a limited credential waits for its
   * reset (`usageLimitHolder`).
   */
  usageLimits: UsageLimits;
}

/** Whether a start on `itemId` queues ahead of ordinary starts: its item has priority. */
export function hasPriority(
  slot: Pick<ResourceSlotOccupancy, 'priorityItems'>,
  itemId: string | null
): boolean {
  return itemId !== null && slot.priorityItems.has(itemId);
}

/** The run that holds the start's item for its workflow, other than the start's own run. */
export function queuedItemHolder(
  held: ReadonlyMap<string, string>,
  start: Pick<QueuedStart, 'launch' | 'itemId'>
): string | undefined {
  return itemHolder(held, {
    runId: start.launch.run.id,
    workflow: start.launch.run.workflow_name,
    itemId: start.itemId,
  });
}

/**
 * The queued starts whose admission facts (checkout guard, providers) read; a corrupt one is
 * logged and passed over.
 */
export function validQueuedStarts(slot: ResourceSlotOccupancy): QueuedStart[] {
  return slot.queue.filter(start => {
    try {
      readAdmissionCheckoutGuard(start.launch);
      readStartProviders(start.launch);
      return true;
    } catch (error) {
      if (!(error instanceof AdmissionMetadataError)) throw error;
      // Keep the corrupt request inspectable and withdrawable, without letting it
      // stall valid work. Never infer an admission fact from malformed persisted data.
      createLogger('resource-start').error(
        { err: error, requestId: start.id },
        'resource_start.invalid_queued_admission_metadata'
      );
      return false;
    }
  });
}

/**
 * The queued requests that could run now, in queue order. A request whose checkout or item a
 * live run holds, or whose credential waits for a usage limit, keeps its place and is passed over
 * until that frees, so FIFO holds per checkout, per item and per limited credential, and the slot goes to
 * the next request that can run.
 */
export function runnableQueue(slot: ResourceSlotOccupancy): QueuedStart[] {
  return validQueuedStarts(slot).filter(
    start =>
      checkoutHolder(slot, start.launch) === undefined &&
      queuedItemHolder(slot.heldItems, start) === undefined &&
      usageLimitHolder(slot.usageLimits, start.launch) === undefined
  );
}

/**
 * What a refused resume leaves behind. A paused run that is ready to continue (its pause
 * answered, its wait due or signaled, or a continuation host's claim) becomes a capacity
 * waiter, from whichever surface resumed it: answering a gate resumes without a cursor. An
 * early resume of a pause that is not ready must not hold capacity for it.
 */
export function resumeRefusal(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  cursor: ResumeClaimCursor | undefined
): ResumeRefusedState {
  if (run.status !== 'paused') return 'failed';
  const wait = pendingWorkflowWaitDeadline(run);
  const ready =
    cursor !== undefined ||
    readCapacityWait(run.metadata) !== undefined ||
    answeredPauseContinuation(run) !== undefined ||
    (wait !== undefined && workflowWaitDue(wait, Date.now()));
  return ready ? 'waiting' : 'paused';
}

export type QueuedResourceStartInspection =
  | ResourceStartRequestInspection
  | { id: string; resource?: string; receiptId?: string; error: unknown };

/** A stored receipt, or one binding of it, that does not read. `receiptId` and `bindingId` are
 * unset only for a file-store receipt document whose own fields do not read. */
export interface DamagedStartReceipt {
  document: string;
  receiptId?: string;
  bindingId?: string;
  error: Error;
}

export type PendingStartBindingInspection = StartBindingInspection | DamagedStartReceipt;

export interface IResourceStartStore
  extends IHandOffStore,
    IStartGrantStore,
    IStartAcceptanceStore {
  /** Every hold and allow set. A store without holds reports none. */
  listHolds(): Promise<Holds>;
  /**
   * Hold the scope; a hold already set is kept as it was. Refused (`HoldRefusedError`) on a
   * scope an allow opens: withdraw the allow first. The hold's `setId` names the set in place,
   * for `withdrawHold`'s `expected`.
   */
  setHold(input: {
    target: SetTarget;
    setBy: string;
    reason: string | null;
  }): Promise<{ hold: Hold; alreadySet: boolean }>;
  /**
   * The engine's hold on run `runId`, which ended or is ending without its host process trees
   * confirmed gone: its resource slots and checkout stay occupied, whatever its status, until
   * an operator withdraws it (`withdrawHold({ scope: 'run', runId })`). Set before the run's
   * terminal write, so no admission sees the run ended and unheld. A hold already set on the
   * run is kept as it was. Every store keeps run holds, the file store too.
   */
  setRunHold(runId: string, reason: string): Promise<Hold>;
  /**
   * Except the scope from every broader hold that keeps it now, one allow per hold. Refused
   * (`HoldRefusedError`) when the scope is held itself, or no broader hold keeps it.
   */
  allowHold(input: {
    target: AllowTarget;
    setBy: string;
    reason: string | null;
  }): Promise<{ allows: HoldAllow[]; alreadySet: boolean }>;
  /**
   * Remove what the scope has set: its hold, with the allows that except it, or its allows.
   * With `expected`, only the scope's hold, and only while it is the set whose `setId` is
   * `expected.setId`; otherwise nothing is withdrawn (`withdrawn: null`). A caller that set a hold
   * withdraws it this way, so a hold set again by someone else in between is kept.
   */
  withdrawHold(target: HoldTarget, expected?: { setId: string }): Promise<HoldWithdrawal>;
  /** The holds that keep a new start in its project on its item now (`keepingHolds`). */
  holdsKeeping(start: HoldStart): Promise<Hold[]>;
  /** Every start waiting to start: unprepared bindings, then queued requests, with what holds each. */
  listHeldStarts(): Promise<HeldStart[]>;
  /** The unprepared binding starts on item `itemId`. A store without items returns none. */
  listHeldItemStarts(itemId: string): Promise<HeldItemStart[]>;
  /**
   * The unprepared binding starts that name an item, across the install, each with the item it
   * names, so a read of many items reads them once; one whose checkout matches several
   * projects is listed unplaced, never left out. A store without items returns none.
   */
  listAllHeldItemStarts(): Promise<ItemNamingHeldStart[]>;
  /** Every start on item `itemId` with no run yet (`ItemStart`). Itemless stores: none. */
  listItemStarts(itemId: string): Promise<ItemStart[]>;
  /** Every binding a process is preparing now. A store that records no preparer returns none. */
  listPreparingStarts(): Promise<PreparingStart[]>;
  /**
   * The refused starts listed on their own item (`RefusedStart`) that still stop it, as the SQL
   * store's `refusalStanding` decides. One a run on its own item caused is that run's stop
   * while the run is the item's newest step, unless the binding itself cannot start. A store
   * without items has none.
   */
  listRefusedStarts(): Promise<RefusedStart[]>;
  /**
   * The install's run limit (`concurrency.runs`), how many run trees count against it now and
   * the queued starts only it holds (`RunLimitState`); null when none is set. A store without
   * the limit reports none.
   */
  getRunLimit(): Promise<RunLimitState | null>;
  admitResourceStart(intent: ResourceStartIntent): Promise<ResourceStartDisposition>;
  /**
   * Admit an existing pending run that no binding started onto `resource` now, or return
   * what blocks it. `capacity` is the number this start declares, if any: the start is checked
   * against it, or without one against the slot's recorded number; it is never recorded, and
   * the install config's number wins over both. A refusal records nothing,
   * so the caller waits by trying again and never holds a queue position a dead process
   * could strand. A run that already has an admitted request holds its slot: the result
   * is `null` and nothing changes.
   */
  admitPendingRun(input: {
    resource: string;
    capacity?: number;
    launch: PreparedWorkflowLaunch;
  }): Promise<StartBlocker | null>;
  /**
   * Whether `admitPendingRun` would certainly find `resource` full now. A read that may be stale
   * and never admits, so a waiting start takes no write lock between tries; core's implementation
   * states the ordering it gives. False for a run no longer pending, so the next try sees a
   * cancel; a store with no write lock to spare always answers false.
   */
  pendingRunSlotFull(input: {
    resource: string;
    capacity?: number;
    runId: string;
  }): Promise<boolean>;
  drainResourceStarts(options: {
    resource: string;
    hostId: string;
  }): Promise<(ResourceStartDisposition | ReturnedQueuedStart)[]>;
  /**
   * Whether this source already holds a receipt for the delivery. Only a gate for checks that
   * belong to a first acceptance; `acceptStartReceipt` still decides replay versus conflict.
   */
  hasStartReceiptForDelivery(sourceInstanceId: string, deliveryId: string): Promise<boolean>;
  getStartReceipt(id: string): Promise<StartReceiptInspection | null>;
  listStartReceipts(
    limit?: number
  ): Promise<
    Pick<
      StartReceiptInspection,
      'id' | 'sourceInstanceId' | 'deliveryId' | 'itemKey' | 'outcome' | 'reason' | 'receivedAt'
    >[]
  >;
  /**
   * Damaged receipts are reported as entries beside the bindings; `limit` counts bindings only.
   * `receiptIds` selects only those receipts' bindings, before the limit applies, and only the
   * damage the store can tie to one of them: a caller never loses its starts behind a backlog.
   */
  listPendingStartBindings(options: {
    hostId: string;
    limit?: number;
    receiptIds?: readonly string[];
  }): Promise<PendingStartBindingInspection[]>;
  getResourceStartRequest(id: string): Promise<ResourceStartRequestInspection | null>;
  /**
   * The start requests on item `itemId` that were refused (`skipped`), oldest first. A
   * store without items returns none.
   */
  listSkippedItemStarts(itemId: string): Promise<SkippedItemStart[]>;
  listQueuedResourceStartsForHost(hostId: string): Promise<QueuedResourceStartInspection[]>;
  /**
   * Every resource slot (or those `resources` names that have one), sorted by name: the limit
   * admission applies (`admissionCapacity`), its live run holders and the queued starts a drain
   * considers (a start a hold keeps is left out), as admission reads them. Provider slots are left out; `ai capacity` reports those. A read:
   * it takes no writer lock and releases nothing.
   */
  listResourceSlots(options?: { resources?: readonly string[] }): Promise<ResourceSlotInspection[]>;
  /** The start limits on item `itemId`. A store without items reports none. */
  readItemStartLimits(itemId: string): Promise<ItemStartLimits>;
  /** The starts on item `itemId` whose status is `queued`, in queue order. */
  listQueuedItemStarts(itemId: string): Promise<QueuedItemStart[]>;
  /**
   * Withdraw a queued request (`QueuedWithdrawal`). One whose stored launch does not read is
   * withdrawn all the same, so it no longer holds the queue behind it. Null when no request
   * has the id.
   */
  withdrawQueuedResourceStart(id: string): Promise<QueuedWithdrawal | null>;
  /**
   * Withdraw a binding's start nobody has prepared, compared and set in one write: false when
   * it is not claimable, because a process is preparing it, it was prepared or it ended.
   */
  withdrawUnpreparedStart(input: { receiptId: string; bindingId: string }): Promise<boolean>;
  /**
   * The starts on item `itemId` that were withdrawn, unprepared or queued, oldest first. A
   * store without items returns none.
   */
  listWithdrawnItemStarts(itemId: string): Promise<WithdrawnItemStart[]>;
  /**
   * Every queued start a provider's usage limit holds now (`UsageLimitedStart`), as the next
   * drain decides it: none while the install hold is set, since the drain admits nothing then.
   * In no particular order.
   */
  listUsageLimitedStarts(): Promise<UsageLimitedStart[]>;
  /**
   * The queued requests whose stored launch does not read, oldest first. Admission keeps
   * queue order, so each holds every request queued behind it on its resource and host until
   * it is withdrawn. A store that parses every request when it reads it has none.
   */
  listUnreadableQueuedStarts(): Promise<UnreadableQueuedStart[]>;
  /**
   * The queued requests on a host not in `hostIds`, in queue order: only a drain of its own
   * host admits each. A store with no queue has none.
   */
  listQueuedStartsOffHosts(hostIds: readonly string[]): Promise<OffHostQueuedStart[]>;
  /**
   * Record how host `hostId`'s latest drain ended: `failure`, or null for a success, which
   * clears a recorded failure and otherwise writes nothing. A repeated failure keeps its time.
   */
  recordHostDrain(input: { hostId: string; failure: { cause: string } | null }): Promise<void>;
  /** Every host whose latest recorded drain failed, in no particular order. */
  listFailedHostDrains(): Promise<FailedHostDrain[]>;
  claimStartBindingPreparation(input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
  }): Promise<boolean>;
  /**
   * Admit a prepared binding start. `resource` is the bound workflow's declaration; see
   * `preparedBindingStart` for what it changes. Under the install hold nothing is admitted
   * and the binding is pending again, so the withdrawal prepares it anew. A binding at its start
   * limit on the item is refused (`RefusedPreparation`) in the same transaction that would
   * admit it, so two starts cannot both take the last one.
   */
  completeStartBindingPreparation(
    input: PreparedBindingInput & { ownerId: string }
  ): Promise<ResourceStartDisposition | HeldPreparation | RefusedPreparation | null>;
  failStartBindingPreparation(input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
    error: string;
    /** A refusal for the pack's forge needs, with the failures it names. */
    forgeRefusal?: ForgeRefusal;
    /**
     * Why a rejected start was refused. The SQL store records it in the same write on the stop
     * of the run that caused it, when that stop shows refusals (`refusalStopRun`).
     */
    refusal?: StartRefusalReason;
    /** The setting a `file_setting_missing` refusal is about, recorded with it on the binding and the stop. */
    fileSetting?: FileSettingRefusal;
    /** Who held the checkout of a `checkout_refused` start, recorded with it on the binding. */
    checkoutHeld?: CheckoutHeld;
    /** The binding's file, why it cannot start and the fix, recorded on the binding and the stop. */
    binding?: TriggerFileReport;
    /** What failed, for a refusal at a bare preparation stage: the error's text, credentials masked. */
    problem?: string;
    /** The required inputs an `inputs_missing` refusal had no value for. */
    inputs?: string[];
  }): Promise<boolean>;
  resetStartBindingPreparation(input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
  }): Promise<boolean>;
  /**
   * Replace the intent of a binding this owner is preparing, with the fields stored beside
   * it (its revision, host, item key, start limit and event inputs); the recorded checkout
   * hand-off is kept. False when the owner no longer prepares it. Preparation then reads
   * the new intent, and so does admission.
   */
  replaceStartBindingIntent(input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
    intent: ResourceStartBindingIntent;
  }): Promise<boolean>;
  /**
   * Take a queued request of this receipt's binding, readable or not, out of its queue and put
   * the binding back to pending, in one write under admission, to prepare again. The request is
   * kept as withdrawn, no longer one of the binding's requests. Returns the launch it held,
   * whose captured source the caller releases, or null when the request is no longer queued
   * (another process admitted or withdrew it) or its launch does not read.
   */
  returnQueuedStartToPreparation(input: {
    requestId: string;
    receiptId: string;
    bindingId: string;
  }): Promise<PreparedWorkflowLaunch | null>;
}
