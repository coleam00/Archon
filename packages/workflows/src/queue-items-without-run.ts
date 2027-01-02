/**
 * The attention queue's items that no run holds: the asks completed runs left
 * (`returns.asks`, see `schemas/item-ask.ts`) and their waits still open past a deadline
 * (`returns.waits`, see `schemas/item-wait.ts`). A host joins them to the one reader through
 * `AttentionQueueSource.itemsWithoutRun`. A wait's deadline raises attention and wakes
 * nothing; the set stays open until an event meets it, a newer run of its workflow replaces
 * it, or it is withdrawn by its `wait:` ref. A step that stopped its item, by the store's one
 * rule (`listStoppedItemRuns`), is listed while the item's end does not hold
 * (`getHoldingItemEnd`) and no merge is
 * recorded on it (`getItemMerge`): a failure until a later step completes or the run is
 * abandoned, and any other stop (one recorded, asks or waits that all closed, or a cancel) while
 * it is the newest step. A stop that is no failure is also left out while an item
 * it depends on holds it, which the store decides (`listStoppedItemRuns`), and a quiet one
 * while it has parts. It takes
 * no answer. Asks, waits and starts refused before the end on an item whose end holds are
 * left out too. A failed run no stop shows, one that observes its item, one on no item or one
 * that failed at launch, is listed apart from the stops (`runFailedItems`); one that failed at
 * launch stays listed whatever its item's state, except a `checkout_handoff` launch failure
 * whose hand-off source run ended before the item's recorded merge.
 */
import { isOwnerProvablyGone } from '@archon/paths/process-owner';
import {
  askItemRef,
  EVENT_SOURCES_REF,
  UNREAD_TRIGGER_FILES_REF,
  runFailedRef,
  timerFailedRef,
  preparingItemRef,
  refusedMessagesRef,
  refusedStartRef,
  stoppedItemRef,
  unreadableStartRef,
  usageLimitedStartRef,
  waitItemRef,
} from './attention-item-refs';
import { refusedStartCause, stopCause } from './attention-text';
import { limitFields } from './attention-queue-item';
import { refusedStartFields } from './refused-start';
import { isAttentionDegraded, type AttentionRead } from './schemas/attention-degraded';
import {
  codebaseFor,
  itemProject,
  queueItemOf,
  runProject,
  withPriority,
  type AskQueueItem,
  type AttentionQueueItemWithoutRun,
  type CodebaseCache,
  type AttentionQueueItem,
  type RunFailedQueueItem,
  type OverdueWaitQueueItem,
  type PreparationLostQueueItem,
  type RefusedStartQueueItem,
  type StoppedQueueItem,
  type UnreadableStartQueueItem,
} from './attention-queue';
import { projectRefForIdentity, projectRefForRun } from './project-ref';
import { isPartLink } from './item-parts';
import type { ItemEnd } from './schemas/item-end';
import { readItemStopped, type ItemStopped, type TriggerFileReport } from './schemas/run-metadata';
import { runFailureListed } from './schemas/item-role';
import { refusedMessagesSchema } from './schemas/binding-refusal';
import { restartValueOf } from './schemas/restart-from';
import { isRunFailureHidden } from './run-failure-visibility';
import { RESTART_BINDING_ID } from './schemas/resource-start';
import type { FailedHostDrain } from './resource-start-store';
import type { WorkflowRun } from './schemas/workflow-run';
import {
  FAILED_RUN_EVENT_TYPES,
  type FailedResumeStore,
  readFailedResume,
} from './failed-run-resume';
import { readOwnClose } from './work-order';
import { stoppedRunsScope, type AttentionScope, type ItemAttentionScope } from './attention-scope';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { runFailureReason } from './run-failure-reason';
import {
  isOutcomeUnknownRun,
  liveUnknownOutcomes,
  UNKNOWN_OUTCOME_EVENT_TYPES,
} from './unknown-outcome';
import type { StoredItemAsk } from './schemas/item-ask';
import { waitSetDeadline, waitSets, type StoredItemWait } from './schemas/item-wait';
import { askOffersOther, offeredAskOptions } from './schemas/ask-option';
import { describeUnknownOutcomes, type LiveUnknownOutcome } from './store';
import type { DagUsageEventRow, IWorkflowStore } from './store';
import type { PreparingStart } from './resource-start-store';

