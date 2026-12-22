/**
 * The attention queue's items that no run holds: the asks completed runs left
 * (`returns.asks`, see `schemas/item-ask.ts`) and their waits still open past a deadline
 * (`returns.waits`, see `schemas/item-wait.ts`). A host joins them to the one reader through
 * `AttentionQueueSource.itemsWithoutRun`. A wait's deadline raises attention and wakes
 * nothing; the set stays open until an event meets it, a newer run of its workflow replaces
 * it, or it is withdrawn by its `wait:` ref. A step that stopped its item, by the store's one
 * rule (`listStoppedItemRuns`: a recorded stop, asks or waits that all closed, a cancel or a
 * failure of a top-level step), is listed while it is the newest step on the item (a run that
 * observes it is no step), the item's end does not hold (`item-end.ts`) and no merge is
 * recorded on it (`getItemMerge`); a stop that is no failure is also left out while an item
 * it depends on holds it, which the store decides (`listStoppedItemRuns`), and a quiet one
 * while it has parts. It takes
 * no answer. Asks, waits and starts refused before the end on an item whose end holds are
 * left out too. A failed run no stop shows, one that observes its item, one on no item or one
 * that failed at launch, is listed apart from the stops (`runFailedItems`); one that failed at
 * launch is listed whatever its item's state.
 */
import { readRunStopReason } from './schemas/run-metadata';
import { launchFailureReason } from './schemas/run-terminal-reason';
import { createLogger } from '@archon/paths';
import { isOwnerProvablyGone } from '@archon/paths/process-owner';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import {
  askItemRef,
  NO_WAKER_REF,
  EVENT_SOURCES_REF,
  UNREAD_TRIGGER_FILES_REF,
  runFailedRef,
  preparingItemRef,
  refusedStartRef,
  stoppedItemRef,
  unreadableStartRef,
  usageLimitedStartRef,
  waitItemRef,
} from './attention-item-refs';
import { refusalReasonText, stopCause } from './attention-text';
import { limitFields } from './attention-queue-item';
import { isAttentionDegraded, type AttentionRead } from './schemas/attention-degraded';
import {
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
import { projectRef, projectRefForRun } from './project-ref';
import type { AttentionQueueItemSources } from './run-queue-items';
import { isPartLink } from './item-parts';
import { readHoldingItemEnd, type ItemEndStore } from './item-end';
import type { ItemEnd } from './schemas/item-end';
import { readItemStopped, type ItemStopped, type TriggerFileReport } from './schemas/run-metadata';
import { runFailureListed } from './schemas/item-role';
import { restartFrom } from './schemas/start-checkout';
import { RESTART_BINDING_ID } from './schemas/resource-start';
import type { FailedHostDrain } from './resource-start-store';
import { recordedResumeRefusal, resumesAfterFix, type WorkflowRun } from './schemas/workflow-run';
import { readOwnClose } from './work-order';
import { stoppedRunsScope, type AttentionScope } from './attention-scope';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { getTerminalRecord, terminalReason } from './terminal-record';
import type { TerminalRecord } from './schemas/terminal-record';
import {
  isOutcomeUnknownRun,
  liveUnknownOutcomes,
  UNKNOWN_OUTCOME_EVENT_TYPES,
} from './unknown-outcome';
import type { StoredItemAsk } from './schemas/item-ask';
import { waitSetDeadline, waitSets, type StoredItemWait } from './schemas/item-wait';
import { OTHER_ATTENTION_OPTION } from './schemas/wait-node';
import { WAKE_SCHEDULE_INSTALL_COMMAND } from './wake-schedule-commands';
import { describeUnknownOutcomes, type LiveUnknownOutcome } from './store';
import type { DagUsageEventRow, IWorkflowStore, WorkflowStoreKind } from './store';
import type { PreparingStart } from './resource-start-store';

/** What placing an ask or a wait a run left on its item reads. */
type LeftOnItemReads =
  | 'getItem'
  | 'getItemPriority'
  | 'getWorkflowRun'
  | 'getCodebase'
  | 'getProjectByKey';

/** The store reads an ask's queue item needs. */
export type AskItemStore = Pick<IWorkflowStore, 'listOpenItemAsks' | LeftOnItemReads>;

/**
 * The end that holds on item `itemId`, or null when none or an unreadable one, read once per
 * listing. What it hides (asks, waits, refused starts) shows again once a newer step opens it.
 */
function holdingEndOn(store: ItemEndStore): (itemId: string) => Promise<ItemEnd | null> {
  const read = new Map<string, Promise<ItemEnd | null>>();
  return itemId => {
    const end =
      read.get(itemId) ??
      readHoldingItemEnd(store, itemId).then(held => (held && 'type' in held ? null : held));
    read.set(itemId, end);
    return end;
  };
}

/**
 * The queue item an ask is: a `select` question with the reserved `other` option, held by
 * no run. Its project is the run's that left it, by the rule every item uses, or, once
 * that run is gone, the item's (`itemProject`).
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
    form: 'select',
    options: [
      ...ask.ask.options.map(option => ({
        id: option.id,
        ...(option.label === undefined ? {} : { label: option.label }),
        does: option.does,
        cost: option.cost,
      })),
      OTHER_ATTENTION_OPTION,
    ],
    other: true,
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
    artifacts: ask.ask.artifacts.map(({ type, run_id, path }) => ({ type, run_id, path })),
    askedIn: { runId: ask.runId, workflow: ask.workflowName },
  };
}

/**
 * The open asks as queue items, for `AttentionQueueSource.itemsWithoutRun`, but for those on
 * an item whose end holds (`readHoldingItemEnd`).
 */
export async function openAskItems(
  store: AskItemStore & ItemEndStore
): Promise<AttentionRead<AskQueueItem>[]> {
  const codebases: CodebaseCache = new Map();
  const ended = holdingEndOn(store);
  const items: AttentionRead<AskQueueItem>[] = [];
  for (const ask of await store.listOpenItemAsks()) {
    if (isAttentionDegraded(ask)) items.push(ask);
    else if (!(await ended(ask.itemId))) items.push(await askQueueItem(store, ask, codebases));
  }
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
    waits: set.map(({ event, about }) => ({ event, about })),
    deadline: waitSetDeadline(set),
  };
}

