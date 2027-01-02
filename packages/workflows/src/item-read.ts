/**
 * The read of one item (`itemGet`): its runs, its starts that have no run yet,
 * the questions open in its runs, the answers recorded in them with the rulings recorded
 * on the item, each oldest first, and the links from and to it. Its starts still waiting
 * are listed with the queue order recorded for them, and its refused starts beside them. A
 * start waiting or refused because another run of its workflow works the item names that
 * run (`item-hold`). It computes no stage and stores nothing. Two states are derived here on
 * every read: where the item stands (`standing`), so each reader places the item the same
 * way, and a work order's, from its members (`work-order.ts`).
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import {
  attentionQueueItemSchema,
  isHeldByRun,
  type AttentionQueueSource,
} from './attention-queue';
import { compareAge } from './attention-query';
import {
  attentionDegradedSchema,
  splitAttentionRead,
  type AttentionDegraded,
  type IdentifiedAttentionDegraded,
} from './schemas/attention-degraded';
import {
  heldStartsOn,
  heldStartUnplacedSchema,
  itemHeldStartSchema,
  itemWithdrawnStartSchema,
  itemPreparingStartSchema,
  preparingStartsOn,
  unplacedHeldStarts,
} from './schemas/item-held-start';
import { operatorPause, operatorPauseSchema } from './schemas/operator-pause';
import { itemLinkDegradedSchema, itemReadLinkSchema, itemReadLink } from './schemas/item-link';
import { itemRulingDegradedSchema } from './schemas/item-ruling';
import {
  itemMergeDegradedSchema,
  itemMergeSchema,
  type ItemMergeDegraded,
} from './schemas/item-merge';
import { itemPullRequestSchema } from './schemas/item-pull-request';
import { itemLandingUnresolvedSchema, resolvedItemLandingSchema } from './schemas/item-landing';
import {
  itemRunConfigDegradedSchema,
  itemRunConfigView,
  itemRunConfigViewSchema,
} from './schemas/item-run-config';
import { observesItemRecorded, startMovesItem } from './schemas/item-role';
import { ENGINE_RECORD_SURFACE } from './schemas/record-surface';
import { itemPrioritySchema } from './schemas/item-priority';
import { itemEndDegradedSchema, itemEndSchema } from './schemas/item-end';
import { readRunItemId } from './item-of-run';
import { ItemLandingUnresolvedError, resolveItemLanding } from './item-landing';
import { itemDependencySchema, readDependsOn, type ItemDependency } from './item-depends-on';
import { readWorkOrder } from './work-order';
import { workOrderMemberUnreadableSchema, workOrderSchema } from './schemas/work-order';
import { itemWaitAboutSchema, itemWaitSubjectSchema } from './schemas/item-wait';
import { workflowItemSchema, type WorkflowItem, type WorkflowRun } from './schemas/workflow-run';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { awaitingExecutionSchema } from './schemas/start-executor';
import { holdSchema } from './schemas/hold';
import { registeredProjectSchema } from './schemas/registered-project';
import {
  PR_HEAD_METADATA_KEY,
  prHeadRunMetadataSchema,
  queuedItemStartSchema,
  type QueuedItemStart,
  readResourceStartReceiptId,
  startCause,
  startCauseSchema,
} from './schemas/resource-start';
import { itemsLimitSchema } from './schemas/items-limit';
import { runLimitSchema } from './schemas/run-limit';
import { itemsLimitOf } from './store/drain-reports';
import type { IWorkflowStore } from './store';
import {
  awaitingExecution,
  type StartExecutorObserver,
  type ResourceStartRequestInspection,
} from './resource-start-store';
import { readCompletedRunResult, resultCommitOf } from './run-result';
import { getTerminalRecord } from './terminal-record';
import { changeSizeSchema } from './schemas/change-size';
import {
  readItemStopped,
  stoppedLimitSchema,
  stoppedWaitSchema,
  storedStoppedRefusalSchema,
  triggerFileReportSchema,
} from './schemas/run-metadata';
import { capacityWaitSchema, readCapacityWaitNow } from './capacity-wait';
import { readChangeSize } from './change-size';
import { runFields, runFieldsSchema, runRowSpend, runRowSpendSchema } from './run-fields';
import { itemStartLimitSchema, type LimitBindingsReader, withLimitBindings } from './start-limit';
import { openInInstall, openPerItem, type OpenOn } from './item-open';
import { readParts } from './item-parts';
import { itemStanding, itemStandingSchema, type ItemStanding } from './item-standing';
import {
  ITEM_ANSWER_EVENT_TYPES,
  itemAnswerSchema,
  itemAnswerTimeline,
  itemRunTree,
} from './item-answers';
import { itemHeldBehindSchema, itemHolds, type ItemHeldBehind } from './item-held-behind';
import { recordedSpendSchema } from './schemas/run-usage-report';
import { readItemUsage, type RunUsageReadStore } from './run-usage-read';

// Parts of the item read's shape, owned where they are built.
export type { ItemAnswer } from './item-answers';
export type { ItemHeldBehind } from './item-held-behind';

export const windowItemRunSchema = runFieldsSchema.extend({
  /** Whether this run observes its item rather than acting as one of its steps. */
  observes: z.boolean(),
  /**
   * What started the run, read from the start receipt its start recorded: a run that
   * ended (on this item or one linked to it), the settling of a run's asks, a node that
   * fired it, or another trigger source. Null for a start by hand, which has no receipt.
   */
  cause: startCauseSchema.nullable(),
  /** Set while the run's start is admitted but no executor has claimed it. */
  awaitingExecution: awaitingExecutionSchema.nullable(),
  /**
   * The name of the start limit the run's start counted under (its binding's `limit`), or
   * null when it counted under none. A run finds where its limit stands in the item read's
   * `startLimits` under this name. `left: 0` allows no further start; starts already queued
   * under the limit are counted in `used` and still run.
   */
  startLimit: z.string().nullable(),
  spend: runRowSpendSchema,
  /**
   * Set while the run is a pending start waiting for another run of its workflow on the
   * item, and kept on a sub-run that was refused for it, which is cancelled.
   */
  heldBehind: itemHeldBehindSchema.nullable(),
  /**
   * The resource a paused run that is ready to continue waits for, with the runs that hold it or
   * the paused run that goes first. Null for a run no other run keeps out, and absent when it
   * could not be read.
   */
  capacityWait: capacityWaitSchema.nullable().optional(),
  /**
   * An operator's pause: requested on a running run, which pauses once what it runs now
   * finishes, or the pause a paused run is in. Null otherwise.
   */
  operatorPause: operatorPauseSchema.nullable(),
  /**
   * The run completed with a readable `returns:` value: the value a `result_of` input
   * naming its workflow reads while it is the latest completed run. Read it with
   * `runResult(id)` in `archon:script`, or at `result.value` in `archon workflow get <id> --json`
   * and the `runGet` operation.
   */
  hasResult: z.boolean(),
  /**
   * The commit the run's result holds at, which an `at: checkout` input matches: the clean
   * checkout its `returns:` node completed on, unchanged when the run completed. Null when the
   * run has not completed, its result holds at no commit, or it was recorded before results
   * held at commits.
   */
  resultCommit: z.string().nullable(),
  /** The change the run ended with, as `archon item get` prints it; null when unknown, never zero. */
  changeSize: changeSizeSchema.nullable(),
  /**
   * The pull request and head commit a `checkout: pr-head` start checked out, with the ref it
   * was fetched through, as the forge reported them when the start was prepared. It is not
   * updated when the pull request's head moves later. Null for any other start.
   */
  prHead: prHeadRunMetadataSchema.nullable(),
  /**
   * The trigger files that may have bound the run's end and did not read when it completed
   * (`item_stopped.handOffIncomplete`), kept here after a later step hides its stop.
   */
  handOffIncomplete: z.array(triggerFileReportSchema).optional(),
  /**
   * The starts the run's end caused that its stop (`item_stopped`) records as refused: at its
   * start limit (`limit`) or before launch (`refused`). A record, not a standing: it stays while
   * an open ask or wait holds the stop back and after a later step moves the item on (a grant
   * leaves `limit` set). Whether a refusal still stops the item is the attention queue's
   * `stopped` item. Absent when the stop records neither.
   */
  stopRecord: z
    .object({
      limit: stoppedLimitSchema.optional(),
      refused: z.array(storedStoppedRefusalSchema).optional(),
      waitClosed: stoppedWaitSchema.optional(),
    })
    .optional(),
});
export type WindowItemRun = z.infer<typeof windowItemRunSchema>;