/** What placing an ask or a wait a run left on its item reads. */
type LeftOnItemReads =
  'getItem' | 'getItemPriority' | 'getWorkflowRun' | 'getProjectIdentity' | 'getProjectByKey';

/** The store reads an ask's queue item needs. */
export type AskItemStore = Pick<IWorkflowStore, 'listOpenItemAsks' | LeftOnItemReads>;

/**
 * The end that holds on item `itemId`, or null when none or an unreadable one, read once per
 * listing. What it hides (asks, waits, refused starts) shows again once a newer step opens it.
 */
function holdingEndOn(
  store: Pick<IWorkflowStore, 'getHoldingItemEnd'>
): (itemId: string) => Promise<ItemEnd | null> {
  const read = new Map<string, Promise<ItemEnd | null>>();
  return itemId => {
    const end =
      read.get(itemId) ??
      store.getHoldingItemEnd(itemId).then(held => (held && 'type' in held ? null : held));
    read.set(itemId, end);
    return end;
  };
}

/**
 * The queue item an ask is: a `select` question held by no run, with the reserved `other`
 * option unless the ask's workflow closed it. Its project is the run's that left it, by the
 * rule every item uses, or, once that run is gone, the item's (`itemProject`).
 */
export async function askQueueItem(
  store: Omit<AskItemStore, 'listOpenItemAsks'>,
  ask: StoredItemAsk,
  codebases: CodebaseCache = new Map()
): Promise<AskQueueItem> {
  const { item, priority } = await queueItemOf(store, ask.itemId);
  const run = await store.getWorkflowRun(ask.runId);
  const project =
    run === null ? await itemProject(store, item) : await runProject({ store }, run, codebases);
  return {
    kind: 'ask',
    ref: askItemRef(ask.id),
    project,
    ...(item === null ? {} : { item }),
    priority,
    revision: 1,
    labels: {},
    pausedAt: ask.openedAt,
    message: ask.ask.question,
    ...(ask.ask.name === undefined ? {} : { name: ask.ask.name }),
    form: 'select',
    options: offeredAskOptions({
      options: ask.ask.options.map(option => ({
        id: option.id,
        ...(option.label === undefined ? {} : { label: option.label }),
        does: option.does,
        cost: option.cost,
      })),
      other: ask.ask.other,
    }),
    ...(askOffersOther(ask.ask) ? { other: true as const } : {}),
    ...(ask.ask.recommendation === null
      ? ask.ask.no_recommendation === undefined
        ? {}
        : { noRecommendation: ask.ask.no_recommendation }
      : {
          recommendation: {
            option: ask.ask.recommendation.option,
            why: ask.ask.recommendation.why,
          },
        }),
    context: ask.ask.context,
    ...(ask.ask.deadlineAt === undefined ? {} : { deadline: ask.ask.deadlineAt }),
    artifacts: ask.ask.artifacts.map(({ type, run_id, path }) => ({ type, run_id, path })),
    askedIn: { runId: ask.runId, workflow: ask.workflowName },
  };
}

/**
 * `asks` but for those on an item whose end holds (`getHoldingItemEnd`): the one rule for which
 * open asks still wait for someone. Attention does not list the others, no deadline closes them
 * and no push names them. One that does not read names no item and is kept.
 */
export async function asksStillOpen<Ask extends AttentionRead<StoredItemAsk>>(
  store: Pick<IWorkflowStore, 'getHoldingItemEnd'>,
  asks: readonly Ask[]
): Promise<Ask[]> {
  const ended = holdingEndOn(store);
  const open: Ask[] = [];
  for (const ask of asks)
    if (isAttentionDegraded(ask) || !(await ended(ask.itemId))) open.push(ask);
  return open;
}