/**
 * The sets of open waits past their deadline at `now`, as queue items, for
 * `AttentionQueueSource.itemsWithoutRun`, but for those on an item whose end holds. A wait's
 * deadline raises attention and wakes nothing: the set stays open, and a later event still
 * meets it.
 */
export async function overdueWaitItems(
  store: WaitItemStore & ItemEndStore,
  now: Date = new Date()
): Promise<AttentionQueueItemWithoutRun[]> {
  const codebases: CodebaseCache = new Map();
  const ended = holdingEndOn(store);
  const items: AttentionQueueItemWithoutRun[] = [];
  for (const set of waitSets(await store.listOpenItemWaits()))
    if (Date.parse(waitSetDeadline(set)) <= now.getTime() && !(await ended(set[0].itemId)))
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
  | 'getCodebase'
  | 'getItemMerge'
  | 'listItemLinks'
  | 'getWorkflowRunItemIds'
> &
  ItemEndStore;

/**
 * The queue item of an item `run` stopped, or null when the run has no item. Whether the run
 * is a stop is `listStoppedItemRuns`'s to decide; this only says what it holds. A failed run
 * stopped its item by failing, and a cancelled one by being cancelled or abandoned: nothing
 * moves it on by itself. Any stop carries what its run recorded (a completed run's limit,
 * refused starts and unread files, a cancelled or failed run's refused restart), or is a bare
 * stop when it recorded none (its asks or waits closed and nothing followed). It offers a
 * restart (`restartable`) when the run failed with a known outcome, or a restart of it was
 * refused, which restarting it again answers. A run that failed with stop
 * reason `outcome_unknown` is listed with no item and as a child too. A run that settled asks
 * may have no outcome; a refused start's stop dates from its latest refusal. Nothing here
 * changes the item. Each surface spells the commands that read it and start a new run on it,
 * or end it, either of which closes the item.
 */
export async function stoppedQueueItem(
  store: Pick<StoppedItemStore, 'getItem' | 'getItemPriority' | 'getCodebase'>,
  run: WorkflowRun,
  codebases: CodebaseCache = new Map(),
  /** A failed run's `workflow_failed` events, which carry what failed first. */
  failedEvents: readonly WorkflowEventRow[] = [],
  /** For a failed run, its live unknown outcomes (`liveUnknownOutcomes`). */
  unknownOutcomes: readonly LiveUnknownOutcome[] = []
): Promise<StoppedQueueItem | null> {
  if (run.item_id === null && !isOutcomeUnknownRun(run)) return null;
  const failed = run.status === 'failed';
  const stopped: ItemStopped = readItemStopped(run.metadata) ?? { summary: null };
  const failure = failed ? failedStop(run, failedEvents, unknownOutcomes) : undefined;
  const restartable =
    (failure !== undefined && failure.outcomeUnknown === undefined) ||
    (stopped.refused ?? []).some(entry => entry.bindingId === RESTART_BINDING_ID);
  const { item, priority } = await queueItemOf(store, run.item_id);
  const codebase = await runCodebase(store, run, codebases);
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
  };
}