/**
 * A start on the item still waiting for admission, which has no run yet. `heldBehind` names the run
 * of its workflow that holds the item now, when one does; null when it waits for capacity or its
 * checkout only, or its workflow does not read. `waitsForRunLimit`: only the run limit holds it now
 * (`RunLimitState.waiting`). `waitsForItemsLimit`: the items limit of its resource, while that holds
 * it, else null. `movesItem`: it moves the item, as `startMovesItem` (not an observer).
 */
export const itemQueuedStartSchema = queuedItemStartSchema.extend({
  heldBehind: itemHeldBehindSchema.nullable(),
  waitsForRunLimit: z.boolean(),
  waitsForItemsLimit: itemsLimitSchema.nullable(),
  movesItem: z.boolean(),
});
export type ItemQueuedStart = z.infer<typeof itemQueuedStartSchema>;

/**
 * A start on the item that was refused (its binding's `overlap: skip`) and has no run.
 * `heldBehind` names the run of its workflow on the item it was refused for; null when it
 * was refused for capacity or its checkout instead. `workflow` is null when the stored
 * launch does not read.
 */
export const itemSkippedStartSchema = z.object({
  requestId: z.string(),
  workflow: z.string().nullable(),
  resource: z.string(),
  heldBehind: itemHeldBehindSchema.nullable(),
});
export type ItemSkippedStart = z.infer<typeof itemSkippedStartSchema>;