/**
 * The open asks as queue items, for `AttentionQueueSource.itemsWithoutRun`
 * (`asksStillOpen`); with `itemId`, those on that item.
 */
export async function openAskItems(
  store: AskItemStore & Pick<IWorkflowStore, 'getHoldingItemEnd'>,
  itemId?: string
): Promise<AttentionRead<AskQueueItem>[]> {
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<AskQueueItem>[] = [];
  for (const ask of await asksStillOpen(store, await store.listOpenItemAsks(itemId)))
    items.push(isAttentionDegraded(ask) ? ask : await askQueueItem(store, ask, codebases));
  return items;
}

/** The store reads an overdue wait's queue item needs. */
export type WaitItemStore = Pick<IWorkflowStore, 'listOpenItemWaits' | LeftOnItemReads>;

/**
 * The queue item a set of open waits is, held by no run, with its project found as an
 * ask's is. Built for any open set; the queue lists only the overdue ones.
 */
export async function waitQueueItem(
  store: Omit<WaitItemStore, 'listOpenItemWaits'>,
  set: readonly [StoredItemWait, ...StoredItemWait[]],
  codebases: CodebaseCache = new Map()
): Promise<OverdueWaitQueueItem> {
  const [first] = set;
  const { item, priority } = await queueItemOf(store, first.itemId);
  const run = await store.getWorkflowRun(first.runId);
  const project =
    run === null ? await itemProject(store, item) : await runProject({ store }, run, codebases);
  return {
    kind: 'overdue_wait',
    ref: waitItemRef(first.runId),
    project,
    ...(item === null ? {} : { item }),
    priority,
    revision: 1,
    labels: {},
    pausedAt: first.openedAt,
    waitingIn: { runId: first.runId, workflow: first.workflowName },
    waits: set.map(({ event, about, cannotEndReason }) => ({
      event,
      about,
      ...(cannotEndReason === null ? {} : { cannotEndReason }),
    })),
    deadline: waitSetDeadline(set),
  };
}

/**
 * The sets of open waits past their deadline now, as queue items, for
 * `AttentionQueueSource.itemsWithoutRun`, but for those on an item whose end holds. A wait's
 * deadline raises attention and wakes nothing: the set stays open, and a later event still
 * meets it. With `itemId`, those on that item.
 */
export async function overdueWaitItems(
  store: WaitItemStore & Pick<IWorkflowStore, 'getHoldingItemEnd'>,
  itemId?: string
): Promise<AttentionQueueItemWithoutRun[]> {
  const codebases: CodebaseCache = new Map();
  const ended = holdingEndOn(store);
  const items: AttentionQueueItemWithoutRun[] = [];
  const now = Date.now();
  for (const set of waitSets(await store.listOpenItemWaits(itemId)))
    if (Date.parse(waitSetDeadline(set)) <= now && !(await ended(set[0].itemId)))
      items.push(await waitQueueItem(store, set, codebases));
  return items;
}

/** The store reads whether an item needs nothing more takes (`isItemDone`). */
type ItemDoneStore = Parameters<typeof readOwnClose>[0];

/** The store reads a stopped item's queue item needs. */
export type StoppedItemStore = Pick<
  IWorkflowStore,
  | 'listStoppedItemRuns'
  | 'listEventsForRuns'
  | 'listUsageHistories'
  | 'getItem'
  | 'getItemPriority'
  | 'getProjectIdentity'
  | 'getItemMerge'
  | 'listItemLinks'
  | 'getWorkflowRunItemIds'
  | 'getHoldingItemEnd'
> &
  FailedResumeStore;