/** The codebase `run` is in, read once per listing; null when it is in none. */
async function runCodebase(
  store: Pick<StoppedItemStore, 'getCodebase'>,
  run: WorkflowRun,
  codebases: CodebaseCache
): Promise<AttentionQueueItemSources['codebase']> {
  if (run.codebase_id === null) return null;
  const read = codebases.get(run.codebase_id) ?? store.getCodebase(run.codebase_id);
  codebases.set(run.codebase_id, read);
  return read;
}

/**
 * Why a failed run failed, as `workflow get` says it: the first failed node's error from the
 * terminal record. A run whose record is missing or unreadable falls back to the error the
 * run recorded (`metadata.error`), which `workflow get` shows too; null when it has neither.
 * A launch failure reads as `launchFailureReason` says; `workflow get` keeps the full error. A run
 * that failed with stop reason `outcome_unknown` also names its live unknown outcomes
 * (`liveUnknownOutcomes`): an instance's or loop body's own step path. When a node's stored
 * record cannot be read, that is the error, whatever failed first: the terminal record may
 * predate the row becoming unreadable, and only this says that a resume runs the node again.
 * A run its error says to fix and resume (`resumesAfterFix`) carries `resumeAfterFix`.
 */
function failedStop(
  run: WorkflowRun,
  events: readonly WorkflowEventRow[],
  unknownOutcomes: readonly LiveUnknownOutcome[]
): NonNullable<StoppedQueueItem['failed']> {
  const launch = launchFailureReason(readRunStopReason(run.metadata), run.metadata.error);
  if (launch !== undefined) return { error: launch };
  let record: TerminalRecord | null = null;
  try {
    record = getTerminalRecord('failed', events);
  } catch (error) {
    createLogger('workflow.attention_queue').warn(
      { err: error as Error, runId: run.id },
      'workflow.stopped_item_terminal_record_unreadable'
    );
  }
  const reason = terminalReason(record)[0];
  const recorded = run.metadata.error;
  const { cause, rerun } = describeUnknownOutcomes(unknownOutcomes);
  const error = unknownOutcomes.some(outcome => outcome.recordUnreadable)
    ? `${cause}.${rerun}`
    : reason !== undefined && reason.trim() !== ''
      ? reason
      : typeof recorded === 'string' && recorded.trim() !== ''
        ? recorded
        : null;
  if (isOutcomeUnknownRun(run))
    return { error, outcomeUnknown: unknownOutcomes.map(({ path }) => path) };
  return resumesAfterFix(run) ? { error, resumeAfterFix: true } : { error };
}

