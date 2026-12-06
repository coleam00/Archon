import { requestingRun } from './schemas/resource-start';
import type { ItemStart } from './schemas/item-role';
import type { HeldItemStart, ItemNamingHeldStart } from './schemas/item-held-start';
export type { HeldItemStart } from './schemas/item-held-start';
import { workflowNoticeDataSchema, WORKFLOW_NOTICE_LIMITS } from './workflow-notice';
import { createLogger } from '@archon/paths';
import {
  ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
  AdmissionCheckoutGuardError,
  DEFAULT_RESOURCE_CAPACITY,
  readAdmissionCheckoutGuard,
} from './schemas/resource-start';
import type { RunLimitState } from './schemas/run-limit';
import type { StartRefusalReason } from './schemas/run-metadata';
import type { FileSettingRefusal } from './schemas/pack-settings';
import type { BindingRefusal } from './schemas/binding-refusal';
import type { z } from 'zod';
import type { AwaitingExecution, StartExecutorObservation } from './schemas/start-executor';
import type {
  ForgeRefusal,
  InstallHold,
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
  isContainerRun,
  type WorkflowItem,
  type WorkflowRun,
  type WorkflowRunStatus,
} from './schemas/workflow-run';
import type { ProcessOwner } from '@archon/paths/process-owner';
import type { WorkflowResource } from './schemas/resource-name';
import type { ResumeClaimCursor, ResumeRefusal } from './store';
import { itemHolder } from './item-hold';
import type { StartLimitStanding } from './start-limit';

export type { AwaitingExecution, StartExecutorObservation } from './schemas/start-executor';

export function skippedFireNotice(
  receipt: Pick<SourceReceiptInput, 'deliveryId' | 'sourceActor'>,
  binding: Pick<ResourceStartIntent, 'resource' | 'overlap'> & { bindingId: string },
  disposition: ResourceStartDisposition
) {
  const source = requestingRun(receipt.sourceActor);
  if (receipt.deliveryId === null || source === null || disposition.status !== 'skipped')
    return null;
  const label = (value: string): string => {
    const parts = Array.from(value, char =>
      /[\u0000-\u001f\u007f-\u009f]/u.test(char)
        ? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
        : char
    );
    const printable = parts.join('');
    const max = WORKFLOW_NOTICE_LIMITS.labelValueLength;
    if (printable.length <= max) return printable;
    let prefix = '';
    for (const part of parts) {
      if (prefix.length + part.length >= max) break;
      prefix += part;
    }
    return `${prefix}…`;
  };
  return {
    runId: source.runId,
    data: workflowNoticeDataSchema.parse({
      text: 'Trigger fire dropped, not queued (overlap=skip).',
      node: null,
      labels: {
        kind: 'trigger_fire_skipped',
        binding: label(binding.bindingId),
        resource: label(binding.resource),
        overlap: binding.overlap,
        blocker_kind: disposition.blocker.kind,
        blocker: label(disposition.blocker.id),
        delivery: label(receipt.deliveryId),
      },
    }),
  };
}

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
 * count against one slot. Its capacity is the binding's, else the workflow's, else 1; the
 * install config's number still wins at admission.
 */
export function preparedBindingStart(
  binding: ResourceStartBindingIntent,
  { receiptId, bindingId, launch, resource }: PreparedBindingInput
): ResourceStartIntent {
  return {
    resource: resource?.name ?? binding.resource,
    capacity: binding.capacity ?? resource?.capacity ?? DEFAULT_RESOURCE_CAPACITY,
    hostId: binding.hostId,
    overlap: binding.overlap,
    launch,
    receipt: { receiptId, bindingId },
  };
}

/**
 * What a slot records as its capacity after a start: the capacity the start declares, or
 * what the slot already recorded, or the default for a new slot. A declared capacity
 * replaces the recorded one, so changing it takes effect at the next admission.
 */
export function recordedResourceCapacity(
  recorded: number | undefined,
  declared: number | undefined
): number {
  return declared ?? recorded ?? DEFAULT_RESOURCE_CAPACITY;
}

/**
 * The install's own number for a resource (`concurrency.resources.<resource>`), read at
 * every admission. It wins over the slot's recorded capacity; `undefined` leaves that.
 */
export type ResourceCapacityOverride = (resource: string) => Promise<number | undefined>;