/**
 * The queue item of an item `run` stopped, or null when the run has no item. Whether the run
 * is a stop is `listStoppedItemRuns`'s to decide; this only says what it holds. A failed run
 * stopped its item by failing, and a cancelled one by being cancelled while it was live: nothing
 * moves it on by itself. Any stop carries what its run recorded (a completed run's limit,
 * refused starts and unread files, a cancelled or failed run's refused restart), or is a bare
 * stop when it recorded none (its asks or waits closed and nothing followed). It offers a
 * restart (`restartable`) when the run failed with a known outcome, or a restart of it was
 * refused, which restarting it again answers, unless it does not start again from its record
 * (`restartValueOf`, `restart`). A run that failed with stop
 * reason `outcome_unknown` is listed with no item and as a child too. A run that settled asks
 * may have no outcome; a refused start's stop dates from its latest refusal. Nothing here
 * changes the item. Each surface spells the commands that read it and act on it.
 */
export async function stoppedQueueItem(
  store: Pick<StoppedItemStore, 'getItem' | 'getItemPriority' | 'getProjectIdentity'> &
    FailedResumeStore,
  run: WorkflowRun,
  codebases: CodebaseCache = new Map(),
  /** A failed run's `FAILED_RUN_EVENT_TYPES`, which say what failed and at which limit. */
  failedEvents: readonly WorkflowEventRow[] = [],
  /** For a failed run, its live unknown outcomes (`liveUnknownOutcomes`). */
  unknownOutcomes: readonly LiveUnknownOutcome[] = []
): Promise<StoppedQueueItem | null> {
  if (run.item_id === null && !isOutcomeUnknownRun(run)) return null;
  const failed = run.status === 'failed';
  const stopped: ItemStopped = readItemStopped(run.metadata) ?? { summary: null };
  const failure = failed ? await failedStop(store, run, failedEvents, unknownOutcomes) : undefined;
  const restart = restartValueOf(run);
  const restartable =
    restart === 'record' &&
    ((failure !== undefined && failure.outcomeUnknown === undefined) ||
      (stopped.refused ?? []).some(entry => entry.bindingId === RESTART_BINDING_ID));
  const { item, priority } = await queueItemOf(store, run.item_id);
  const codebase = await codebaseFor({ store }, run, codebases);
  const cause = stopCause(stopped);
  return {
    kind: 'stopped',
    ref: stoppedItemRef(run.id),
    project: projectRefForRun(run, codebase),
    ...(item === null ? {} : { item }),
    priority,
    revision: 1,
    labels: {},
    pausedAt: stopped.refused?.at(-1)?.refusedAt ?? run.completed_at?.toISOString() ?? null,
    stoppedIn: { runId: run.id, workflow: run.workflow_name, outcome: run.completed_outcome },
    // Its summary, and the limit, refused starts and unread files it recorded, when set.
    ...stopped,
    ...(cause === undefined ? {} : { cause }),
    ...(failure === undefined ? {} : { failed: failure }),
    ...(run.status === 'cancelled' ? { cancelled: true as const } : {}),
    ...(restartable ? { restartable: true as const } : {}),
    restart,
  };
}

/**
 * What a failed run's stop says of the failure: its reason (`runFailureReason`), or null when it
 * recorded none. A run that failed with stop reason `outcome_unknown` also names its live unknown
 * outcomes (`liveUnknownOutcomes`): an instance's or loop body's own step path. When a node's
 * stored record cannot be read, that is the error, whatever failed first: the terminal record may
 * predate the row becoming unreadable, and only this says that a resume runs the node again.
 * Any says whether it can be resumed, and which child limits to raise first (`readFailedResume`).
 */
async function failedStop(
  store: FailedResumeStore,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[],
  unknownOutcomes: readonly LiveUnknownOutcome[]
): Promise<NonNullable<StoppedQueueItem['failed']>> {
  const { cause, rerun } = describeUnknownOutcomes(unknownOutcomes);
  const error = unknownOutcomes.some(outcome => outcome.recordUnreadable)
    ? `${cause}.${rerun}`
    : (runFailureReason(run, events)[0] ?? null);
  const resume = await readFailedResume(store, run, events);
  return isOutcomeUnknownRun(run)
    ? { error, outcomeUnknown: unknownOutcomes.map(({ path }) => path), ...resume }
    : { error, ...resume };
}