/**
 * The items runs stopped, for `AttentionQueueSource.itemsWithoutRun`, but for an item whose
 * end holds (`readHoldingItemEnd`), where an operator said nothing more happens on it, or
 * whose merge is recorded (`getItemMerge`), where its change landed. Neither compares times:
 * a run that failed after the merge leaves the item done. A step that failed at launch is
 * listed by `runFailedItems` instead. With `scope`, only the stops it covers (`AttentionScope`).
 */
export async function stoppedItems(
  store: StoppedItemStore,
  scope?: AttentionScope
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
      : await store.listEventsForRuns(failedIds, ['workflow_failed']);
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
 * while it is failed (`runFailureListed`), listed there by its own closing rule and not again as
 * a stop; once abandoned it is listed as the cancelled stop it is. Any other is hidden once its
 * item needs nothing more.
 */
async function isStopHidden(store: StoppedItemStore, run: WorkflowRun): Promise<boolean> {
  if (isOutcomeUnknownRun(run)) return false;
  return runFailureListed(run) || isItemDone(store, run.item_id);
}

/** Whether `run` failed at launch, before its first node (`failWorkflowRun`'s `launch_failed`). */
function isLaunchFailure(run: WorkflowRun): boolean {
  return readRunStopReason(run.metadata)?.reason === 'launch_failed';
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
 * to read (`listStoppedItemRuns`), by the rule a refused start is held by.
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
  Pick<
    IWorkflowStore,
    'listRunFailures' | 'listEventsForRuns' | 'getItem' | 'getItemPriority' | 'getCodebase'
  >;

/**
 * The failed runs no stop shows (`runFailureListed`), for `AttentionQueueSource.itemsWithoutRun`:
 * a run that observes its item, but for one on an item that needs nothing more (`isItemDone`),
 * a top-level run on no item, and a run that failed at launch, whatever its item's state. The
 * one rule for the list, the read by ref and the watch: `listRunFailures` decides what a later
 * run of the same work, a resume or an abandon closed. None of them says where its item
 * stands (`itemStanding`).
 * With `scope`, only the shown and changed runs: a run's own failure is what lists it, so no
 * other run's change can, but for a step that reopens an ended item, which the next whole read
 * shows.
 */
export async function runFailedItems(
  store: RunFailedItemStore,
  scope?: AttentionScope
): Promise<AttentionRead<RunFailedQueueItem>[]> {
  const runs = await store.listRunFailures(
    scope === undefined ? undefined : [...new Set([...scope.shown, ...scope.changed])]
  );
  const ids = runs.flatMap(run => (isAttentionDegraded(run) ? [] : [run.id]));
  const events =
    ids.length === 0
      ? new Map<string, WorkflowEventRow[]>()
      : await store.listEventsForRuns(ids, ['workflow_failed']);
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<RunFailedQueueItem>[] = [];
  for (const run of runs) {
    if (isAttentionDegraded(run)) {
      items.push(run);
      continue;
    }
    // A launch failure ran no node. A stage that runs after a merge or an end fails on an item
    // nothing else watches, so the item's state must not hide it; its abandon takes it off
    // this list, and a step's is then its item's cancelled stop like any other abandoned step.
    if (!isLaunchFailure(run) && (await isItemDone(store, run.item_id))) continue;
    const { item, priority } = await queueItemOf(store, run.item_id);
    const codebase = await runCodebase(store, run, codebases);
    items.push({
      kind: 'run_failed',
      ref: runFailedRef(run.id),
      project: projectRefForRun(run, codebase),
      ...(item === null ? {} : { item }),
      priority,
      revision: 1,
      labels: {},
      pausedAt: run.completed_at?.toISOString() ?? null,
      failedIn: { runId: run.id, workflow: run.workflow_name },
      failed: failedStop(run, events.get(run.id) ?? [], []),
      restart: restartFrom(run),
      resumable: recordedResumeRefusal(run) === undefined,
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
 * and no process with its pid and instance exists (`isOwnerProvablyGone`); one with no
 * record, or on another host, is unknown and never listed. A binding that left `preparing`
 * or changed owner since is not listed: its preparer finished. One that does not read is, with why.
 */
export async function preparationLostItems(
  store: PreparingItemStore,
  /** The preparing starts a caller already read, so it and this list see one snapshot. */
  preparing?: readonly PreparingStart[]
): Promise<PreparationLostQueueItem[]> {
  const items: PreparationLostQueueItem[] = [];
  for (const start of preparing ?? (await store.listPreparingStarts())) {
    if (start.preparer === null || !isOwnerProvablyGone(start.preparer)) continue;
    const { receiptId, bindingId, hostId, workflow, itemKey, ownerId, codebase } = start;
    const receipt = await store.getStartReceipt(receiptId);
    const unread = receipt?.damagedBindings.find(found => found.bindingId === bindingId)?.error;
    const binding = receipt?.bindings.find(found => found.bindingId === bindingId);
    if (unread === undefined && (binding?.status !== 'preparing' || binding.ownerId !== ownerId))
      continue;
    items.push({
      kind: 'preparation_lost',
      ref: preparingItemRef(receiptId, bindingId),
      project:
        codebase === null
          ? null
          : projectRef(projectKeyForCodebase(codebase, codebase.default_cwd), codebase),
      ...(start.item === null ? {} : { item: start.item }),
      priority: (await withPriority(store, start.item)).priority,
      revision: 1,
      labels: {},
      pausedAt: start.claimedAt,
      start: { receiptId, bindingId, hostId, workflow, itemKey, ownerId, unread },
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
 */
export async function unreadableStartItems(
  store: UnreadableStartItemStore,
  failed: readonly FailedHostDrain[]
): Promise<UnreadableStartQueueItem[]> {
  const items: UnreadableStartQueueItem[] = [];
  for (const start of await store.listUnreadableQueuedStarts()) {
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
  'listUsageLimitedStarts' | 'getItem' | 'getItemPriority' | 'getCodebase' | 'getProjectByKey'
>;

/**
 * The queued starts a usage limit holds (`listUsageLimitedStarts`), as queue items for
 * `AttentionQueueSource.itemsWithoutRun`: each names its request, the limit (`limitFields`),
 * the reset and the paused run that waits for it. On its item and that item's project when its
 * item reads; otherwise in the project of the codebase its launch runs in.
 */
export async function usageLimitedStartItems(
  store: UsageLimitedStartItemStore
): Promise<Extract<AttentionQueueItem, { kind: 'usage_limited_start' }>[]> {
  const items: Extract<AttentionQueueItem, { kind: 'usage_limited_start' }>[] = [];
  for (const start of await store.listUsageLimitedStarts()) {
    const { item, priority } = await queueItemOf(store, start.itemId);
    const codebase = item === null ? await store.getCodebase(start.codebaseId) : null;
    items.push({
      kind: 'usage_limited_start',
      ref: usageLimitedStartRef(start.requestId),
      project:
        item !== null
          ? await itemProject(store, item)
          : codebase === null
            ? null
            : projectRef(projectKeyForCodebase(codebase, codebase.default_cwd), codebase),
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
 * The refused starts listed on their own item (`RefusedStart`) that still stop it, or per
 * binding when they name no item, as queue items, for `AttentionQueueSource.itemsWithoutRun`. The store decides which those are, an end
 * that holds on the item included; nothing here changes them.
 */
export async function refusedStartItems(
  store: RefusedStartItemStore
): Promise<RefusedStartQueueItem[]> {
  const items: RefusedStartQueueItem[] = [];
  for (const start of await store.listRefusedStarts()) {
    const { receiptId, bindingId, hostId, workflow, itemKey, refusal, codebase } = start;
    items.push({
      kind: 'refused_start',
      ref: refusedStartRef(receiptId, bindingId),
      project:
        codebase === null
          ? null
          : projectRef(projectKeyForCodebase(codebase, codebase.default_cwd), codebase),
      ...(start.item === null ? {} : { item: start.item }),
      priority: (await withPriority(store, start.item)).priority,
      revision: 1,
      labels: {},
      pausedAt: start.refusedAt,
      start: {
        receiptId,
        bindingId,
        hostId,
        workflow,
        itemKey,
        // The refusal as its row records it: its reason and the detail that goes with it.
        ...refusal,
        reasonText: refusalReasonText(refusal),
        ...(start.causedBy === null ? {} : { causedBy: start.causedBy }),
        ...(start.restartOf === null ? {} : { restartOf: start.restartOf }),
        retryable: start.retryable,
      },
    });
  }
  return items;
}

// Owned by `./wake-schedule-commands`; named here beside the waker list it heads.
export { WAKE_SCHEDULE_INSTALL_COMMAND };

/**
 * The commands that start a waker on a store of `kind`: the wake watcher job, or a server's
 * scheduler, which runs on the database store only (the server refuses `store: files`). The
 * one list every surface names a waker from: the `no_waker` item's `wakeWith`, and an
 * answer's or signal's `not_scheduled` continuation. Asked by a server running with
 * `--no-wake` (`noWakeServer`), it leaves `archon serve` out: that server is the install's
 * server, and it is the one that wakes no runs.
 */
export function wakerCommands(
  kind: WorkflowStoreKind,
  { noWakeServer = false }: { noWakeServer?: boolean } = {}
): string[] {
  return kind === 'files' || noWakeServer
    ? [WAKE_SCHEDULE_INSTALL_COMMAND]
    : [WAKE_SCHEDULE_INSTALL_COMMAND, 'archon serve'];
}

/**
 * That this install provably has no waker that can pass, as a host judges it from the
 * records wakers write: `lastPass` is when the gone watch or server last recorded a pass, or
 * null when no watch or server record exists.
 */
export interface WakerAbsence {
  lastPass: string | null;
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

/** What a host supplies for the `no_waker` item. */
export interface NoWakerSource {
  /** Undefined while a waker may still pass, which lists nothing. */
  absence(now: Date): Promise<WakerAbsence | undefined>;
  /** Every due continuation a wake pass would take, in its order: the pass's own rule. */
  due(now: Date): Promise<WorkflowRun[]>;
  /**
   * The commands that start a waker, as this host names them (`wakerCommands` for its store
   * and host). Read only once no waker passes.
   */
  wakeWith(): Promise<string[]>;
}

/** The install's due continuations no waker passes, as one queue item. */
export type NoWakerQueueItem = Extract<AttentionQueueItem, { kind: 'no_waker' }>;

/**
 * The due continuations no waker resumes, as the install's one queue item, for
 * `AttentionQueueSource.itemsWithoutRun`. Due is every continuation a wake pass would take,
 * by the pass's own rule (`NoWakerSource.due`), so the two cannot disagree; it is read only
 * once no waker passes. Once a waker passes, or resumes the runs, the next read lists nothing.
 */
export async function noWakerItems(
  store: Pick<IWorkflowStore, 'getCodebase'>,
  source: NoWakerSource,
  now = new Date()
): Promise<NoWakerQueueItem[]> {
  const absent = await source.absence(now);
  if (absent === undefined) return [];
  const codebases: CodebaseCache = new Map();
  const continuations: NoWakerQueueItem['continuations'] = [];
  for (const run of await source.due(now))
    continuations.push({
      runId: run.id,
      workflow: run.workflow_name,
      project: await runProject({ store }, run, codebases),
    });
  if (continuations.length === 0) return [];
  return [
    {
      kind: 'no_waker',
      ref: NO_WAKER_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      continuations,
      lastPass: absent.lastPass,
      wakeWith: await source.wakeWith(),
    },
  ];
}
