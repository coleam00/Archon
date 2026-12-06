/**
 * IWorkflowStore - persistence port for workflow operations.
 *
 * Mirrors the IIsolationStore pattern from @archon/isolation.
 * SQL lives in @archon/core; append-only files live in @archon/workflows.
 * the workflow engine depends only on this narrow interface.
 *
 * The records and rules every store shares live in `./store/` by area and are
 * re-exported here, so this stays the one import path for the port.
 */
import type { AttentionRead } from './schemas/attention-degraded';
import type { IResourceStartStore } from './resource-start-store';
import type { LinkedRunEndedStart, SourceReceiptAcceptance } from './schemas/resource-start';
import type { CheckoutObservation } from './schemas/checkout-observation';
import type { ProviderEventQuery, ProviderEventRecord } from './schemas/provider-event';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { NodeFailureKind } from './schemas/node-execution';
import type { ExpectedApprovalGate } from './schemas/workflow-run';
import type { ListDashboardRunsOptions, DashboardRunsResult } from './schemas/workflow-run-listing';
import type {
  WorkflowRun,
  RunCompletedOutcome,
  WorkflowRunStatus,
  ApprovalContext,
  WorkflowAttentionWaitContext,
  WorkflowWaitContext,
  WorkflowNodeSession,
  WorkflowRunNodeSession,
} from './schemas';
import type { IStateDocumentStore } from './state-document-store';
import type { ItemAct } from './schemas/item-act';
import type {
  ItemAsk,
  ItemAskActInput,
  ItemAskCloseResult,
  StoredItemAsk,
} from './schemas/item-ask';
import type { AttentionAnswer } from './schemas/run-wait';
import type { ItemWait, ItemWaitsWithdrawResult, StoredItemWait } from './schemas/item-wait';
import type { AttentionAnswerWrite, AttentionLabelWrite } from './store/attention-writes';
import type {
  PauseCursor,
  ResumeClaimCursor,
  WorkflowResumeCursor,
} from './store/continuation-cursors';
import type { IWorkflowEventFeed } from './store/event-feed';
import type {
  GatePauseEventInput,
  GateResolutionEvent,
  NodeStateEventInput,
  ObservabilityEventInput,
  WorkflowEventInput,
  WorkflowEventType,
} from './store/event-types';
import type { DagResumeSnapshot } from './store/resume-snapshot';
import type { WorkflowRunFailureOptions } from './workflow-run-failure';
import type {
  DeletedWorkflowRun,
  FanOutCancelReason,
  RunEventRetention,
  RunEventRetentionBatch,
  RunFilesRetention,
  OperatorPauseRequest,
  SourceReleaseWrite,
  WorkflowCancellationEventDetails,
  WorkflowWaitCompletion,
  WorkflowWaitPause,
} from './store/run-writes';

export type { WorkflowNodeSession, WorkflowRunNodeSession } from './schemas';
export * from './store/attention-writes';
export * from './store/continuation-cursors';
export * from './store/errors';
export * from './store/event-feed';
export * from './store/event-types';
export * from './store/resume-snapshot';
export * from './store/run-writes';
export type { WorkflowRunFailureOptions } from './workflow-run-failure';

/** Composite primary key identifying a single persisted node session row. */
export interface WorkflowNodeSessionKey {
  workflow_name: string;
  node_id: string;
  scope_key: string;
  provider: string;
}

/** Where an install persists workflow state; selected by `store:` in the global config. */
export const WORKFLOW_STORE_KINDS = ['database', 'files'] as const;
export type WorkflowStoreKind = (typeof WORKFLOW_STORE_KINDS)[number];

/**
 * Run-tree navigation (#2121 Phase 2) — a narrow, distinct concern (walking the
 * `parent_run_id` graph) kept out of the fat `IWorkflowStore` per the project's ISP
 * rule. `IWorkflowStore` extends it so existing consumers don't churn, but a caller
 * that only needs run-tree reads can depend on this alone.
 */
export interface IRunTreeStore {
  /**
   * Find every run whose `parent_run_id` is `parentRunId`. Used by a `workflow:`
   * node's re-entry logic to locate its child (filtered further by
   * `metadata.parent_node_id`) and by the abandon cascade to cancel children.
   */
  findChildRuns(parentRunId: string): Promise<WorkflowRun[]>;
  /**
   * Walk the `parent_run_id` chain from `runId` UP to the root, returning the
   * ancestors (nearest parent first), depth-capped. Used by the runtime cycle
   * guard (reject a child whose target name is already an ancestor) and to build
   * the path-lock exclusion set.
   */
  getRunAncestry(runId: string): Promise<WorkflowRun[]>;
}

/** One attention wait as its `wait_started` row recorded it. */
export interface AttentionWaitStart {
  runId: string;
  startedAt: string;
  /** The row's raw `data`: its labels and ask record, as far as the row recorded them. */
  data: Record<string, unknown>;
}

/** One `workflow_notice` row as recorded. */
export interface WorkflowNoticeRow {
  runId: string;
  at: string;
  /** The row's raw `data`; `listWorkflowNotices` reads it. */
  data: Record<string, unknown>;
}