/**
 * The items runs stopped, for `AttentionQueueSource.itemsWithoutRun`, but for an item whose
 * end holds (`getHoldingItemEnd`), where an operator said nothing more happens on it, or
 * whose merge is recorded (`getItemMerge`), where its change landed. Neither compares times:
 * a run that failed after the merge leaves the item done. A step that failed at launch is
 * listed by `runFailedItems` instead. With `scope`, only the stops it covers (`stoppedRunsScope`).
 */
export async function stoppedItems(
  store: StoppedItemStore,
  scope?: AttentionScope | ItemAttentionScope
): Promise<AttentionRead<StoppedQueueItem>[]> {
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<StoppedQueueItem>[] = [];
  const runs = await store.listStoppedItemRuns(await stoppedRunsScope(store, scope));
  const failedIds = runs.flatMap(run =>
    !isAttentionDegraded(run) && run.status === 'failed' ? [run.id] : []
  );
  const failedEvents =
    failedIds.length === 0
      ? new Map<string, WorkflowEventRow[]>()
      : await store.listEventsForRuns(failedIds, FAILED_RUN_EVENT_TYPES);
  const unknownRuns = runs.filter(
    (run): run is WorkflowRun => !isAttentionDegraded(run) && isOutcomeUnknownRun(run)
  );
  // Rows as stored, so the rule reads each one itself (`readNodeRow`).
  const unknownEvents =
    unknownRuns.length === 0
      ? new Map<string, DagUsageEventRow[]>()
      : await store.listUsageHistories(
          unknownRuns.map(run => run.id),
          UNKNOWN_OUTCOME_EVENT_TYPES
        );
  for (const run of runs) {
    if (isAttentionDegraded(run)) {
      items.push(run);
      continue;
    }
    if (await isStopHidden(store, run)) continue;
    if (await goesOnElsewhere(store, run)) continue;
    const item = await stoppedQueueItem(
      store,
      run,
      codebases,
      failedEvents.get(run.id),
      isOutcomeUnknownRun(run) ? liveUnknownOutcomes(run, unknownEvents.get(run.id) ?? []) : []
    );
    if (item !== null) items.push(item);
  }
  return items;
}

/**
 * Whether the stop `run` left is not listed. A run whose outcome is unknown stays until resumed
 * or abandoned, even past an item end. A step's launch failure is the run-failure list's
 * (`runFailureListed`), listed there and not again as a stop. Any other is hidden once its
 * item needs nothing more.
 */
async function isStopHidden(store: StoppedItemStore, run: WorkflowRun): Promise<boolean> {
  if (isOutcomeUnknownRun(run)) return false;
  return runFailureListed(run) || isItemDone(store, run.item_id);
}

/**
 * Whether item `itemId` needs nothing more: its end holds or its merge is recorded. An
 * unreadable end or merge row reads as not done, so it does not hide what is listed.
 */
async function isItemDone(store: ItemDoneStore, itemId: string | null): Promise<boolean> {
  return itemId !== null && (await readOwnClose(store, itemId)) !== null;
}

/**
 * Whether `run` stops an item whose work goes on in its parts, so it is not listed: a quiet
 * stop (completed or cancelled, naming no refused start, limit or incomplete hand-off); a
 * failure or a stop that names one is still listed. Standing rests an item with parts exactly
 * when this list holds no stop for it (`itemStanding`). An item it depends on is the store's
 * to read (`listStoppedItemRuns`).
 */