/**
 * The host ID recorded on the admitted request of a start no binding made (a direct
 * `archon workflow run`, chat or API start). No host drains it: it is admitted at once
 * or not recorded at all, except as a queued resume (`resumeLaunch`), which only its run's
 * continuation admits.
 */
export const DIRECT_START_HOST_ID = 'direct-start';

export type StartBindingInspection = z.infer<typeof startBindingInspectionSchema> & {
  requestStatus: ResourceStartRequestInspection['status'] | null;
  disposition: ResourceStartDisposition | null;
};

export interface StartReceiptInspection {
  id: string;
  sourceInstanceId: string;
  deliveryId: string | null;
  contentDigest: string;
  receivedAt: string;
  occurredAt: string | null;
  sourceActor: SourceReceiptInput['sourceActor'];
  itemKey: string | null;
  outcome: SourceReceiptAcceptance['outcome'];
  reason: string | null;
  bindings: StartBindingInspection[];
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

/**
 * A start the install hold keeps from admission, oldest first. `trigger` is a receipt
 * binding not yet prepared: its workflow source, project and item are resolved, and
 * admission or its `overlap` decides it, only after the lift. `queued` is a request that
 * was already waiting for capacity, its item or its checkout. `workflow`, `cwd` and
 * `itemKey` are null when the stored intent does not read.
 */
export type HeldStart =
  | {
      kind: 'trigger';
      receiptId: string;
      bindingId: string;
      hostId: string | null;
      workflow: string | null;
      cwd: string | null;
      itemKey: string | null;
      receivedAt: string;
    }
  | {
      kind: 'queued';
      requestId: string;
      hostId: string;
      resource: string;
      workflow: string | null;
      queuedAt: string;
    };

/**
 * A binding start refused for a stored reason (`refusal`) that no run caused: a fire, a
 * schedule, a webhook or a label made it. Its `codebase` is the project its checkout is
 * registered as, and `item` the item its key names there once that exists.
 */
export interface RefusedStart {
  receiptId: string;
  bindingId: string;
  hostId: string | null;
  workflow: string | null;
  itemKey: string;
  refusal: BindingRefusal;
  refusedAt: string;
  codebase: { id: string; name: string; default_cwd: string } | null;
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
  codebase: { id: string; name: string; default_cwd: string } | null;
  item: WorkflowItem | null;
  claimedAt: string;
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

/** A binding preparation the install hold turned back: the binding is pending again. */
export interface HeldPreparation {
  status: 'held';
  hold: InstallHold;
}

/**
 * A binding start admission refused at its binding's start limit on the item (`limit`), or
 * because a limited start names no item to count on. The binding is `rejected` with
 * `reason`; no request or run is written.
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
 * Where a failed run's resume runs, as admission reads it: in place at the checkout the run
 * recorded, with the checkout guard it started with. A failed run's resume is admitted as a
 * start of this launch (`resourceStartBlocker`), and a queued resume's request carries it,
 * so every admission read checks the directory the resume really runs in. It carries no
 * binding origin, so nothing turns the request back into a fresh binding start.
 */
export function resumeLaunch(
  stored: PreparedWorkflowLaunch,
  workingPath: string
): PreparedWorkflowLaunch {
  return {
    version: 2,
    run: {
      id: stored.run.id,
      workflow_name: stored.run.workflow_name,
      codebase_id: stored.run.codebase_id,
      user_message: '',
      metadata: { [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: readAdmissionCheckoutGuard(stored) },
      working_path: workingPath,
    },
    execution: {
      cwd: workingPath,
      conversationId: stored.execution.conversationId,
      isolation: { kind: 'in-place' },
    },
  };
}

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

function compareCapacityWaiters(a: CapacityWaiter, b: CapacityWaiter): number {
  return compareCodeUnits(a.since, b.since) || compareCodeUnits(a.id, b.id);
}

const checkoutPath = (path: string): string => JSON.stringify(['path', path]);
const checkoutBranch = (codebaseId: string, branch: string): string =>
  JSON.stringify(['branch', codebaseId, branch]);

/**
 * The checkout a launch locks, when admission can know it before execution starts: the
 * in-place path, or the reusable worktree an explicit branch names in its codebase. A
 * worktree lane without a branch gets a checkout of its own, so it never shares one.
 */
function launchCheckout(launch: PreparedWorkflowLaunch): string | undefined {
  const { cwd, isolation } = launch.execution;
  if (isolation.kind === 'in-place') return checkoutPath(cwd);
  return isolation.branch === undefined
    ? undefined
    : checkoutBranch(launch.run.codebase_id, isolation.branch);
}

export interface ReusableCheckout {
  codebaseId: string;
  branch: string;
  workingPath: string;
}

/** The checkout keys a run holds: its launch checkout, its working path, and their aliases. */
export function checkoutKeys(
  launch: PreparedWorkflowLaunch | undefined,
  workingPath: string | null | undefined,
  reusable: readonly ReusableCheckout[]
): Set<string> {
  const keys = new Set(
    [
      launch ? launchCheckout(launch) : undefined,
      workingPath ? checkoutPath(workingPath) : undefined,
    ].filter((key): key is string => key !== undefined)
  );
  for (const checkout of reusable)
    if (keys.has(checkoutBranch(checkout.codebaseId, checkout.branch)))
      keys.add(checkoutPath(checkout.workingPath));
  for (const checkout of reusable)
    if (keys.has(checkoutPath(checkout.workingPath)))
      keys.add(checkoutBranch(checkout.codebaseId, checkout.branch));
  return keys;
}

/**
 * Oldest-first holders contribute launch identities, paths and registered branch aliases. A
 * queued resume (`requestQueued`: its run waits for its own queued request) holds after every
 * other holder, so the check of its own request, which passes over its own run, still sees
 * the run working in that checkout.
 */
export function heldCheckouts(
  live: Iterable<{
    id: string;
    working_path?: string | null;
    launch?: PreparedWorkflowLaunch;
    requestQueued?: boolean;
  }>,
  reusable: readonly ReusableCheckout[] = []
): Map<string, string> {
  const held = new Map<string, string>();
  const runs = [...live];
  for (const run of [
    ...runs.filter(run => run.requestQueued !== true),
    ...runs.filter(run => run.requestQueued === true),
  ]) {
    for (const key of checkoutKeys(run.launch, run.working_path, reusable))
      if (!held.has(key)) held.set(key, run.id);
  }
  return held;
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
  heldCheckouts: ReadonlyMap<string, string>;
  foreignHeldCheckouts: ReadonlyMap<string, string>;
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

/** The run that holds the checkout `launch` locks, other than its own run. */
export function checkoutHolder(
  slot: Pick<
    ResourceSlotOccupancy,
    'heldCheckouts' | 'foreignHeldCheckouts' | 'unknownForeignCheckoutHolder'
  >,
  launch: PreparedWorkflowLaunch
): string | undefined {
  const checkout = launchCheckout(launch);
  if (checkout === undefined) return undefined;
  const holders = [
    slot.heldCheckouts.get(checkout),
    ...(readAdmissionCheckoutGuard(launch)
      ? [slot.foreignHeldCheckouts.get(checkout), slot.unknownForeignCheckoutHolder]
      : []),
  ];
  // A direct start's run row exists before its admission and holds its own checkout.
  return holders.find(holder => holder !== undefined && holder !== launch.run.id);
}

/** The queued starts whose admission guard reads; a corrupt one is logged and passed over. */
export function validQueuedStarts(slot: ResourceSlotOccupancy): QueuedStart[] {
  return slot.queue.filter(start => {
    try {
      readAdmissionCheckoutGuard(start.launch);
      return true;
    } catch (error) {
      if (!(error instanceof AdmissionCheckoutGuardError)) throw error;
      // Keep the corrupt request inspectable and withdrawable, without letting it
      // stall valid work. Never infer a guard value from malformed persisted data.
      createLogger('resource-start').error(
        { err: error, requestId: start.id },
        'resource_start.invalid_queued_guard'
      );
      return false;
    }
  });
}

/**
 * The queued requests that could run now, in queue order. A request whose checkout or item a
 * live run holds keeps its place and is passed over until that frees, so FIFO holds per
 * checkout and per item, and the slot goes to the next request that can run.
 */
function runnableQueue(slot: ResourceSlotOccupancy): QueuedStart[] {
  return validQueuedStarts(slot).filter(
    start =>
      checkoutHolder(slot, start.launch) === undefined &&
      queuedItemHolder(slot.heldItems, start) === undefined
  );
}

/**
 * What keeps a new start request for `launch`, made by `hostId`, from being admitted now.
 *
 * An older request of the same host that could run keeps FIFO even when a slot is free:
 * that host is acting now, and its own queue goes first. A new start is the newest of its
 * rank, so a start on an item with priority (`hasPriority`) is held only by an older priority
 * request, and passes ordinary ones. An older request of another host
 * is waiting only for that host to drain it. It holds no slot and blocks nothing; it keeps
 * its place and takes the next free slot when its host drains. So a hand start (which no
 * queued request shares a host with) takes any free slot, and on a busy resource can
 * delay queued work.
 *
 * A live run of the same workflow on the start's item blocks it whatever the capacity or
 * queue: one item is worked by one run of a workflow at a time. The blocker is that run, so a reader
 * tells an item hold from a capacity hold by the blocker run's workflow and item.
 */
export function resourceStartBlocker(
  slot: ResourceSlotOccupancy,
  launch: PreparedWorkflowLaunch,
  hostId: string,
  itemId: string | null
): ResourceBlocker | null {
  readAdmissionCheckoutGuard(launch);
  if (slot.queueError) throw slot.queueError;
  // The item check comes first: a refused (skipped) start records this blocker, and the
  // item read names the holder only when it is the run on the same item.
  const itemRun = queuedItemHolder(slot.heldItems, { launch, itemId });
  if (itemRun !== undefined) return { kind: 'run', id: itemRun };
  const priority = hasPriority(slot, itemId);
  const older = runnableQueue(slot).find(
    start => start.hostId === hostId && (!priority || hasPriority(slot, start.itemId))
  );
  if (older) return { kind: 'request', id: older.id };
  const holder = checkoutHolder(slot, launch);
  if (holder !== undefined) return { kind: 'run', id: holder };
  const first = slot.holders[0] ?? slot.waiters[0];
  return first && slot.holders.length + slot.waiters.length >= slot.capacity
    ? { kind: 'run', id: first.id }
    : null;
}

/**
 * What keeps an admitted paused run from resuming now. A paused run that still holds its
 * slot keeps it. A paused run that gave its slot back never lost its admission, so it waits
 * only for holders and for waiters refused before it, never for queued new starts. A failed
 * run's claim ended, so its resume is decided as a start (`resourceStartBlocker`).
 */
export function resourceResumeBlocker(
  slot: ResourceSlotOccupancy,
  run: Pick<WorkflowRun, 'id' | 'metadata'>
): ResourceBlocker | null {
  if (slot.queueError) throw slot.queueError;
  const others = slot.holders.filter(holder => holder.id !== run.id);
  if (others[0] && others.length >= slot.capacity) return { kind: 'run', id: others[0].id };
  if (others.length < slot.holders.length) return null;
  const own = readCapacityWait(run.metadata);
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
 * What a refused resume leaves behind. A paused run that is ready to continue (its pause
 * answered, its wait due or signaled, or a continuation host's claim) becomes a capacity
 * waiter, from whichever surface resumed it: answering a gate resumes without a cursor. An
 * early resume of a pause that is not ready must not hold capacity for it. A failed run an
 * operator resumes (no cursor) becomes a queued resume: its request goes back into its
 * host's queue and the run waits paused. A failed run resumed by itself stays failed.
 */
export function resumeRefusal(
  run: Pick<WorkflowRun, 'status' | 'metadata' | 'working_path'>,
  cursor: ResumeClaimCursor | undefined
): ResumeRefusal {
  // A run with no checkout has nowhere to resume, and no continuation host resumes a
  // container run, so neither is queued.
  if (run.status === 'failed')
    return cursor === undefined && run.working_path && !isContainerRun(run) ? 'waiting' : 'failed';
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

/** A stored start receipt that could not be read or validated. Its bindings and their hosts are unknown. */
export interface DamagedStartReceipt {
  document: string;
  error: Error;
}

export type PendingStartBindingInspection = StartBindingInspection | DamagedStartReceipt;

export interface IResourceStartStore {
  /** The install hold, or null when none is set. A store without it reports none. */
  getInstallHold(): Promise<InstallHold | null>;
  /** Set the install hold; a hold already set is kept as it was. */
  setInstallHold(input: { setBy: string }): Promise<{ hold: InstallHold; alreadySet: boolean }>;
  /** Lift the install hold: the hold that was lifted, or null when none was set. */
  liftInstallHold(): Promise<InstallHold | null>;
  /** Every start the hold would keep: unprepared bindings, then queued requests. */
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
   * The refused starts no existing run caused (a run whose stop would show them) that are still their item's newest step: neither the
   * same binding nor any run has started on the item since. A store without items has none.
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
   * what blocks it. `capacity` is the number this start declares: the install config's
   * number wins over it, and it is not recorded on the slot. A refusal records nothing,
   * so the caller waits by trying again and never holds a queue position a dead process
   * could strand. A run that already has an admitted request holds its slot: the result
   * is `null` and nothing changes.
   */
  admitPendingRun(input: {
    resource: string;
    capacity: number;
    launch: PreparedWorkflowLaunch;
  }): Promise<ResourceBlocker | null>;
  /**
   * Whether `admitPendingRun` would certainly find `resource` full now. A read that may be stale
   * and never admits, so a waiting start takes no write lock between tries; core's implementation
   * states the ordering it gives. False for a run no longer pending, so the next try sees a
   * cancel; a store with no write lock to spare always answers false.
   */
  pendingRunSlotFull(input: {
    resource: string;
    capacity: number;
    runId: string;
  }): Promise<boolean>;
  drainResourceStarts(options: {
    resource: string;
    hostId: string;
  }): Promise<ResourceStartDisposition[]>;
  /**
   * Whether this source already holds a receipt for the delivery. Only a gate for checks that
   * belong to a first acceptance; `acceptStartReceipt` still decides replay versus conflict.
   */
  hasStartReceiptForDelivery(sourceInstanceId: string, deliveryId: string): Promise<boolean>;
  /**
   * Record a receipt and the starts its bindings make. A binding with `wake` is resolved
   * here, in the same transaction, against the open waits (see `wake` on the binding
   * intent): it starts on the wait's item or is recorded as not started, so an event that
   * arrives twice wakes a set once. A replayed delivery resolves nothing.
   */
  acceptStartReceipt(
    input: SourceReceiptAcceptance
  ): Promise<{ receiptId: string; replay: boolean }>;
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
   * `receiptIds` selects only those receipts' bindings, before the limit applies, and reports
   * no damaged entries: a caller starting known receipts must not lose them behind a backlog.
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
  /** The start limits on item `itemId`. A store without items reports none. */
  readItemStartLimits(itemId: string): Promise<ItemStartLimits>;
  /** The starts on item `itemId` whose status is `queued`, in queue order. */
  listQueuedItemStarts(itemId: string): Promise<QueuedItemStart[]>;
  /**
   * Withdraw a queued request: the launch it held, `launch: null` when its stored launch does
   * not read (it is withdrawn all the same, so it no longer holds the queue behind it), or
   * null when the request is not queued. A queued resume's request is refused
   * (`QueuedResumeWithdrawError`): ending its run withdraws it.
   */
  withdrawQueuedResourceStart(
    id: string
  ): Promise<{ launch: PreparedWorkflowLaunch | null } | null>;
  /**
   * The queued requests whose stored launch does not read, oldest first. Admission keeps
   * queue order, so each holds every request queued behind it on its resource and host until
   * it is withdrawn. A store that parses every request when it reads it has none.
   */
  listUnreadableQueuedStarts(): Promise<UnreadableQueuedStart[]>;
  claimStartBindingPreparation(input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
  }): Promise<boolean>;
  /**
   * Admit a prepared binding start. `resource` is the bound workflow's declaration; see
   * `preparedBindingStart` for what it changes. Under the install hold nothing is admitted
   * and the binding is pending again, so the lift prepares it anew. A binding at its start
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
    retryable: boolean;
    error: string;
    /** The one preparation failure whose detail is stored: a refusal for the pack's forge needs. */
    forgeRefusal?: ForgeRefusal;
    /**
     * Why a rejected start was refused. When the start was caused by a run's end or settled
     * asks, the SQL store records it as a stop on that run in the same write, so the run, its
     * item and attention show it; the file store records no stop.
     */
    refusal?: StartRefusalReason;
    /** The setting a `file_setting_missing` refusal is about, recorded with it on the binding and the stop. */
    fileSetting?: FileSettingRefusal;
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
   * Take a queued request of this receipt's binding out of its queue and put the binding
   * back to pending, in one write under admission, so it is prepared again. The request is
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