/** An open wait on the item, as the item read lists it. */
export const itemOpenWaitSchema = z.object({
  event: z.string(),
  about: itemWaitAboutSchema,
  subject: itemWaitSubjectSchema.nullable(),
  /** The commit a wait about a branch counts from; null when it names none. */
  sinceCommit: z.string().nullable(),
  workflow: z.string(),
  runId: z.string(),
  waitingSince: z.string().datetime(),
  deadline: z.string().datetime(),
  overdue: z.boolean(),
  /** Why the wait cannot end at the moment; absent when no source reported a reason. */
  cannotEndReason: z.string().optional(),
});

/**
 * An item and what is recorded about it. `project` is the registered project that has the
 * item's `projectKey` now, null when none does. `runs` are the item's own readable runs; a `workflow:`
 * child is left to `workflow get` on its parent. `questions` and `answers` come from the whole run
 * tree, because a question is often asked inside a child; each names the run that holds it.
 * `queued` are the item's starts still waiting, which have no run yet; `archon start withdraw
 * --start <startId>` withdraws one. `skipped` are its refused starts. `withdrawn` are
 * its starts withdrawn before they ran, which do not count toward `standing`. `holds` are the holds that keep a
 * new start on the item now (`keepingHolds`): on the install, its project, the item or an item it
 * is `part_of`, that no allow excepts; empty when none does. `held` are the item's trigger starts
 * not yet prepared into `queued` or a run: kept by those holds, else waiting for their host's next
 * drain. `preparing` are its trigger starts a process is preparing now
 * (`itemPreparingStartSchema`). `runLimit`: see `RunLimit`. `degraded` names each part that could
 * not be read: one of the item's own runs, a paused run the queue could not read (`run_unreadable`,
 * by `runId`), a ruling (`ruling_unreadable`, by `rulingId`), a link (`link_unreadable`, by
 * `linkId`), or the merge (`merge_unreadable`), or where the item lands (`landing_unresolved`), or
 * its run config, or a held start naming its key that could not be placed in a project
 * (`held_start_unplaced`). The
 * rest still reads. `merged` is the merge the forge reported for the item's change, recorded once;
 * null while none is recorded or when its row could not be read. `pullRequest` is the item's current
 * pull request as recorded; `merged: false` on it does not mean open. `landing` is the branch a fresh
 * run on the item is cut from and proposes against, and where it came from: the item's own record,
 * or the nearest item it is `part_of`. Null when neither records one, or when it cannot be
 * resolved. The read does not check that the branch is on the remote; a run does when it starts.
 * `runConfig` is the run config the item carries (`schemas/item-run-config.ts`), null while it
 * records none or its row does not read (`run_config_unreadable`).
 * `priority` says the item's queued starts go ahead of ordinary ones (`schemas/item-priority.ts`):
 * its own, or from the items it is `part_of`; null when it has none. `ended` is the operator's end
 * of the item while it holds (`schemas/item-end.ts`): the item is at rest until a run on it starts
 * or resumes after the end, or a start waits on it in `queued` or `held`. Null when the item was
 * never ended, the end no longer holds, or its row could not be read (`end_unreadable`, by
 * `endId`). `workOrder`: see `WorkOrder`; null when nothing is `part_of` the item, and a member
 * part that could not be read is `member_unreadable`. `dependsOn`: see `ItemDependency`. `waits`
 * are what the item waits for outside Archon: the open waits completed runs left on it
 * (`returns.waits`), each with when it opened and fell due, `overdue` once that time has
 * passed, and `cannotEndReason` while no event source can read or settle it. An overdue
 * set is also among `questions`. `startLimits` are the start limits bindings counted on the item,
 * each with its count (`startLimitStanding`) and the trigger files under it; at `left: 0` the next
 * start is refused, and the refusal is on its receipt (`start inspect`).
 * `standing` is where the item stands: see `itemStandingSchema`.
 */