async function goesOnElsewhere(store: StoppedItemStore, run: WorkflowRun): Promise<boolean> {
  if (run.status === 'failed' || run.item_id === null) return false;
  const itemId = run.item_id;
  const stopped = readItemStopped(run.metadata);
  return (
    stopped?.limit === undefined &&
    stopped?.refused === undefined &&
    stopped?.handOffIncomplete === undefined &&
    (await store.listItemLinks(itemId, { active: true })).some(link => isPartLink(link, itemId))
  );
}

/** The store reads the queue item of a failed run that stopped no item needs. */
export type RunFailedItemStore = ItemDoneStore &
  FailedResumeStore &
  Pick<
    IWorkflowStore,
    | 'listRunFailures'
    | 'listEventsForRuns'
    | 'getItem'
    | 'getItemPriority'
    | 'getProjectIdentity'
    | 'getWorkflowRunForAttention'
    | 'getWorkflowRunItemIds'
    | 'listItemLinks'
  >;

/**
 * The failed runs no stop shows (`runFailureListed`), for `AttentionQueueSource.itemsWithoutRun`:
 * a run that observes its item, but for one on an item that needs nothing more (`isItemDone`),
 * a top-level run on no item, and a run that failed at launch, whatever its item's state except
 * a `checkout_handoff` launch failure whose hand-off source run ended before the item's recorded
 * merge. The one rule for the list, the read by ref and the watch: `listRunFailures` decides
 * which failures ended or are held back, and which are one entry: those of one timer on no item,
 * under one ref, with the newest as the failed run. None of them says where its item stands
 * (`itemStanding`).
 * With `scope`, only the failures it covers, as `stoppedItems` reads its stops: naming a restart
 * that was cancelled lists the failure it held back again. No run event names one that was
 * withdrawn, so a watch lists its failure at the next sweep (`stoppedReadSchedule`).
 */
export async function runFailedItems(
  store: RunFailedItemStore,
  scope?: AttentionScope | ItemAttentionScope
): Promise<AttentionRead<RunFailedQueueItem>[]> {
  const failures = await store.listRunFailures(await stoppedRunsScope(store, scope));
  const ids = failures.flatMap(failure => (isAttentionDegraded(failure) ? [] : [failure.run.id]));
  const events =
    ids.length === 0
      ? new Map<string, WorkflowEventRow[]>()
      : await store.listEventsForRuns(ids, FAILED_RUN_EVENT_TYPES);
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<RunFailedQueueItem>[] = [];
  for (const failure of failures) {
    if (isAttentionDegraded(failure)) {
      items.push(failure);
      continue;
    }
    const { run, timer } = failure;
    const endedAt = run.completed_at?.toISOString() ?? null;
    if (await isRunFailureHidden(store, run)) continue;
    const { item, priority } = await queueItemOf(store, run.item_id);
    const codebase = await codebaseFor({ store }, run, codebases);
    items.push({
      kind: 'run_failed',
      ref: timer === undefined ? runFailedRef(run.id) : timerFailedRef(timer),
      project: projectRefForRun(run, codebase),
      ...(item === null ? {} : { item }),
      priority,
      revision: 1,
      labels: {},
      pausedAt: endedAt,
      failedIn: { runId: run.id, workflow: run.workflow_name },
      failed: await failedStop(store, run, events.get(run.id) ?? [], []),
      restart: restartValueOf(run),
      ...(timer === undefined
        ? {}
        : { timer: { ...timer, lastFailedAt: endedAt ?? timer.firstFailedAt } }),
    });
  }
  return items;
}

/** The store reads a lost preparation's queue item needs. */
export type PreparingItemStore = Pick<
  IWorkflowStore,
  'listPreparingStarts' | 'getStartReceipt' | 'getItemPriority'
>;

/**
 * The binding starts whose preparer this process can prove gone, as queue items, for
 * `AttentionQueueSource.itemsWithoutRun`. A preparer is gone only when it ran on this host
 * and no process has its pid (`isOwnerProvablyGone`, which compares the instance only for this
 * process's own pid), so a lost preparation is not listed while another process has that pid.
 * One with no record, or on another host, is unknown and never listed. A binding that left
 * `preparing` or changed owner since is not listed: its preparer finished. One that does not
 * read is, with why.
 */