/** A `node_completed` row whose `structured_output` carries a `metrics` key. */
export interface MetricRecordRow {
  eventId: string;
  runId: string;
  workflowName: string;
  /** The run's codebase. */
  codebaseId: string | null;
  /** The event's `step_name`. */
  nodeId: string;
  /** The event's `data.type`: the kind of node that completed, when the row records it. */
  nodeType: string | null;
  completedAt: string;
  /** The raw `structured_output.metrics` value; the engine parses it. */
  metrics: unknown;
  /** The raw `structured_output.metric_dimensions` value, when the output has one. */
  metricDimensions?: unknown;
}

/**
 * What a stopped-item read covers (`IWorkflowStore.listStoppedItemRuns`): the stops among
 * `runs`, and the stop of each item in `items` whose last step (not an `observes: true` run)
 * stopped it. A reader names the items whose stops a change may show or hide
 * (`itemsAffectedBy`).
 */
export interface StoppedItemRunsScope {
  runs: readonly string[];
  items: readonly string[];
}

/**
 * Every metric completion on the install, in the order it was recorded, across runs. Rows
 * are raw: which completions count, for which codebase, and what a record means, is
 * decided once in `queryMetrics`.
 */
export interface IMetricRecordStore {
  listMetricRecords(): Promise<MetricRecordRow[]>;
}

export interface IWorkflowRunNodeSessionStore {
  listWorkflowRunNodeSessions(workflowRunId: string): Promise<readonly WorkflowRunNodeSession[]>;
  upsertWorkflowRunNodeSession(params: {
    workflow_run_id: string;
    node_id: string;
    provider: string;
    provider_session_id: string;
  }): Promise<void>;
}