export const windowItemSchema = z.object({
  item: workflowItemSchema,
  project: registeredProjectSchema.nullable(),
  standing: itemStandingSchema,
  runs: z.array(windowItemRunSchema),
  queued: z.array(itemQueuedStartSchema),
  skipped: z.array(itemSkippedStartSchema),
  withdrawn: z.array(itemWithdrawnStartSchema),
  holds: z.array(holdSchema),
  held: z.array(itemHeldStartSchema),
  preparing: z.array(itemPreparingStartSchema),
  runLimit: runLimitSchema.nullable(),
  startLimits: z.array(itemStartLimitSchema),
  waits: z.array(itemOpenWaitSchema),
  questions: z.array(attentionQueueItemSchema),
  answers: z.array(itemAnswerSchema),
  links: z.array(itemReadLinkSchema),
  merged: itemMergeSchema.nullable(),
  pullRequest: itemPullRequestSchema,
  landing: resolvedItemLandingSchema.nullable(),
  runConfig: itemRunConfigViewSchema.nullable(),
  priority: itemPrioritySchema.nullable(),
  ended: itemEndSchema.nullable(),
  workOrder: workOrderSchema.nullable(),
  dependsOn: z.array(itemDependencySchema),
  degraded: z.array(
    z.discriminatedUnion('reason', [
      attentionDegradedSchema,
      itemRulingDegradedSchema,
      itemMergeDegradedSchema,
      itemLinkDegradedSchema,
      itemLandingUnresolvedSchema,
      itemRunConfigDegradedSchema,
      itemEndDegradedSchema,
      workOrderMemberUnreadableSchema,
      heldStartUnplacedSchema,
    ])
  ),
});
export type WindowItem = z.infer<typeof windowItemSchema>;

/**
 * What is recorded on an item, with its runs' own fields: a `WindowItem` without the parts read
 * for each run and start. A reader of many items' figures (`item-metrics.ts`) stops here.
 */
export type ItemRecord = Omit<
  WindowItem,
  | 'project'
  | 'standing'
  | 'runs'
  | 'queued'
  | 'skipped'
  | 'withdrawn'
  | 'pullRequest'
  | 'runLimit'
  | 'startLimits'
> & { runs: z.infer<typeof runFieldsSchema>[] };

export const itemRunSchema = windowItemRunSchema.extend({ spend: recordedSpendSchema });
export type ItemRun = z.infer<typeof itemRunSchema>;

/**
 * One item read by itself: what a window lists, and what its runs spent with what each figure's
 * coverage can claim. Coverage reads every node event of the item's runs, so a window, which
 * reads many items, does not carry it. The item's `spend` adds up its own runs. Its `gaps` name
 * only own runs that could not be read; every other gap stands under its run.
 */
export const itemReadSchema = windowItemSchema.extend({
  spend: recordedSpendSchema,
  runs: z.array(itemRunSchema),
});
export type ItemRead = z.infer<typeof itemReadSchema>;

export interface ItemReadSource extends AttentionQueueSource {
  store: AttentionQueueSource['store'] &
    RunUsageReadStore &
    Pick<
      IWorkflowStore,
      | 'getItemRuns'
      | 'getProjectByKey'
      | 'listEventsForRuns'
      | 'listItemRulings'
      | 'getItemMerge'
      | 'listItemPullRequests'
      | 'getItemLanding'
      | 'getItemRunConfig'
      | 'getItemPriority'
      | 'getHoldingItemEnd'
      | 'listItemLinks'
      | 'listItemAsks'
      | 'listOpenItemWaits'
      | 'getStartReceipt'
      | 'getResourceStartRequest'
      | 'listQueuedItemStarts'
      | 'listSkippedItemStarts'
      | 'listWithdrawnItemStarts'
      | 'readItemStartLimits'
      | 'listHolds'
      | 'listResourceSlots'
      | 'holdsKeeping'
      | 'listHeldItemStarts'
      | 'listAllHeldItemStarts'
      | 'listPreparingStarts'
      | 'getRunLimit'
      | 'listItemsLimitedStarts'
    >;
  /** Observes an awaiting start's executor; without it, the start reads `unknown`. */
  startExecutor?: StartExecutorObserver;
  limitBindings?: LimitBindingsReader;
}