export async function preparationLostItems(
  store: PreparingItemStore,
  /** The preparing starts a caller already read, so it and this list see one snapshot. */
  preparing?: readonly PreparingStart[],
  itemKey?: string
): Promise<PreparationLostQueueItem[]> {
  const items: PreparationLostQueueItem[] = [];
  for (const start of preparing ?? (await store.listPreparingStarts(itemKey))) {
    if (start.preparer === null || !isOwnerProvablyGone(start.preparer)) continue;
    const { startId, receiptId, bindingId, hostId, workflow, itemKey, ownerId, codebase } = start;
    const receipt = await store.getStartReceipt(receiptId);
    const unread = receipt?.damagedBindings.find(found => found.bindingId === bindingId)?.error;
    const binding = receipt?.bindings.find(found => found.bindingId === bindingId);
    if (unread === undefined && (binding?.status !== 'preparing' || binding.ownerId !== ownerId))
      continue;
    items.push({
      kind: 'preparation_lost',
      ref: preparingItemRef(receiptId, bindingId),
      project: projectRefForIdentity(codebase),
      ...(start.item === null ? {} : { item: start.item }),
      priority: (await withPriority(store, start.item)).priority,
      revision: 1,
      labels: {},
      pausedAt: start.claimedAt,
      start: { startId, receiptId, bindingId, hostId, workflow, itemKey, ownerId, unread },
    });
  }
  return items;
}

/** The store reads an unreadable queued request's queue item needs. */
export type UnreadableStartItemStore = Pick<
  IWorkflowStore,
  'listUnreadableQueuedStarts' | 'getItem' | 'getItemPriority' | 'getProjectByKey'
>;

/**
 * The queued requests whose stored launch does not read, as queue items, for
 * `AttentionQueueSource.itemsWithoutRun`: each holds the queue behind it, and only a
 * withdrawal moves it. On its item, and in that item's project, when its item reads. Such a
 * request fails every drain of its host, so when its host is among `failed` the item carries
 * that failure (`drainFailed`) and stands for the host's `drain_failed` (`drainFailedItems`).
 * With `itemId`, those on that item.
 */
export async function unreadableStartItems(
  store: UnreadableStartItemStore,
  failed: readonly FailedHostDrain[],
  itemId?: string
): Promise<UnreadableStartQueueItem[]> {
  const items: UnreadableStartQueueItem[] = [];
  for (const start of await store.listUnreadableQueuedStarts(itemId)) {
    const { item, priority } = await queueItemOf(store, start.itemId);
    const drain = failed.find(host => host.hostId === start.hostId);
    items.push({
      kind: 'unreadable_start',
      ref: unreadableStartRef(start.requestId),
      project: await itemProject(store, item),
      ...(item === null ? {} : { item }),
      priority,
      revision: 1,
      labels: {},
      pausedAt: start.queuedAt,
      start: {
        requestId: start.requestId,
        resource: start.resource,
        hostId: start.hostId,
        behind: start.behind,
      },
      ...(drain === undefined
        ? {}
        : { drainFailed: { cause: drain.cause, failedAt: drain.failedAt } }),
    });
  }
  return items;
}

/** The store reads a usage-limited start's queue item needs. */
export type UsageLimitedStartItemStore = Pick<
  IWorkflowStore,
  | 'listUsageLimitedStarts'
  | 'getItem'
  | 'getItemPriority'
  | 'getProjectIdentity'
  | 'getProjectByKey'
>;

/**
 * The queued starts a usage limit holds (`listUsageLimitedStarts`), as queue items for
 * `AttentionQueueSource.itemsWithoutRun`: each names its request, the limit (`limitFields`),
 * the reset and the paused run that waits for it. On its item and that item's project when its
 * item reads; otherwise in the project of the codebase its launch runs in. With `itemId`, those on
 * that item.
 */