export interface IWorkflowStore
  extends IRunTreeStore,
    IMetricRecordStore,
    IWorkflowRunNodeSessionStore,
    IResourceStartStore,
    IStateDocumentStore,
    IWorkflowEventFeed {
  setToolCallAttention(
    runId: string,
    streamId: string,
    calls: import('./schemas/workflow-run').ToolCallAttention[]
  ): Promise<boolean>;
  /** Resolve an open paused gate and commit its audit events atomically; a CAS loser writes nothing. */
  resolveApprovalGate(
    id: string,
    metadata: Record<string, unknown>,
    events: GateResolutionEvent[],
    expectedGate?: ExpectedApprovalGate
  ): Promise<{ resolved: boolean }>;
  /** Resolve, cancel and commit gate plus terminal events atomically; reports telemetry after a winning commit. */
  resolveAndCancelApprovalGate(
    id: string,
    events: GateResolutionEvent[],
    cancellation: WorkflowCancellationEventDetails,
    expectedGate?: ExpectedApprovalGate
  ): Promise<{ resolved: boolean }>;
  /**
   * Atomically cancel resumable runs matching conversation_id or parent_conversation_id; return their pre-cancellation rows.
   * Invoke assertMayCancel on the locked snapshot before any write; a thrown refusal aborts the transaction.
   */
  cancelResumableRunsForConversation(
    conversationId: string,
    assertMayCancel?: (runs: WorkflowRun[]) => void
  ): Promise<WorkflowRun[]>;
  deleteWorkflowNodeSessions(filter: {
    workflow_name: string;
    scope_key?: string;
    node_id?: string;
  }): Promise<{ deleted: number }>;
  findWorkflowRunsByIdPrefix(prefix: string, codebaseId: string): Promise<WorkflowRun[]>;
  listWorkflowRuns(options?: ListDashboardRunsOptions): Promise<DashboardRunsResult>;

  /** Failed, unadopted open-work candidates, newest first. A null limit reads every candidate. */
  findOpenWorkRuns(options?: {
    codebaseId?: string;
    limit?: number | null;
  }): Promise<WorkflowRun[]>;
  findAdoptingRuns(runId: string): Promise<WorkflowRun[]>;
  /**
   * The item `itemKey` names in a project, with every run whose `item_id` is that item, in
   * the order they started; null when the project has no item under the key. A `workflow:`
   * sub-run never carries an item, so the runs are top-level runs and continuations. A run
   * row that does not normalize is reported as unreadable in its place, not thrown.
   * `descendantIds` holds every run below those runs, at any depth and width, found by
   * `parent_run_id` without reading the rows, so an unreadable child is still found.
   */
  getItemRuns(
    projectKey: string,
    itemKey: string
  ): Promise<{
    item: import('./schemas/workflow-run').WorkflowItem;
    runs: AttentionRead<WorkflowRun>[];
    descendantIds: string[];
  } | null>;
  getItem(id: string): Promise<import('./schemas/workflow-run').WorkflowItem | null>;
  /**
   * The rulings recorded on an item, oldest first, each with its withdrawal folded in. A
   * row that does not read is reported as unreadable in its place, not thrown.
   */
  listItemRulings(itemId: string): Promise<import('./schemas/item-ruling').ItemRulingRead[]>;
  /**
   * Record a ruling on the item `key` names in a project, writing the item on first use
   * the way a start does, so a ruling can come before any run.
   */
  recordItemRuling(
    input: { projectKey: string; key: string; text: string } & ItemAct
  ): Promise<import('./schemas/item-ruling').ItemRuling>;
  /**
   * Withdraw a ruling by appending a withdrawal; the ruling's own row is never changed.
   * Throws `ItemRulingNotFoundError` for an id that names no ruling and
   * `ItemRulingWithdrawnError` for one already withdrawn.
   */
  withdrawItemRuling(
    input: { rulingId: string; projectKey?: string } & ItemAct
  ): Promise<import('./schemas/item-ruling').ItemRuling>;
  /**
   * The newest end on an item while no step on it is live or started or resumed since, or
   * null. Runs only: readers call `readHoldingItemEnd`, which adds `listItemStarts`. An
   * unreadable row is reported, not thrown.
   */
  getHoldingItemEnd(
    itemId: string
  ): Promise<
    import('./schemas/item-end').ItemEnd | import('./schemas/item-end').ItemEndDegraded | null
  >;
  /**
   * Record an end on item `itemId` (named `key` in the refusal), naming its latest run.
   * Throws `ItemEndRefusedError` and writes nothing while a run on the item or below one of
   * its runs is live, or a start is queued, or an ask or a wait is open on it.
   */
  recordItemEnd(
    input: { itemId: string; key: string; reason: string } & ItemAct
  ): Promise<import('./schemas/item-end').ItemEnd>;
  /**
   * The items of a project with one of their own runs (`item_id` set, so not a
   * `workflow:` child) started in `[since, until)`, ordered by item id, after
   * `afterItemId` when given. The id order is a resume key, not a ranking.
   */
  listItemsInWindow(query: {
    projectKey: string;
    since: Date;
    until: Date;
    afterItemId: string | null;
    limit: number;
  }): Promise<import('./schemas/workflow-run').WorkflowItem[]>;
  /** The merge recorded on an item; null when none is. An unreadable row is reported, not thrown. */
  getItemMerge(
    itemId: string
  ): Promise<
    | import('./schemas/item-merge').ItemMerge
    | import('./schemas/item-merge').ItemMergeDegraded
    | null
  >;
  /**
   * Record that the item `key` names merged, as the forge reported it. Recorded once: a
   * second report keeps the first and returns it with `recorded: false`. Null when the
   * project has no item under the key; a merge never creates an item.
   */
  recordItemMerge(
    input: import('./schemas/item-merge').ItemMergeReport
  ): Promise<import('./schemas/item-merge').ItemMergeRecorded | null>;
  /** The landing branch recorded on an item; null when none is. An unreadable row is reported, not thrown. */
  getItemLanding(
    itemId: string
  ): Promise<
    | import('./schemas/item-landing').ItemLanding
    | import('./schemas/item-landing').ItemLandingDegraded
    | null
  >;
  /**
   * Record the branch the item `key` names lands on, writing the item on first use.
   * Recording again replaces the branch.
   */
  recordItemLanding(
    input: import('./schemas/item-landing').ItemLandingReport
  ): Promise<import('./schemas/item-landing').ItemLanding>;
  /** The change recorded on an item; null when none is. An unreadable row is reported, not thrown. */
  getItemChange(
    itemId: string
  ): Promise<
    | import('./schemas/item-change').ItemChange
    | import('./schemas/item-change').ItemChangeDegraded
    | null
  >;
  /**
   * Record the change proposed for the item `key` names, such as its pull request URL,
   * writing the item on first use. Recording again replaces it.
   */
  recordItemChange(
    input: import('./schemas/item-change').ItemChangeReport
  ): Promise<import('./schemas/item-change').ItemChange>;
  /** Set the title of the item `key` names, writing the item on first use; again replaces it. */
  recordItemTitle(input: {
    projectKey: string;
    key: string;
    title: string;
  }): Promise<import('./schemas/workflow-run').WorkflowItem>;
  /** The item's priority, its own or through items it is `part_of`; null when it has none. */
  getItemPriority(itemId: string): Promise<import('./schemas/item-priority').ItemPriority | null>;
  /** Give the item `key` names its own priority, writing the item on first use. */
  setItemPriority(
    input: import('./schemas/item-priority').ItemPriorityTarget
  ): Promise<import('./schemas/item-priority').ItemPriority>;
  /**
   * Remove the item's own priority and return what it still has through items it is
   * `part_of`. Null when the project has no item under the key; clearing never creates one.
   */
  clearItemPriority(
    input: import('./schemas/item-priority').ItemPriorityTarget
  ): Promise<{ priority: import('./schemas/item-priority').ItemPriority | null } | null>;
  /**
   * Every link from or to an item, ended ones included, in recording order; with `active`,
   * only those not ended. A row that does not read is reported as unreadable in its place,
   * not thrown.
   */
  listItemLinks(
    itemId: string,
    filter?: { active: true }
  ): Promise<import('./schemas/item-link').ItemLinkRead[]>;
  /**
   * Record a link between the items two keys name in a project, writing each on first use.
   * An active link of the same kind and direction is returned with `created: false`.
   * Throws `ItemLinkSelfError` when both keys name one item.
   */
  recordItemLink(
    input: {
      projectKey: string;
      fromKey: string;
      toKey: string;
      kind: import('./schemas/item-link').ItemLinkKind;
    } & ItemAct
  ): Promise<{ link: import('./schemas/item-link').ItemLink; created: boolean }>;
  /**
   * End a link, recording who ended it and when; what the link says is never changed.
   * Throws `ItemLinkNotFoundError`, `ItemLinkOutsideProjectError` with `projectKey`, or
   * `ItemLinkEndedError` for a link already ended.
   */
  endItemLink(
    input: { linkId: string; projectKey?: string } & ItemAct
  ): Promise<import('./schemas/item-link').ItemLink>;
  /**
   * Every open ask, oldest first. An ask whose stored value does not read is reported in
   * its place as its run's unreadable entry, not thrown. A store without items has none.
   */
  listOpenItemAsks(): Promise<AttentionRead<StoredItemAsk>[]>;
  /**
   * Every ask left on the item, open or closed, oldest set first. The rows are the item's
   * record of its asks: they outlive the run that left them, so its answers and settled
   * sets still read after that run is deleted.
   */
  listItemAsks(itemId: string): Promise<AttentionRead<StoredItemAsk>[]>;
  /** One ask, open or closed; null when no ask has the id. Throws when its row does not read. */
  getItemAsk(id: string): Promise<StoredItemAsk | null>;
  /**
   * Answer an open ask. The same answer to an answered ask is `unchanged`; any other close
   * stands and the answer is `refused`. The write that closes the last open ask of its set
   * records `asks_settled` on the run that left them, once, and in the same transaction
   * writes the starts that settlement causes (asks-settled bindings), returned as the
   * result's `startReceipts`. A binding that cannot be read refuses a settling close,
   * naming the file, and nothing is recorded.
   */
  answerItemAsk(
    input: { askId: string; answer: AttentionAnswer } & ItemAskActInput
  ): Promise<ItemAskCloseResult>;
  /**
   * Withdraw an open ask. A withdrawn ask is `unchanged`; an answered or replaced one is
   * `refused`. Settles its set as `answerItemAsk` does.
   */
  withdrawItemAsk(input: { askId: string } & ItemAskActInput): Promise<ItemAskCloseResult>;
  /**
   * The open waits completed runs left (`returns.waits`), oldest set first; with `itemId`,
   * those on that item only. A store without items has none.
   */
  listOpenItemWaits(itemId?: string): Promise<StoredItemWait[]>;
  /**
   * Withdraw the open waits run `runId` left: they close unmet and nothing starts. A set
   * that is no longer open is `refused` with how it closed.
   */
  withdrawItemWaits(runId: string): Promise<ItemWaitsWithdrawResult>;
  /**
   * Steps (not `observes: true` runs) that stopped their item while its last step, and every
   * run that failed with stop reason `outcome_unknown` until resumed or abandoned. With
   * `scope`, only those the whole read would return that it covers, in the whole read's
   * order; a scope that covers nothing returns none without reading.
   */
  listStoppedItemRuns(scope?: StoppedItemRunsScope): Promise<AttentionRead<WorkflowRun>[]>;
  /** Top-level `pending`, `running` or `paused` runs, oldest first; see `OwnerObserver`. */
  listUnfinishedRuns(): Promise<AttentionRead<WorkflowRun>[]>;
  deleteOldWorkflowRuns(olderThanDays: number): Promise<{ runs: DeletedWorkflowRun[] }>;
  /**
   * Runs that ended more than `olderThanDays` days ago whose files were never retired,
   * split into those whose files may go and those its guards keep. Reads only.
   */
  listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention>;
  /**
   * Record `files_retired_at` on each of `runIds` that `listRunFilesRetention` would still
   * call eligible, re-checking every guard in the write; returns exactly the ids it stamped.
   * The row and its events stay, and a run it returns can no longer be resumed or adopted,
   * so the caller may remove its files. A run claimed once is never returned again.
   */
  retireRunFiles(runIds: readonly string[], olderThanDays: number): Promise<{ runIds: string[] }>;
  /**
   * How many rows retention would delete (`DISPOSABLE_PROVIDER_EVENT_TYPES`), in the events
   * table or its archive, of every run `listRunFilesRetention` would call eligible, whether
   * or not its files were retired. Reads only.
   */
  countRunEventsPastRetention(olderThanDays: number): Promise<RunEventRetention>;
  /**
   * One bounded batch of the deletion `countRunEventsPastRetention` counts, for good: it
   * examines at most `limit` rows from `after` (null to start), deletes those the rule
   * matches with their archive copies, and checks the guards again inside its transaction.
   * A caller repeats with `next` until it is null.
   */
  deleteRunEventsPastRetention(
    olderThanDays: number,
    batch: { after: string | null; limit: number }
  ): Promise<RunEventRetentionBatch>;
  /** Event reads use explicit UTC offsets; batched reads preserve durable append order. */
  listWorkflowEvents(
    runId: string,
    options?: { excludeEventTypes?: readonly string[] }
  ): Promise<WorkflowEventRow[]>;
  /** Strict reads reject malformed event data instead of returning a partial history. */
  listEventsForRuns(
    runIds: readonly string[],
    eventTypes: readonly WorkflowEventType[],
    options?: { strict?: boolean }
  ): Promise<Map<string, WorkflowEventRow[]>>;

  // Run lifecycle
  createWorkflowRun(data: {
    /**
     * Caller-reserved row id, from `prepareWorkflowSource`. Supplied when the run's
     * frozen workflow source had to be written at this run's own source path before
     * the row existed. Omitted, the store generates one.
     */
    id?: string;
    workflow_name: string;
    origin?: import('./schemas/workflow-run').WorkflowRunOrigin;
    codebase_id?: string;
    user_message: string;
    metadata?: Record<string, unknown>;
    working_path?: string;
    /**
     * Run-tree parent (#2121 Phase 2). Set for a `workflow:` sub-run so its row
     * links back to the spawning parent run; omitted for top-level runs. A child belongs
     * to its root's item, so a run naming a parent cannot also name an item (`item_key`
     * here, or a prepared start's item): the store refuses that combination.
     */
    parent_run_id?: string;
    /**
     * Between-run continuation (#2747). Set when this run adopts a terminal
     * run's estate (or supersedes it); written once at creation, never on
     * resume. Omitted for ordinary fresh runs.
     */
    adopted_from_run_id?: string;
    /**
     * The key of the item this run belongs to, in the project of `codebase_id`, which it
     * needs. The item is created on first use. Absent: a run with `adopted_from_run_id`
     * belongs to that run's item, and any other run has no item. Refused beside
     * `parent_run_id`: a run tree's item is its root's.
     */
    item_key?: string;
  }): Promise<WorkflowRun>;
  /**
   * Fresh execution must win this pending-to-running CAS before doing any work.
   * `workingPath` is the checkout the run will use; the claim stamps it on a row
   * created without one. The claim records the calling process as the run's execution
   * owner (`currentExecutionOwner`). A store with items throws `WorkflowItemHeldError`,
   * writing nothing, while another run of the run's workflow holds its item (`holdsItem`).
   * A store with the install hold throws `InstallHeldError`, writing nothing, while the hold
   * is set and nothing admitted the run (a top-level run with no start request).
   */
  claimPendingWorkflowRun(id: string, workingPath?: string): Promise<WorkflowRun | null>;
  /**
   * Record the run's checkout baseline (#3305). Write-once in the store: the first value
   * sticks and a later call returns it unchanged. Returns the persisted baseline.
   */
  recordWorkflowRunCheckoutBaseline(
    id: string,
    baseline: CheckoutObservation
  ): Promise<CheckoutObservation>;
  getWorkflowRun(id: string): Promise<WorkflowRun | null>;
  /** The runs with these ids, in no particular order; an id with no run is absent. */
  getWorkflowRunsByIds(ids: readonly string[]): Promise<WorkflowRun[]>;
  /**
   * The items the runs with these ids belong to (each one's root's `item_id`), each once. Only
   * the association is read, so a run whose row does not otherwise read still names its item.
   */
  getWorkflowRunItemIds(ids: readonly string[]): Promise<string[]>;
  /**
   * Find the workflow run currently holding the lock on `workingPath`.
   *
   * Pass `self` from the calling dispatch so:
   *   1. Self is never returned (excluded by `id != self.id`).
   *   2. Two near-simultaneous dispatches deterministically agree on which
   *      is "first" via the `(effective phase time, id)` tiebreaker — newer aborts.
   *
   * `startedAt` is the effective path priority from `workflowPathPriorityTime`.
   * `id` and `startedAt` must travel together — the tiebreaker requires
   * both. Bundling them as a single optional struct makes the
   * paired-or-nothing invariant structural rather than a doc-only contract.
   *
   * Stale `pending` rows (older than ~5 minutes) are treated as orphaned
   * and ignored, so leaks from crashed dispatches don't permanently block
   * a path.
   *
   * `excludeRunIds` additionally drops those run ids from the active set. A
   * `workflow:` sub-run shares its parent's checkout (#2121 Phase 2), so the
   * child's path-lock must exclude its ancestor chain — otherwise the child
   * self-blocks against the parent's own `running`/`paused` row on that path.
   */
  getActiveWorkflowRunByPath(
    workingPath: string,
    self?: { id: string; startedAt: Date; excludeRunIds?: string[] }
  ): Promise<WorkflowRun | null>;
  /**
   * Return at most `limit` due continuations, defaulting to 25: time waits past their
   * deadline, signaled event waits, due quota resumes, and answered gates and attention
   * waits (`answeredPauseContinuation`), and runs released for an unreadable source
   * (`readSourceRelease`). Timed ones come earliest first, answered pauses after.
   */
  listDueWorkflowContinuations(now: Date, limit?: number): Promise<WorkflowRun[]>;
  /** Back off only the unchanged wait, quota, answered or source occurrence; a stale cursor writes nothing. */
  deferWorkflowContinuation(
    id: string,
    retryAt: string,
    cursor: WorkflowResumeCursor
  ): Promise<void>;
  /**
   * Atomically add one answer to the stored attention wait (`answeredAttentionWait`) and
   * commit its `wait_answered` audit row (`waitAnsweredEvent`), without changing
   * lifecycle. Writes nothing, and returns `answered: false`, when the run is no longer
   * paused at that unanswered wait.
   */
  answerAttentionWait(id: string, write: AttentionAnswerWrite): Promise<{ answered: boolean }>;
  /**
   * Atomically apply one label write to an open attention wait (`labeledAttentionWait`)
   * and commit its `attention_labeled` audit row (`attentionLabeledEvent`). Writes
   * nothing, and returns `labeled: false`, when the run is no longer paused at that
   * unanswered wait.
   */
  labelAttentionWait(
    id: string,
    write: AttentionLabelWrite
  ): Promise<{ labeled: true; wait: WorkflowAttentionWaitContext } | { labeled: false }>;
  /** Point read for attention: unreadable rows become safe reports; query failures still reject. */
  getWorkflowRunForAttention(id: string): Promise<AttentionRead<WorkflowRun> | null>;
  /**
   * Every row the attention queue reads (`isAttentionQueueRow`), most recently started
   * first, with a degraded report for each unreadable row.
   * `@archon/workflows/attention-queue` builds items from readable rows.
   */
  listAttentionQueueRows(): Promise<AttentionRead<WorkflowRun>[]>;
  /**
   * The `wait_started` row of every attention wait on the install, open or answered,
   * oldest first, for runs that still exist. Rows are raw: `countAttentionWaitStarts`
   * decides which count.
   */
  listAttentionWaitStarts(): Promise<AttentionWaitStart[]>;
  /**
   * Every `workflow_notice` row on the install, oldest first, for runs that still exist;
   * a run's rows of one moment stay in the order it emitted them.
   * Rows are raw: `listWorkflowNotices` decides which are read.
   */
  listWorkflowNoticeRows(): Promise<WorkflowNoticeRow[]>;
  /** Atomically record an unexpired event signal and its audit event without changing lifecycle. */
  signalWorkflowWait(
    id: string,
    wait: Extract<WorkflowWaitContext, { kind: 'event' }>,
    payload?: unknown
  ): Promise<{ signaled: boolean }>;
  /**
   * Flip a resumable run to `running`, mint a new execution claim and record the calling
   * process as its execution owner in the same update (`currentExecutionOwner`), or throw
   * `WorkflowNotResumableError`. A failed or paused run resumes with or without a
   * `cursor`. A `running` run resumes only with an `ownerless` cursor whose claim still
   * matches; the caller has checked that no owner answers for it, and an admitted one
   * keeps the resource slot it already holds. That cursor must carry the caller's held
   * live-owner lease for this run, or the store throws before it changes anything
   * (`requireOwnerlessLease`).
   *
   * A resume of a failed or paused run admitted through a resource start takes a slot or throws
   * `WorkflowResourceBusyError` (`resourceResumeBlocker`). A paused run refused while ready
   * to continue (answered, due or signaled, or claimed with a `cursor`) records its first
   * refusal (`CAPACITY_WAIT_METADATA_KEY`) before the error is thrown, so it keeps its place
   * while the host retries (`resumeRefusal`).
   *
   * A failed run on an item resumes only while no other run of its workflow holds that
   * item; otherwise it stays failed and `WorkflowItemHeldError` is thrown.
   */
  resumeWorkflowRun(id: string, cursor?: ResumeClaimCursor): Promise<WorkflowRun>;
  /**
   * Whether run `id`'s checkout is released, read as `resumeWorkflowRun` reads it: `gone` when
   * no record of it is active, `removing` while a removal claim holds it, or undefined. A
   * continuation reads it before any check of this host, so a gone checkout is known even
   * where its directory is missing; `resumeWorkflowRun` still refuses in its own write.
   */
  readCheckoutRelease(id: string): Promise<'gone' | 'removing' | undefined>;
  /**
   * Give back the resource slot of a run admitted through a resource start, while it is
   * still paused at exactly `cursor`, and clear any capacity wait it carries. Called once
   * nothing of the run executes any more. `released` is false when the run moved on, never
   * held a slot, or already gave it back; a capacity wait then stays, keeping its place.
   */
  releasePausedRunSlot(id: string, cursor: PauseCursor): Promise<{ released: boolean }>;
  /** Claim an engine-cancelled fan-out child for immediate in-process recovery. */
  recoverCancelledFanOutRun(id: string): Promise<WorkflowRun>;
  /**
   * `metadata.parent_node_id` is creation-only: all later metadata writes ignore it,
   * preserving child provenance after parent deletion. A child created without a
   * spawning node ID carries null under that key. Top-level creation strips it.
   *
   * `output_root` (#2200) is write-once: the executor sets it at run start only
   * when the persisted value is null. Re-writing it on resume would re-derive
   * the path from a possibly-renamed codebase and orphan the run's artifacts,
   * defeating the whole point of persisting it.
   *
   * `working_path` (#2872) is write-once for the same reason and exists for the
   * same shape: a row created before its checkout was decided. `run --detach`
   * creates the row in the launching process — so `Started` means a queryable
   * run — and forks before any worktree exists, so the child fills the path in
   * once it has one. Every other caller supplies it at creation.
   */
  updateWorkflowRun(
    id: string,
    updates: Partial<Pick<WorkflowRun, 'metadata' | 'output_root'>> & {
      status?: Exclude<WorkflowRunStatus, 'completed' | 'failed' | 'cancelled'>;
      working_path?: string;
    }
  ): Promise<void>;
  /** Atomically merge metadata only while running; false means nothing was written. */
  updateWorkflowRunMetadataIfRunning(
    id: string,
    metadata: WorkflowRun['metadata']
  ): Promise<boolean>;
  /** Atomically merge metadata only while pending; false means nothing was written. */
  updateWorkflowRunMetadataIfPending(
    id: string,
    metadata: WorkflowRun['metadata']
  ): Promise<boolean>;
  updateWorkflowActivity(id: string): Promise<void>;
  getWorkflowRunStatus(id: string): Promise<WorkflowRunStatus | null>;
  /**
   * Atomically complete the run and persist its matching lifecycle event.
   *
   * Every terminal writer (complete, fail, cancel, fan-out cancel, and the failure of a
   * paused attention wait) also owes terminal telemetry: after its write commits and
   * only when it won the status change, it reports `buildRunTerminalTelemetry` over the
   * run's row and event log. The engine sends no terminal event itself. The SQL store
   * does this in `packages/core/src/db/workflow-terminal-telemetry.ts`.
   *
   * This is the only writer of the run's outcome. `result.outcome` sets
   * `completed_outcome` to its value, and `outcome` to it for the boolean form; both are
   * null when it is absent, replacing anything an older binary wrote while the run ran.
   *
   * `result.startReceipts` are the starts this end causes (run-ended bindings). They are
   * accepted in the same transaction, and only when this call wins the change from
   * `running` to `completed`, so a start exists exactly when the end does: a crash
   * after the commit leaves them pending for their host's next drain, and a second
   * completion is refused before it can write them again. A store without items refuses
   * a non-empty list.
   *
   * `result.linkedStarts` are run-ended bindings whose stage starts on the items linked to
   * the ended run's item. The store resolves them in the same transaction, after the
   * completing write: one receipt on each item holding an active link of the named kind
   * at the named end, so a link ended before the run completed causes nothing. A store
   * without items refuses a non-empty list.
   *
   * It returns every receipt this call wrote, from both lists, and not those that replayed;
   * the caller starts those.
   *
   * `result.asks` is present when the run's workflow declares `returns.asks` and the run is
   * top-level. In the same transaction, and only when this call wins, the asks still open
   * from that workflow on the run's item close as `replaced`, and these open in their
   * place, so the asks exist exactly when the completion does. A store refuses a
   * non-empty list for a run with no item; a store without items refuses any.
   *
   * `result.waits` is the same for `returns.waits`: the open waits of that workflow on the
   * run's item close as `replaced` and these open, in the same transaction.
   *
   * `result.end` is the end its outcome records on the item (`returns.ends`), likewise, `via:
   * engine` from this run and its returns `node`; refused for a run with no item.
   */
  completeWorkflowRun(
    id: string,
    completion: { duration_ms: number },
    metadata?: Record<string, unknown>,
    result?: {
      outcome?: RunCompletedOutcome;
      startReceipts?: readonly SourceReceiptAcceptance[];
      linkedStarts?: readonly LinkedRunEndedStart[];
      asks?: readonly ItemAsk[];
      waits?: readonly ItemWait[];
      end?: { readonly reason: string; readonly node: string };
    }
  ): Promise<{ startReceipts: SourceReceiptAcceptance[] }>;
  /**
   * Atomically fail a pending or running run and persist its matching lifecycle event.
   * `failed` is false when the run was already terminal: a no-op that leaves the winning
   * outcome in place, so the caller must not announce its own failure. Missing runs and
   * other start states reject unless a supplied failure condition mismatches.
   * `pendingOnly` refuses claimed, settled, or missing runs without writing.
   * `exitReason` is recorded on that event as the run's categorical failure cause, and — with
   * `signal`, when a signal arriving at the owning process is what stopped the run —
   * on the run row as `metadata.stop_reason`, which is what the operator surfaces
   * read (#3479). Reports terminal telemetry after a won commit (see completeWorkflowRun).
   */
  failWorkflowRun(
    id: string,
    error: string,
    options?: WorkflowRunFailureOptions
  ): Promise<{
    failed: boolean;
    /**
     * When this call failed the run: the recorded kind of the node it failed at, from the
     * terminal record written in the same transaction. Absent when no node failure caused it.
     */
    failureKind?: NodeFailureKind;
  }>;
  /**
   * Pause a running run for human review, stamping the approval context. Optional
   * `extraMetadata` is folded into the SAME atomic metadata write (e.g. the
   * container write-back gate's `pending_writeback` marker) so there is never a
   * paused-without-marker window. `event` is committed with the pause, so a decision
   * cannot be followed by a stale node_suspended row and the pause reaches the event
   * feed; every executor gate pause supplies one.
   */
  pauseWorkflowRun(
    id: string,
    approvalContext: ApprovalContext,
    extraMetadata?: Record<string, unknown>,
    event?: GatePauseEventInput
  ): Promise<void>;
  /**
   * Claim-checked release from running to paused for unreadable source; status/claim losers write nothing.
   * Atomically writes source_release (store-minted releaseId/releasedAt), continuation_retry_at, and source_released.
   * beforePublish runs under exclusion against resume; rejection aborts the transition.
   * It must be repeatable (SQL may retry), without store I/O or event publication.
   */
  releaseRunForUnreadableSource(
    id: string,
    release: SourceReleaseWrite,
    beforePublish?: () => Promise<void>
  ): Promise<{ released: boolean }>;
  /**
   * Record an operator's pause request on a running run (`operatorPauseRequestWrite`),
   * checked and written atomically: a request already pending is returned unchanged, so
   * concurrent requests agree on one. Undefined when the run is missing or not running.
   */
  requestOperatorPause(
    id: string,
    requested: OperatorPauseRequest['requested']
  ): Promise<OperatorPauseRequest | undefined>;
  /**
   * Claim-checked transition from running to paused for an operator's pending pause
   * request (`operatorPauseWrite`): records when it paused, `pause_cause: operator`, and
   * commits `operator_paused` in the same transaction. A run that is no longer running,
   * carries another claim or has no pending request is left unchanged with no event.
   */
  pauseWorkflowRunForOperator(id: string, claimId: string | null): Promise<{ paused: boolean }>;
  /**
   * Pause a running run on a wait, committing `wait_started` for a new wait or
   * `wait_continued` (`waitContinuedEvent`) for one a resume reached again.
   */
  pauseWorkflowRunForWait(
    id: string,
    waitContext: WorkflowWaitContext,
    pause: WorkflowWaitPause
  ): Promise<void>;
  /**
   * Consume the exact wait cursor and persist its completion snapshot atomically. Both
   * rows come from `waitCompletionEvents`, and the node's `node_completed` row is
   * handed back so the caller derives the transcript and emitter from the row that
   * exists rather than rebuilding it (#3255).
   */
  clearWorkflowWaitContext(
    id: string,
    waitContext: WorkflowWaitContext,
    completion: WorkflowWaitCompletion
  ): Promise<{ cleared: false } | { cleared: true; nodeEvent: NodeStateEventInput }>;

  /**
   * Atomically CLAIM the container write-back apply before the live root is mutated
   * (retry-safe apply). Sets `metadata.writeback_apply_claimed` only while unset;
   * returns whether THIS caller won. Apply the overlay only when `claimed`. A held
   * claim with no recorded `writeback_resolved` means the apply outcome is unknown;
   * the gate fails the run for operator reconciliation instead of resolving it.
   */
  claimWriteback(id: string): Promise<{ claimed: boolean }>;

  /**
   * Release a claimed write-back apply after the apply FAILED, so a later resume can
   * re-claim and retry. Best-effort (never throws in the caller's critical path).
   */
  releaseWritebackClaim(id: string): Promise<void>;
  /**
   * Atomically cancel the run and persist its matching lifecycle event; a won `halt_node` cancel also
   * writes `cancelled_by_node` unless the run failed. `pendingOnly` cancels only a run still pending,
   * so a caller that has not claimed the run never cancels one another process claimed meanwhile; a
   * mismatch writes nothing. Reports terminal telemetry after a won commit (see completeWorkflowRun).
   */
  cancelWorkflowRun(
    id: string,
    event?: WorkflowCancellationEventDetails,
    options?: { pendingOnly?: true }
  ): Promise<{ cancelled: boolean }>;
  /**
   * Atomically identify and cancel a fan-out child owned by the engine.
   * Reports terminal telemetry after a won commit (see completeWorkflowRun).
   */
  cancelFanOutRun(id: string, reason: FanOutCancelReason): Promise<{ cancelled: boolean }>;

  /**
   * Create a workflow event. Implementations MUST NOT throw — catch all errors
   * internally and log them. Callers treat this as observable-only: workflow
   * execution continues regardless of whether event persistence succeeds.
   */
  createWorkflowEvent(data: ObservabilityEventInput): Promise<void>;

  /**
   * Persist a correctness-critical workflow event and propagate any storage failure.
   * Use only when execution must not proceed without the row; ordinary observability
   * belongs on `createWorkflowEvent`.
   */
  persistWorkflowEvent(data: WorkflowEventInput): Promise<void>;

  /**
   * Atomically persist a correctness-critical event while the run is running. Claimed
   * deterministic work may explicitly extend that claim through a parent pause.
   */
  persistWorkflowEventIfRunning(
    data: WorkflowEventInput,
    options?: { allowPaused?: boolean }
  ): Promise<{ persisted: boolean }>;

  /**
   * Return completed node outputs and cumulative token usage from a prior DAG
   * workflow run. Used for resume hydration so completed nodes are skipped and
   * the run-level token tally includes every execution of the run.
   *
   * Throws on DB error — caller (executor.ts) owns the degradation policy.
   */
  getDagResumeSnapshot(workflowRunId: string): Promise<DagResumeSnapshot>;

  /**
   * A run's provider events, one node's or all of them, as served. Records come grouped
   * by node, and within a node in emission order (attempts in the order they started,
   * each by `seq`). With `after`, only the node's records after that cursor.
   * Rows written before `provider_event` existed come back translated, with a null
   * `attemptId`. Throws on storage error.
   */
  listProviderEvents(runId: string, query?: ProviderEventQuery): Promise<ProviderEventRecord[]>;

  // Per-codebase env vars for workflow node injection
  getCodebaseEnvVars(codebaseId: string): Promise<Record<string, string>>;

  // Codebase lookup (for path resolution)
  getCodebase(id: string): Promise<{
    id: string;
    name: string;
    repository_url: string | null;
    default_cwd: string;
    /** Project kind — 'folder' routes path resolution to _folder/<slug>/ storage. */
    kind: 'repo' | 'folder';
  } | null>;

  // Per-node provider sessions persisted across workflow re-runs (opt-in via
  // `persist_session: true` on a node, `persist_sessions: true` at workflow root, or
  // `context: same`, whose rows are scoped `item:<item_id>`).
  // The executor lists a scope's rows once at run start, so a run continues the sessions
  // that existed when it started, never one a concurrent run wrote afterwards (#2667).
  listWorkflowNodeSessions(scope: {
    workflow_name: string;
    scope_key: string;
  }): Promise<readonly WorkflowNodeSession[]>;
  upsertWorkflowNodeSession(
    params: WorkflowNodeSessionKey & {
      model: string | null;
      provider_session_id: string;
      last_run_id: string | null;
    }
  ): Promise<void>;
}