function readResult(
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Pick<WindowItemRun, 'hasResult' | 'resultCommit'> {
  try {
    return {
      hasResult: readCompletedRunResult(run, events).kind === 'result',
      resultCommit:
        run.status === 'completed' ? resultCommitOf(getTerminalRecord(run.status, events)) : null,
    };
  } catch (error) {
    // One unreadable record must not fail the whole item read.
    createLogger('workflow.item-read').warn(
      { err: error, workflowRunId: run.id },
      'item_read.terminal_record_unreadable'
    );
    tellOperator(`How run ${run.id} ended could not be read: ${(error as Error).message}`);
    return { hasResult: false, resultCommit: null };
  }
}

/** The `workflow_completed` events of the completed runs, which hold their results. */
async function completionEvents(
  source: ItemReadSource,
  runs: readonly WorkflowRun[]
): Promise<ReadonlyMap<string, WorkflowEventRow[]>> {
  const completedIds = runs.filter(run => run.status === 'completed').map(run => run.id);
  if (completedIds.length === 0) return new Map();
  return source.store.listEventsForRuns(completedIds, ['workflow_completed']);
}

async function itemRun(
  source: ItemReadSource,
  run: WorkflowRun,
  request: ResourceStartRequestInspection | null,
  heldBehind: ItemHeldBehind | null,
  terminalEvents: ReadonlyMap<string, WorkflowEventRow[]>,
  startLimit: string | null
): Promise<WindowItemRun> {
  // The receipt stays the one owner of why a start happened; this only reads it.
  const receiptId = readResourceStartReceiptId(run.metadata);
  const receipt = receiptId ? await source.store.getStartReceipt(receiptId) : null;
  return {
    ...runFields(run),
    observes: observesItemRecorded(run.metadata),
    cause: receipt ? startCause(receipt) : null,
    awaitingExecution: await awaitingExecution(request, run, source.startExecutor),
    startLimit,
    spend: runRowSpend(run),
    heldBehind,
    capacityWait: await readCapacityWaitNow(source.store, run),
    operatorPause: operatorPause(run),
    ...readResult(run, terminalEvents.get(run.id) ?? []),
    changeSize: readChangeSize(run),
    // One run's unreadable record must not fail the whole item read; that run's own start
    // refuses on it (`readPrHead`).
    prHead: prHeadRunMetadataSchema.safeParse(run.metadata?.[PR_HEAD_METADATA_KEY]).data ?? null,
    ...stopRecordOf(run),
  };
}

/** What the run's stop recorded about the starts its end caused; empty when it recorded none. */
function stopRecordOf(run: WorkflowRun): Pick<WindowItemRun, 'stopRecord' | 'handOffIncomplete'> {
  const { limit, refused, handOffIncomplete, waitClosed } = readItemStopped(run.metadata) ?? {};
  return {
    ...(limit || refused || waitClosed ? { stopRecord: { limit, refused, waitClosed } } : {}),
    ...(handOffIncomplete ? { handOffIncomplete } : {}),
  };
}

/**
 * The item `key` names in project `projectKey` and its own runs, in start order: the one
 * read of an item's runs, for the item read and for every verb that acts on an item.
 * `degraded` names each own run whose row could not be read. Null when there is no such item.
 */
export async function readItemRuns(
  store: Pick<IWorkflowStore, 'getItemRuns'>,
  projectKey: string,
  key: string
): Promise<{
  item: WorkflowItem;
  runs: WorkflowRun[];
  degraded: IdentifiedAttentionDegraded[];
  descendantIds: string[];
} | null> {
  const found = await store.getItemRuns(projectKey, key);
  if (found === null) return null;
  const { values, degraded } = splitAttentionRead(found.runs);
  return { item: found.item, runs: values, degraded, descendantIds: found.descendantIds };
}

function distinctByRun(reports: readonly AttentionDegraded[]): AttentionDegraded[] {
  return reports.filter(
    (report, index) => reports.findIndex(other => other.runId === report.runId) === index
  );
}

/** Read the item `key` names in project `projectKey`; null when there is no such item. */
export async function readItem(
  source: ItemReadSource,
  projectKey: string,
  key: string
): Promise<ItemRead | null> {
  const found = await readItemRuns(source.store, projectKey, key);
  if (found === null) return null;
  const placed = await placeItem(source, found.item, await readOneItemFacts(source));
  if (placed === null) return null;
  const read = await placed.read();
  const usage = await readItemUsage(
    source.store,
    placed.own.values,
    placed.own.degraded.map(report => report.runId)
  );
  return {
    ...read,
    spend: { ...usage.aggregate.totals, coverage: usage.aggregate.coverage },
    // `read` lists the item's own runs in the order `placed` holds them.
    runs: read.runs.map((run, index) => {
      const { totals, coverage } = usage.reports[index];
      return { ...run, spend: { ...totals, coverage } };
    }),
  };
}

/**
 * What placing items takes from the install, for any number of items: the holds and allows set,
 * the run limit, the starts an items limit holds and what is open, as `open` reads it.
 */
async function installFacts(source: ItemReadSource, open: () => OpenOn | Promise<OpenOn>) {
  return {
    holds: await source.store.listHolds(),
    runLimit: await source.store.getRunLimit(),
    itemsLimited: await source.store.listItemsLimitedStarts(),
    openOn: await open(),
    // Shared by every placement of this read, so a part is placed once (`readParts`).
    partsDone: new Map<string, boolean>(),
    // By item id, so an item placed as a row and again as a linked item is read once.
    itemReads: new Map<string, ReturnType<typeof readPlacementFacts>>(),
  };
}
type InstallFacts = Awaited<ReturnType<typeof installFacts>>;

/** The facts a read of many items places them by. */
export const readInstallFacts = (source: ItemReadSource): Promise<InstallFacts> =>
  installFacts(source, () => openInInstall(source));

/** The facts one item is placed by. */
const readOneItemFacts = (source: ItemReadSource): Promise<InstallFacts> =>
  installFacts(source, () =>
    openPerItem(source, item => readItemRuns(source.store, item.projectKey, item.key))
  );

/**
 * The reads that place an item and do not depend on how it was reached: its runs, queued
 * starts, waits, merge, links and end. Where it stands also depends on its linked items, and
 * a cycle of links makes that depend on the path (`readParts`), so only these are shared.
 */
async function readPlacementFacts(source: ItemReadSource, item: WorkflowItem) {
  // An admitted start shows in both queued and runs (its run id is its request id) and is
  // listed once as a run.
  const waiting = await source.store.listQueuedItemStarts(item.id);
  const found = await readItemRuns(source.store, item.projectKey, item.key);
  if (found === null) return null;
  const waits = await source.store.listOpenItemWaits(found.item.id);
  const merge = await source.store.getItemMerge(found.item.id);
  const linkReads = await source.store.listItemLinks(found.item.id);
  const end = await source.store.getHoldingItemEnd(found.item.id);
  return { waiting, found, waits, merge, linkReads, end };
}

/** Where the item lands, through the resolver a run uses; a resolution error is reported, not thrown. */
async function readLanding(source: ItemReadSource, item: WorkflowItem) {
  try {
    return { landing: await resolveItemLanding(source.store, item), degraded: [] };
  } catch (error) {
    if (!(error instanceof ItemLandingUnresolvedError)) throw error;
    return {
      landing: null,
      degraded: [
        {
          type: 'degraded' as const,
          reason: 'landing_unresolved' as const,
          message: error.message,
        },
      ],
    };
  }
}

type EndRead = Awaited<ReturnType<ItemReadSource['store']['getHoldingItemEnd']>>;

/**
 * The facts on the item itself: rulings, links, merge, landing, priority, end, work
 * order, dependsOn.
 * The merge, the links, the end and what it depends on are read by `placeItem`, which needs
 * them to place the item, and passed in so each is read once.
 */
async function readItemFacts(
  source: ItemReadSource,
  item: WorkflowItem,
  merge: Awaited<ReturnType<ItemReadSource['store']['getItemMerge']>>,
  linkReads: Awaited<ReturnType<ItemReadSource['store']['listItemLinks']>>,
  end: EndRead,
  /** What the item depends on (`readDependsOn`), read once to place it. */
  dependsOn: ItemDependency[]
) {
  const itemId = item.id;
  const rulingReads = await source.store.listItemRulings(itemId);
  const unreadableRulings = rulingReads.filter(read => 'type' in read);
  const rulings = rulingReads.flatMap(read => ('type' in read ? [] : [read]));
  const unreadableLinks = linkReads.filter(read => 'type' in read);
  const links = linkReads.flatMap(read => ('type' in read ? [] : [itemReadLink(itemId, read)]));
  const unreadableMerge: ItemMergeDegraded[] = merge !== null && 'type' in merge ? [merge] : [];
  const landing = await readLanding(source, item);
  const runConfig = await source.store.getItemRunConfig(itemId);
  // An unreadable end is reported, not thrown.
  const unreadableEnd = end !== null && 'type' in end ? [end] : [];
  const workOrder = await readWorkOrder(source.store, item, linkReads);
  return {
    rulings,
    links,
    merged: merge !== null && !('type' in merge) ? merge : null,
    landing: landing.landing,
    runConfig: runConfig !== null && !('type' in runConfig) ? itemRunConfigView(runConfig) : null,
    priority: await source.store.getItemPriority(itemId),
    ended: end !== null && !('type' in end) ? end : null,
    workOrder: workOrder.workOrder,
    dependsOn,
    degraded: [
      ...unreadableRulings,
      ...unreadableMerge,
      ...unreadableLinks,
      ...landing.degraded,
      ...(runConfig !== null && 'type' in runConfig ? [runConfig] : []),
      ...unreadableEnd,
      ...workOrder.degraded,
    ],
  };
}

/** What is open on a placed item, as `WindowItem` lists each part, with no further read. */
type PlacedFacts = Pick<
  WindowItem,
  'item' | 'questions' | 'waits' | 'dependsOn' | 'held' | 'preparing' | 'holds'
> & { queued: QueuedItemStart[]; degraded: AttentionDegraded[] };

/**
 * Where the item stands, from the few reads that decide it (`facts`), and `read` for the rest
 * of the item, built on `record` (`ItemRecord`). A reader of many items reads the rest only of
 * those it shows whole (`item-window.ts`), or of none (`item-list.ts`). Null when the item has
 * gone from the store.
 */
export async function placeItem(
  source: ItemReadSource,
  item: WorkflowItem,
  install: InstallFacts,
  /**
   * Null for the item itself. For an item linked to it, placed only to ask whether it stands
   * `done`: the items whose links are being placed, so a cycle of links ends.
   */
  visiting: ReadonlySet<string> | null = null
): Promise<{
  standing: ItemStanding;
  /** The run `standing.runId` names, for a reader that orders or filters items by it. */
  run: WorkflowRun | undefined;
  /** The item's own runs, and those that could not be read. */
  own: { values: WorkflowRun[]; degraded: IdentifiedAttentionDegraded[] };
  /** What the item was placed by: what is open on it, and its runs that could not be read. */
  facts: PlacedFacts;
  record: () => Promise<ItemRecord>;
  read: () => Promise<WindowItem>;
  /** A cycle of links was cut short in placing it (`readParts`). */
  cut: boolean;
} | null> {
  const { runLimit } = install;
  // Read for the item only while a hold is set: with none, nothing keeps it.
  const holdsOnItem =
    install.holds.holds.length === 0
      ? []
      : await source.store.holdsKeeping({ projectKey: item.projectKey, itemKey: item.key });
  const open = await install.openOn(item);
  const held = heldStartsOn(open.held, item);
  const unplacedHeld = unplacedHeldStarts(open.held, item.key);
  const preparing = preparingStartsOn(open.preparing, item);
  const reading = install.itemReads.get(item.id) ?? readPlacementFacts(source, item);
  install.itemReads.set(item.id, reading);
  const placing = await reading;
  if (placing === null) return null;
  const { waiting, found, merge, linkReads, end } = placing;
  const own = { values: found.runs, degraded: found.degraded };
  const tree = new Set(itemRunTree(found));
  const { values, degraded } = open.queue;
  // An ask no run holds belongs to the item it was left on.
  const questions = values
    .filter(question =>
      isHeldByRun(question) ? tree.has(question.run.id) : question.item?.id === found.item.id
    )
    .sort(compareAge);
  const queuedStarts = waiting.filter(start => !tree.has(start.requestId));
  const waits = placing.waits.map(wait => ({
    event: wait.event,
    about: wait.about,
    subject: wait.subject,
    sinceCommit: wait.sinceCommit,
    workflow: wait.workflowName,
    runId: wait.runId,
    waitingSince: wait.openedAt,
    deadline: wait.deadlineAt,
    overdue: Date.parse(wait.deadlineAt) <= Date.now(),
    ...(wait.cannotEndReason === null ? {} : { cannotEndReason: wait.cannotEndReason }),
  }));
  const { cut, parts } = await readParts(
    source.store,
    found.item,
    linkReads,
    visiting ?? new Set(),
    (other, inside) =>
      placeItem(source, other, install, inside).then(place => ({
        done: place?.standing.state === 'done',
        cut: place?.cut ?? false,
      })),
    install.partsDone
  );
  // A part is placed only to ask whether it stands `done`, which its parts, merge and end
  // decide before what it depends on is looked at (`itemStanding`): reading its dependencies
  // there could only multiply the reads (#286).
  const dependsOn =
    visiting === null ? await readDependsOn(source.store, found.item.id, linkReads) : [];
  const standing = itemStanding({
    runs: own.values,
    queued: queuedStarts,
    // A start being prepared waits for admission as a held one does.
    held: [...held, ...preparing],
    waits,
    questions,
    // A merge row that does not read still says the change merged.
    merged: merge !== null,
    // An end row that does not read does not hold: the item stands as it would without it.
    ended:
      end === null || 'type' in end
        ? null
        : end.via === ENGINE_RECORD_SURFACE
          ? 'outcome'
          : 'operator',
    parts,
    dependsOn,
  });
  const facts: PlacedFacts = {
    item: found.item,
    questions,
    waits,
    dependsOn,
    queued: queuedStarts,
    held,
    preparing,
    holds: holdsOnItem,
    degraded: distinctByRun([
      ...own.degraded,
      ...degraded.filter(report => tree.has(report.runId)),
    ]),
  };
  const record = async (): Promise<ItemRecord> => {
    const events =
      tree.size === 0
        ? new Map<string, WorkflowEventRow[]>()
        : await source.store.listEventsForRuns([...tree], ITEM_ANSWER_EVENT_TYPES);
    const {
      rulings,
      degraded: factsDegraded,
      ...itemFacts
    } = await readItemFacts(source, found.item, merge, linkReads, end, dependsOn);
    const askReads = await source.store.listItemAsks(found.item.id);
    const asks = splitAttentionRead(askReads);
    // An unreadable ruling or ask is reported in `degraded`, so `unreadable` adds nothing here.
    const { answers } = itemAnswerTimeline({
      events: [...events.values()].flat(),
      rulings,
      asks: askReads,
    });
    return {
      ...facts,
      runs: own.values.map(runFields),
      answers,
      ...itemFacts,
      // A paused item run the store could not read is in both reports, and an unreadable
      // open ask in the queue's and the item's; list each run once.
      degraded: [
        ...distinctByRun([...facts.degraded, ...asks.degraded]),
        ...factsDegraded,
        ...unplacedHeld,
      ],
    };
  };
  const read = async (): Promise<WindowItem> => {
    const recorded = await record();
    const terminalEvents = await completionEvents(source, own.values);
    const holds = await itemHolds(source, found.item.id, own.values);
    const startLimits = await source.store.readItemStartLimits(found.item.id);
    const queued: ItemQueuedStart[] = [];
    for (const start of queuedStarts)
      queued.push({
        ...start,
        heldBehind: (await holds.queuedHeldBehind(start)) ?? null,
        waitsForRunLimit: runLimit?.waiting.includes(start.requestId) ?? false,
        waitsForItemsLimit: itemsLimitOf(install.itemsLimited, start.requestId),
        movesItem: startMovesItem(start),
      });
    const skipped: ItemSkippedStart[] = [];
    for (const start of await source.store.listSkippedItemStarts(found.item.id))
      skipped.push({
        requestId: start.requestId,
        workflow: start.workflow,
        resource: start.resource,
        heldBehind: (await holds.skippedHeldBehind(start)) ?? null,
      });
    return {
      ...recorded,
      project: await source.store.getProjectByKey(found.item.projectKey),
      pullRequest:
        (await source.store.listItemPullRequests([found.item.id])).get(found.item.id) ?? null,
      standing,
      runs: await Promise.all(
        own.values.map(async run =>
          itemRun(
            source,
            run,
            holds.request(run.id),
            (await holds.runHeldBehind(run)) ?? null,
            terminalEvents,
            startLimits.countedUnder[run.id] ?? null
          )
        )
      ),
      queued,
      skipped,
      withdrawn: await source.store.listWithdrawnItemStarts(found.item.id),
      runLimit: runLimit && { limit: runLimit.limit, live: runLimit.live },
      startLimits: await withLimitBindings(startLimits.limits, source.limitBindings),
    };
  };
  const run = own.values.find(({ id }) => id === standing.runId);
  return { standing, run, own, facts, record, read, cut };
}

/**
 * Read the item a run belongs to: the item of its root run, since a `workflow:`
 * child carries no item of its own. Null when the run is unknown or its root names no item.
 */
export async function readItemOfRun(
  source: ItemReadSource,
  runId: string
): Promise<ItemRead | null> {
  const item = await itemOfRun(source, runId);
  return item === null ? null : readItem(source, item.projectKey, item.key);
}

/** The item run `runId` belongs to as a window lists it, without its usage. */
export async function readWindowItemOfRun(
  source: ItemReadSource,
  runId: string
): Promise<WindowItem | null> {
  const item = await itemOfRun(source, runId);
  const placed =
    item === null ? null : await placeItem(source, item, await readOneItemFacts(source));
  return placed === null ? null : placed.read();
}

async function itemOfRun(source: ItemReadSource, runId: string): Promise<WorkflowItem | null> {
  const itemId = await readRunItemId(source.store, runId);
  return itemId === null ? null : source.store.getItem(itemId);
}