export async function usageLimitedStartItems(
  store: UsageLimitedStartItemStore,
  itemId?: string
): Promise<Extract<AttentionQueueItem, { kind: 'usage_limited_start' }>[]> {
  const items: Extract<AttentionQueueItem, { kind: 'usage_limited_start' }>[] = [];
  for (const start of await store.listUsageLimitedStarts(itemId)) {
    const { item, priority } = await queueItemOf(store, start.itemId);
    const codebase = item === null ? await store.getProjectIdentity(start.codebaseId) : null;
    items.push({
      kind: 'usage_limited_start',
      ref: usageLimitedStartRef(start.requestId),
      project: item !== null ? await itemProject(store, item) : projectRefForIdentity(codebase),
      ...(item === null ? {} : { item }),
      priority,
      revision: 1,
      labels: {},
      pausedAt: start.queuedAt,
      start: {
        requestId: start.requestId,
        resource: start.resource,
        hostId: start.hostId,
        workflow: start.workflow,
      },
      ...limitFields(start.usageLimit),
      resetAt: start.usageLimit.resumeAt,
      heldBy: start.usageLimit.runId,
    });
  }
  return items;
}

/** The store reads a refused start's queue item needs. */
export type RefusedStartItemStore = Pick<IWorkflowStore, 'listRefusedStarts' | 'getItemPriority'>;

/**
 * The refused starts the store lists (`listRefusedStarts`), on an item or none, as queue items,
 * for `AttentionQueueSource.itemsWithoutRun`. The store decides which those are, an end that
 * holds on the item included, and which messages one entry stands for; nothing here changes them.
 * With `itemKey`, those naming that key, in any project.
 */
export async function refusedStartItems(
  store: RefusedStartItemStore,
  itemKey?: string
): Promise<RefusedStartQueueItem[]> {
  const items: RefusedStartQueueItem[] = [];
  for (const start of await store.listRefusedStarts(itemKey)) {
    const { receiptId, bindingId, codebase, messages } = start;
    const refused = {
      start: refusedStartFields(start),
      ...(messages === null ? {} : { messages: refusedMessagesSchema.parse(messages) }),
    };
    items.push({
      kind: 'refused_start',
      ref:
        messages === null
          ? refusedStartRef(receiptId, bindingId)
          : refusedMessagesRef(messages.key),
      project: projectRefForIdentity(codebase),
      ...(start.item === null ? {} : { item: start.item }),
      priority: (await withPriority(store, start.item)).priority,
      revision: 1,
      labels: {},
      pausedAt: start.refusedAt,
      ...refused,
      cause: refusedStartCause(refused),
    });
  }
  return items;
}

/**
 * The install's trigger files with `on` that do not read, as its one queue item, for
 * `AttentionQueueSource.itemsWithoutRun`; none when every file reads. The host reads the
 * files: the workflow package knows no trigger directory. The item records no time, since
 * nothing records when a file stopped reading; it closes once every file is fixed or removed.
 */
export function unreadTriggerFilesItems(
  files: readonly TriggerFileReport[]
): Extract<AttentionQueueItem, { kind: 'unread_trigger_files' }>[] {
  if (files.length === 0) return [];
  return [
    {
      kind: 'unread_trigger_files',
      ref: UNREAD_TRIGGER_FILES_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      files: [...files],
    },
  ];
}

/**
 * The install's event files that need its operator (`eventSourceReports` in core), as its one
 * queue item, for `AttentionQueueSource.itemsWithoutRun`; none when there are none. Like the
 * trigger files' item it records no time.
 */
export function eventSourcesItems(
  files: readonly TriggerFileReport[]
): Extract<AttentionQueueItem, { kind: 'event_sources' }>[] {
  if (files.length === 0) return [];
  return [
    {
      kind: 'event_sources',
      ref: EVENT_SOURCES_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      files: [...files],
    },
  ];
}
