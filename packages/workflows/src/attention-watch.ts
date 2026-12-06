/**
 * The attention queue as a stream (#3050), across runs including those started later.
 * Unreadable run deliveries may be omitted after a `degraded` warning, and an open ask
 * whose row turns unreadable stays open rather than reading as resolved.
 *
 * Queue items reflect the current row; lifecycle lines follow committed events so
 * transitions survive even when the row has already moved on. Out-of-process runs are
 * covered because the feed is the persisted store, not an in-process emitter.
 * The watch reads only.
 */
import { attentionDegradedBaseSchema, splitAttentionRead } from './schemas/attention-degraded';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import {
  attentionQueueItemForRun,
  attentionQueueItemSchema,
  isHeldByRun,
  isInAttentionScope,
  listAttentionQueue,
  matchesAttentionLabels,
  projectRefSchema,
  runProject,
  selectAttentionQueue,
  type AttentionQueueItem,
  type AttentionQueueSource,
  type AttentionScope,
  type ProjectRef,
  type RunAttentionQueueItem,
  heldRunOf,
  itemOccurrence,
  leftByRun,
} from './attention-queue';
import type {
  AttentionWatch,
  AttentionWatchOptions,
  WorkflowEventDoorbell,
  WorkflowRunDelivery,
} from './engine-port';
import { followWorkflowEventFeed, type WorkflowEventFeedFollower } from './run-subscription';
import {
  answerKey,
  indexAnswers,
  rowResolution,
  terminalFacts,
  type Answered,
  type AnswerOrigin,
  type Resolution,
  closedWithoutRun,
} from './attention-watch-events';
import { recordSurfaceSchema } from './schemas/record-surface';
import type { WorkflowEventRow } from './schemas/workflow-event';
import {
  attentionAnswererSchema,
  attentionAnsweringRunSchema,
  terminalRunStatusForEventType,
  terminalWorkflowRunStatusSchema,
  workflowRunStatusSchema,
  type AttentionAnsweringRun,
  type WorkflowRun,
  type WorkflowRunStatus,
} from './schemas/workflow-run';
import {
  executionClaim,
  WorkflowEventCursorError,
  workflowEventCursor,
  type IWorkflowStore,
  type WorkflowEventCursor,
} from './store';
import { nodeFailureKindSchema, type NodeFailureKind } from './schemas/node-execution';
import { firstFailedNodeEvent, recordedFailureKind } from './terminal-record';
import { workflowNoticeDataSchema } from './workflow-notice';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_BOOKMARK_INTERVAL_MS = 30_000;
/**
 * How long a stop no run event announces can go unseen: a refusal recorded after its run
 * ended, an item end, merge or link end recorded by hand, a queued or unprepared start leaving
 * the item without a run, a run created and not yet started, a wait withdrawn. Between sweeps
 * a tick reads only the stops it shows and, after events, those a change to the runs it was
 * delivered events for can show or hide.
 */
const SWEEP_INTERVAL_MS = 30_000;
const RUNNING_PAGE_LIMIT = 100;

const cursorSchema = z.string().min(1).transform(workflowEventCursor);
/**
 * What a run is part of, from its row; both null when the stream could not read the row,
 * and on a line about an item no run holds.
 */
const runContextFields = { workflow: z.string().nullable(), parentRunId: z.string().nullable() };
const lineBase = {
  cursor: cursorSchema,
  project: projectRefSchema.nullable(),
  runId: z.string(),
  ...runContextFields,
};
/** A line about an item that closed: `ref` names it; `runId` is absent when no run held it. */
const itemLineBase = {
  cursor: cursorSchema,
  project: projectRefSchema.nullable(),
  ref: z.string(),
  runId: z.string().optional(),
  ...runContextFields,
};

/**
 * One line of the stream. `cursor` is the feed position the line was produced at;
 * `--after` it replays later readable feed events, excluding every line at that cursor.
 * `attention` carries the queue item exactly as the list builds it. Every line about a run
 * carries the run's `workflow` and `parentRunId` (null for a top-level run), so a consumer
 * can filter on them; a line about an item carries those of the run that holds it.
 */
export const attentionStreamLineSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('attention'),
    cursor: cursorSchema,
    /** True for the open items sent before `ready`. */
    snapshot: z.boolean(),
    project: projectRefSchema.nullable(),
    ...runContextFields,
    item: attentionQueueItemSchema,
  }),
  z.discriminatedUnion('reason', [
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      /** Null for an item with no occurrence: `usage_limit`, `unreadable`, or one no run holds. */
      occurrence: z.string().nullable(),
      reason: z.literal('answered'),
      answeredVia: recordSurfaceSchema.nullable(),
      /** Who answered an attention wait, when the answer recorded it; a declared name is a claim. */
      answeredBy: attentionAnswererSchema.nullable(),
      /** Null outside a run and for a gate. Reported by the run's environment, not verified. */
      answeredFromRun: attentionAnsweringRunSchema.nullable(),
      /** Null when the row had already moved past the answer when the stream read it. */
      answeredAt: z.string().nullable(),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /** The item closed without an answer: resumed, ended, deleted or replaced. */
      reason: z.literal('withdrawn'),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /** An ask a later completed run of the same workflow on the same item replaced. */
      reason: z.literal('replaced'),
      replacedByRunId: z.string(),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /**
       * An item no run holds is no longer in the list. That is all the stream observed:
       * it does not know whether the item was answered or withdrawn.
       */
      reason: z.literal('no_longer_listed'),
    }),
  ]),
  z.object({
    type: z.literal('unmatched'),
    ...itemLineBase,
    occurrence: z.string(),
    revision: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('terminal'),
    ...lineBase,
    status: terminalWorkflowRunStatusSchema,
    /**
     * The outcome the run completed with: `succeeded` or `failed` for a boolean outcome, or
     * the value of a named one. Null when the run did not complete or declares none.
     */
    outcome: z.string().min(1).nullable(),
    /**
     * Where a failed run failed: its terminal record's first failed node and the failure
     * kind that node's `node_failed` event recorded (null when it recorded none). Null
     * for any other status and when the record names no failed node or there is no record.
     */
    cause: z.object({ node: z.string(), errorClass: nodeFailureKindSchema.nullable() }).nullable(),
    /**
     * A fixed launch-failure indication, or why a run completed with a failed outcome.
     * A failed run's error text never rides the stream: `cause` names where it failed.
     */
    reason: z.array(z.string()).min(1).optional(),
  }),
  z.object({ type: z.literal('resumed'), ...lineBase, status: z.literal('running') }),
  /** What a node of the run said the run did (`workflow notice`); `at` is when it said it. */
  z.object({
    type: z.literal('notice'),
    ...lineBase,
    at: z.string(),
    ...workflowNoticeDataSchema.shape,
  }),
  z.object({
    type: z.literal('owner_lost'),
    ...lineBase,
    observedStatus: workflowRunStatusSchema,
    /** The key of the item the run holds (`holdsItem`), so starts on it wait; null for none. */
    item: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal('ready'), cursor: cursorSchema }),
  /** Sent only after a read that reached the head, so a stream that cannot read stops sending them. */
  z.object({ type: z.literal('bookmark'), cursor: cursorSchema }),
  attentionDegradedBaseSchema.extend({ cursor: cursorSchema }),
  /** The store cannot read the stream's cursor; the last line of the stream. */
  z.object({ type: z.literal('error'), error: z.literal('cursor_invalid') }),
]);
export type AttentionStreamLine = z.infer<typeof attentionStreamLineSchema>;

/**
 * Watches one execution claim until its owner is lost (`observedStatus`), the claim
 * changes, or it stops needing an owner (null). Rejects or resolves early when `signal` aborts.
 */
export type RunOwnerLossWatch = (
  runId: string,
  signal: AbortSignal,
  claim: ReturnType<typeof executionClaim>
) => Promise<{ observedStatus: WorkflowRunStatus } | null>;

/** What a host gives the watch beyond the store. */
export interface AttentionWatchHost
  extends Pick<AttentionQueueSource, 'branchOf' | 'itemsWithoutRun'> {
  /** Without it the stream reports no `owner_lost`. */
  ownerLoss?: RunOwnerLossWatch;
  doorbell?: WorkflowEventDoorbell;
}

/** Read methods only, so the watch cannot write run state. */
export type AttentionWatchStore = Pick<
  IWorkflowStore,
  | 'getWorkflowEventHead'
  | 'readWorkflowEventsAfter'
  | 'listAttentionQueueRows'
  | 'getWorkflowRun'
  | 'getWorkflowRunForAttention'
  | 'getCodebase'
  | 'getItem'
  | 'getItemPriority'
  | 'getItemAsk'
  | 'listWorkflowRuns'
  | 'listEventsForRuns'
>;

/** What the queue reports for one run now: its row, its own item, its project. */
interface RunView {
  run: WorkflowRun;
  item: AttentionQueueItem | null;
  project: ProjectRef | null;
}

interface RunContext {
  workflow: string | null;
  parentRunId: string | null;
}

function runContext(run: WorkflowRun | null): RunContext {
  return { workflow: run?.workflow_name ?? null, parentRunId: run?.parent_run_id ?? null };
}

/** The fields of a line about the delivered event's run, from the row the stream read. */
function lifecycleFields(
  { cursor, event }: WorkflowRunDelivery,
  view: RunView | null
): { cursor: WorkflowEventCursor; project: ProjectRef | null; runId: string } & RunContext {
  return {
    cursor,
    project: view?.project ?? null,
    runId: event.workflow_run_id,
    ...runContext(view?.run ?? null),
  };
}

/** The run fields of a line about `item`, from the run that holds it or the run that left it. */
function itemContext(item: AttentionQueueItem): RunContext {
  const run = heldRunOf(item);
  return {
    workflow: run?.workflow ?? leftByRun(item)?.workflow ?? null,
    parentRunId: run?.parentRunId ?? null,
  };
}

/** The key of `run`'s item; null for none, or when unreadable so the line still goes out. */
async function itemKeyOf(store: AttentionWatchStore, run: WorkflowRun): Promise<string | null> {
  if (run.item_id === null) return null;
  try {
    return (await store.getItem(run.item_id))?.key ?? null;
  } catch (error) {
    getLog().warn(
      { err: error as Error, runId: run.id },
      'workflow.attention_watch_item_read_failed'
    );
    return null;
  }
}

/** How a line names an item that closed. */
function closedItemFields(item: AttentionQueueItem): { ref: string; runId?: string } & RunContext {
  return {
    ref: item.ref,
    ...(isHeldByRun(item) ? { runId: item.run.id } : {}),
    ...itemContext(item),
  };
}

/**
 * Start a watch: snapshot the open items in scope, emit `ready`, then follow the feed.
 * Resolves once the snapshot and `ready` were accepted by the listener; an initial
 * listener failure rejects startup with its cause before background watches start. Rejects with
 * `WorkflowEventCursorError` before any line when `after` cannot be read; a tail that
 * later cannot read its cursor ends the stream with an `error` line.
 */
export async function watchAttentionQueue(
  store: AttentionWatchStore,
  host: AttentionWatchHost,
  listener: (line: AttentionStreamLine) => void | Promise<void>,
  options: AttentionWatchOptions & { bookmarkIntervalMs?: number }
): Promise<AttentionWatch> {
  const { scope } = options;
  const labels = options.labels ?? {};
  const filtersLabels = Object.keys(labels).length > 0;
  const source: AttentionQueueSource = {
    store,
    branchOf: host.branchOf,
    ...(host.itemsWithoutRun === undefined ? {} : { itemsWithoutRun: host.itemsWithoutRun }),
  };
  const bookmarkIntervalMs = options.bookmarkIntervalMs ?? DEFAULT_BOOKMARK_INTERVAL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const start = options.after ?? (await store.getWorkflowEventHead());
  if (options.after !== undefined) await store.readWorkflowEventsAfter(options.after, { limit: 1 });

  /** The items this stream holds open, by ref. */
  const open = new Map<string, AttentionQueueItem>();
  /** The open item `runId` holds; a run holds at most one. */
  const heldBy = (runId: string): RunAttentionQueueItem | undefined => {
    for (const item of open.values()) if (isHeldByRun(item) && item.run.id === runId) return item;
    return undefined;
  };
  let follower: WorkflowEventFeedFollower | undefined;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let lastLineAt = Date.now();
  const position = (): WorkflowEventCursor => follower?.cursor() ?? start;

  // Every line, including asynchronous liveness lines, goes through one chain so the
  // listener sees one line at a time. Feed handlers await the original delivery.
  function emit(line: AttentionStreamLine): Promise<void> {
    if (closed) return Promise.resolve();
    lastLineAt = Date.now();
    const delivery = chain.then(() => listener(line));
    chain = delivery.catch(error => {
      getLog().warn(
        { err: error as Error, type: line.type },
        'workflow.attention_watch_listener_failed'
      );
    });
    return delivery;
  }

  const inQuery = (item: AttentionQueueItem): boolean =>
    isInAttentionScope(item.project, scope) && matchesAttentionLabels(item, labels);
  const emitOpen = async (
    item: AttentionQueueItem,
    cursor: WorkflowEventCursor,
    snapshot: boolean
  ): Promise<void> => {
    await emit({
      type: 'attention',
      cursor,
      snapshot,
      project: item.project,
      ...itemContext(item),
      item,
    });
    // Held only once the listener took the line, so a failed delivery sends it again.
    open.set(item.ref, item);
  };

  // A replayed event is not new life: only a new execution claim re-arms a lost run.
  const waiters = new Map<string, { claim: string | null; controller: AbortController }>();
  const lost = new Map<string, string | null>();
  const disarm = (runId: string): void => {
    waiters.get(runId)?.controller.abort();
    waiters.delete(runId);
  };
  const isWatched = (run: WorkflowRun, claim = executionClaim(run.metadata)): boolean =>
    waiters.get(run.id)?.claim === claim || lost.get(run.id) === claim;
  const arm = (run: WorkflowRun, project: ProjectRef | null): void => {
    const watchOwner = host.ownerLoss;
    if (watchOwner === undefined || closed) return;
    const runId = run.id;
    const claim = executionClaim(run.metadata);
    if (isWatched(run, claim)) return;
    disarm(runId);
    const controller = new AbortController();
    const { signal } = controller;
    waiters.set(runId, { claim, controller });
    void (async (): Promise<void> => {
      let result: Awaited<ReturnType<RunOwnerLossWatch>>;
      for (;;) {
        try {
          result = await watchOwner(runId, signal, claim);
          break;
        } catch (error) {
          if (signal.aborted) return;
          // A failed read says nothing about the owner; an orphan may commit no event that
          // would re-arm this watch, so it retries rather than goes quiet.
          getLog().warn(
            { err: error as Error, runId },
            'workflow.attention_watch_owner_watch_failed'
          );
          await abortableDelay(pollIntervalMs, signal);
          if (signal.aborted) return;
        }
      }
      const item = result === null ? null : await itemKeyOf(store, run);
      if (waiters.get(runId)?.controller !== controller || signal.aborted) return;
      waiters.delete(runId);
      if (result === null) return;
      lost.set(runId, claim);
      emit({
        type: 'owner_lost',
        cursor: position(),
        project,
        runId,
        ...runContext(run),
        observedStatus: result.observedStatus,
        item,
      });
    })();
  };
  const stopLiveness = (): void => {
    for (const { controller } of waiters.values()) controller.abort();
    waiters.clear();
  };

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async (): Promise<void> => {
      closed = true;
      stopLiveness();
      await follower?.close();
      await chain;
    })();
    return closing;
  };

  // 1. Refill the open set on every connect, reporting rows we cannot read.
  const { values, degraded } = splitAttentionRead(await listAttentionQueue(source));
  const snapshot = selectAttentionQueue(values, {
    scope,
    labels,
    order: { by: 'age' },
  });
  for (const item of snapshot) await emitOpen(item, start, true);
  for (const report of degraded) {
    await emit({ type: report.type, reason: report.reason, cursor: start });
  }
  // Runs with an unreadable row, already reported: a reconcile warns again only for a new one.
  let unreadableAskRuns = new Set(degraded.map(report => report.runId));
  // The snapshot read every item no run holds.
  let lastFullReadAt = Date.now();
  /** The runs delivered events since the last read of the items no run holds succeeded. */
  const changedRuns = new Set<string>();
  await emit({ type: 'ready', cursor: start });

  // 2. Arm liveness for every run running in scope, at start and on every caught-up read:
  // a claim commits no event, and an owner can die before it writes its first one.
  // A rescan skips a row whose project it cannot read and retries it next tick, so one
  // unreadable row cannot keep later claims unwatched; at start the failure still stops it.
  /** The run's project; undefined when a rescan could not read it. */
  const scannedProject = async (
    run: WorkflowRun,
    rescan: boolean
  ): Promise<ProjectRef | null | undefined> => {
    try {
      return await runProject(source, run);
    } catch (error) {
      if (!rescan) throw error;
      getLog().warn(
        { err: error as Error, runId: run.id },
        'workflow.attention_watch_run_project_read_failed'
      );
      return undefined;
    }
  };
  const armRunning = async (rescan = false): Promise<void> => {
    if (host.ownerLoss === undefined) return;
    for (let offset = 0; ; offset += RUNNING_PAGE_LIMIT) {
      const page = await store.listWorkflowRuns({
        status: 'running',
        limit: RUNNING_PAGE_LIMIT,
        offset,
      });
      for (const run of page.runs) {
        if (closed || isWatched(run)) continue;
        const project = await scannedProject(run, rescan);
        if (project !== undefined && isInAttentionScope(project, scope)) arm(run, project);
      }
      if (page.runs.length < RUNNING_PAGE_LIMIT || offset + RUNNING_PAGE_LIMIT >= page.total) break;
    }
  };

  // 3. The tail. Caches live for one page: a run is read once per page, after the page
  // was read, so the row reflects at least every event in it.
  let views = new Map<string, Promise<RunView | null>>();
  let codebases = new Map<string, ReturnType<IWorkflowStore['getCodebase']>>();
  let answers = new Map<string, AnswerOrigin>();
  const projectRun = async (
    runId: string,
    cache = new Map<string, ReturnType<IWorkflowStore['getCodebase']>>()
  ): Promise<RunView | null> => {
    const run = await store.getWorkflowRun(runId);
    if (run === null) return null;
    const item = await attentionQueueItemForRun(source, run, cache);
    return { run, item, project: item?.project ?? (await runProject(source, run, cache)) };
  };
  const viewOf = (runId: string): Promise<RunView | null> => {
    let view = views.get(runId);
    if (view === undefined) {
      view = projectRun(runId, codebases);
      view.catch(() => views.delete(runId));
      views.set(runId, view);
    }
    return view;
  };
  let blocked: { cursor: WorkflowEventCursor; warned: boolean } | undefined;
  const isolated = new Set<string>();

  const probeRunWitness = async (event: WorkflowRunDelivery['event']): Promise<boolean> => {
    try {
      // A cached success says nothing about whether reads work now.
      await projectRun(event.workflow_run_id);
      return true;
    } catch (error) {
      if (error instanceof WorkflowEventCursorError) throw error;
      getLog().debug(
        { err: error as Error, runId: event.workflow_run_id, eventId: event.id },
        'workflow.attention_watch_probe_failed'
      );
      return false;
    }
  };

  const hasReadableWitness = async (delivery: WorkflowRunDelivery): Promise<boolean> => {
    let cursor = delivery.cursor;
    const probed = new Set([delivery.event.workflow_run_id]);
    while (!closed) {
      const page = await store.readWorkflowEventsAfter(cursor, { limit: 100 });
      if (closed || page.events.length === 0) return false;
      for (const { event } of page.events) {
        if (closed) return false;
        if (probed.has(event.workflow_run_id)) continue;
        probed.add(event.workflow_run_id);
        if (await probeRunWitness(event)) return !closed;
      }
      cursor = page.next;
    }
    return false;
  };

  const retryDeliveryView = async (
    { event, cursor }: WorkflowRunDelivery,
    error: unknown
  ): Promise<RunView | null | undefined> => {
    const runId = event.workflow_run_id;
    const fields = { err: error as Error, runId, eventId: event.id, cursor };
    try {
      const view = await projectRun(runId);
      if (closed) throw error;
      views.set(runId, Promise.resolve(view));
      blocked = undefined;
      return view;
    } catch (retryError) {
      if (retryError instanceof WorkflowEventCursorError) throw retryError;
      if (closed) throw retryError;
      getLog().warn({ ...fields, retryError }, 'workflow.attention_watch_delivery_unreadable');
      isolated.add(runId);
      blocked = undefined;
      return undefined;
    }
  };

  const deliveryView = async (
    delivery: WorkflowRunDelivery
  ): Promise<RunView | null | undefined> => {
    const { event, cursor } = delivery;
    const runId = event.workflow_run_id;
    try {
      const view = await viewOf(runId);
      blocked = undefined;
      return view;
    } catch (error) {
      if (error instanceof WorkflowEventCursorError) throw error;
      const fields = { err: error as Error, runId, eventId: event.id, cursor };
      if (blocked?.cursor !== cursor) {
        blocked = { cursor, warned: false };
        getLog().warn(fields, 'workflow.attention_watch_delivery_failed');
        throw error;
      }
      if (!blocked.warned && !closed) {
        await emit({ type: 'degraded', reason: 'run_unreadable', cursor: position() });
        blocked.warned = true;
      }
      if (closed || !(await hasReadableWitness(delivery))) throw error;
      return retryDeliveryView(delivery, error);
    }
  };
  const reconciled = new Set<string>();

  /**
   * The run an answer was given from. Only the answer's event records it, and that event
   * can sit in a later page than the one that closes the item, so it is read by run.
   */
  const answeringRun = async (
    runId: string,
    occurrence: string
  ): Promise<AttentionAnsweringRun | null> => {
    const events = (await store.listEventsForRuns([runId], ['wait_answered'])).get(runId) ?? [];
    const answer = events.find(event => event.data.occurrence === occurrence);
    const fromRun = attentionAnsweringRunSchema.safeParse(answer?.data.fromRun);
    return fromRun.success ? fromRun.data : null;
  };

  const resolve = async (
    prev: RunAttentionQueueItem,
    cursor: WorkflowEventCursor,
    run: WorkflowRun | null
  ): Promise<void> => {
    const runId = prev.run.id;
    const occurrence = itemOccurrence(prev);
    const fromRow = run === null ? undefined : rowResolution(run, occurrence);
    const origin = occurrence === null ? undefined : answers.get(answerKey(runId, occurrence));
    const answered: Answered | undefined =
      fromRow ??
      (origin !== undefined ? { reason: 'answered', ...origin, answeredAt: null } : undefined);
    const resolution: Resolution =
      answered === undefined || occurrence === null
        ? { reason: 'withdrawn' }
        : { ...answered, answeredFromRun: await answeringRun(runId, occurrence) };
    await emit({
      type: 'resolved',
      cursor,
      project: prev.project,
      ...closedItemFields(prev),
      occurrence,
      ...resolution,
    });
    open.delete(prev.ref);
  };

  const reconcile = async (
    runId: string,
    view: RunView | null,
    cursor: WorkflowEventCursor
  ): Promise<void> => {
    const prev = heldBy(runId);
    const item = view?.item ?? null;
    if (item !== null && inQuery(item)) {
      // A new pause of the run has a new ref: the item it replaces closes first.
      if (prev !== undefined && prev.ref !== item.ref)
        await resolve(prev, cursor, view?.run ?? null);
      if (!isDeepStrictEqual(open.get(item.ref), item)) await emitOpen(item, cursor, false);
      return;
    }
    if (prev === undefined) return;
    // Still open at the same ref but no longer matching the labels: the stream stops
    // tracking it, and `unmatched` tells the consumer.
    if (item === null || item.ref !== prev.ref) await resolve(prev, cursor, view?.run ?? null);
    else open.delete(prev.ref);
  };

  /**
   * Items no run holds commit no event of their own to the feed, so they are read again
   * each time the tail reaches the head and compared with the open set. An ask's answer
   * or withdrawal writes an event on the run that left it, which brings the tail here.
   *
   * Reading every stop scans the install's run history, so that whole read runs once per
   * sweep interval. Any other read is scoped (`AttentionScope`) to the stops this stream shows,
   * so an item end, a start or a priority on one shows within a poll, and to the runs that
   * `changed`, with the stops a change to their items can show or hide through the queue's
   * dependency rule (`itemsAffectedBy`): a run that ended with a stop, a run that started on
   * an item and so ended or released a stop there, and a run that closed a blocker, however
   * far through work orders, all show on the tick that delivered the event. A quiet tick reads
   * only the stops it shows. Every other kind is read whole, as those are bounded by open
   * rows. The scope names every open stop, so either read can close any open item it no
   * longer lists. Resolves to the number of stopped items the read listed.
   */
  const reconcileItemsWithoutRun = async (changed?: readonly string[]): Promise<number> => {
    if (source.itemsWithoutRun === undefined) return 0;
    const cursor = position();
    const whole = changed === undefined;
    const scope: AttentionScope | undefined = whole
      ? undefined
      : {
          shown: [...open.values()].flatMap(item =>
            item.kind === 'stopped' ? [item.stoppedIn.runId] : []
          ),
          changed,
        };
    const read = splitAttentionRead(await source.itemsWithoutRun(scope));
    const now = new Map(read.values.filter(inQuery).map(item => [item.ref, item]));
    const unreadable = new Set(read.degraded.map(report => report.runId));
    if ([...unreadable].some(runId => !unreadableAskRuns.has(runId)))
      await emit({ type: 'degraded', reason: 'run_unreadable', cursor });
    // A scoped read cannot see an unreadable stopped run, which no shown item names, so it
    // forgets none: otherwise the next whole read would report it again.
    unreadableAskRuns = whole ? unreadable : new Set([...unreadableAskRuns, ...unreadable]);
    for (const prev of [...open.values()])
      if (!isHeldByRun(prev) && !now.has(prev.ref)) {
        // A degraded row names only its run, so any open ask of that run may be the one
        // that cannot be read: the watch cannot say it closed.
        if (prev.kind === 'attention' && unreadable.has(prev.askedIn?.runId ?? '')) continue;
        await emit({
          type: 'resolved',
          cursor,
          project: prev.project,
          ...closedItemFields(prev),
          occurrence: null,
          ...(await closedWithoutRun(store, prev.ref)),
        });
        open.delete(prev.ref);
      }
    for (const item of now.values())
      if (!isDeepStrictEqual(open.get(item.ref), item)) await emitOpen(item, cursor, false);
    return read.values.filter(item => item.kind === 'stopped').length;
  };

  /**
   * Setting or clearing an item's priority commits no event, so each paused run's open item
   * on an item is read for its priority each time the tail reaches the head, and sent again
   * when it changed. Items no run holds are read by `reconcileItemsWithoutRun`.
   */
  const refreshPriorities = async (): Promise<void> => {
    const cursor = position();
    for (const item of [...open.values()]) {
      if (!isHeldByRun(item) || item.item === undefined) continue;
      const priority = (await store.getItemPriority(item.item.id)) !== null;
      if (priority !== item.priority) await emitOpen({ ...item, priority }, cursor, false);
    }
  };

  // Only the events before the delivered terminal event count, so a replayed line keeps
  // its cause after the run resumed and failed again. A read failure fails the delivery,
  // which the follower retries.
  const failureCause = async (
    event: WorkflowEventRow,
    node: string | null
  ): Promise<{ node: string; errorClass: NodeFailureKind | null } | null> => {
    if (node === null) return null;
    const runId = event.workflow_run_id;
    const rows =
      (await store.listEventsForRuns([runId], ['node_failed', 'workflow_failed'])).get(runId) ?? [];
    const end = rows.findIndex(row => row.id === event.id);
    const failed = firstFailedNodeEvent(
      { first_failed_node: node },
      end === -1 ? rows : rows.slice(0, end)
    );
    return {
      node,
      errorClass: failed === undefined ? null : (recordedFailureKind(failed) ?? null),
    };
  };

  const emitUnmatched = async (
    { cursor, event }: WorkflowRunDelivery,
    view: RunView | null
  ): Promise<void> => {
    if (filtersLabels && event.event_type === 'attention_labeled' && view?.item) {
      const { item } = view;
      const occurrence = itemOccurrence(item);
      if (
        occurrence !== null &&
        occurrence === event.data.occurrence &&
        isInAttentionScope(item.project, scope) &&
        !matchesAttentionLabels(item, labels)
      )
        await emit({
          type: 'unmatched',
          cursor,
          project: item.project,
          ...closedItemFields(item),
          occurrence,
          revision: item.revision,
        });
    }
  };

  const emitLifecycle = async (
    delivery: WorkflowRunDelivery,
    view: RunView | null
  ): Promise<void> => {
    const { event } = delivery;
    const status = terminalRunStatusForEventType(event.event_type);
    if (status !== undefined) {
      const { outcome, firstFailedNode, reason } = terminalFacts(event, status);
      await emit({
        type: 'terminal',
        ...lifecycleFields(delivery, view),
        status,
        outcome,
        cause: status === 'failed' ? await failureCause(event, firstFailedNode) : null,
        ...(reason.length > 0 ? { reason } : {}),
      });
    }
    if (event.event_type === 'workflow_resumed')
      await emit({ type: 'resumed', ...lifecycleFields(delivery, view), status: 'running' });
    if (event.event_type === 'workflow_notice') {
      // The label filter selects notices as it selects items; a row that does not read
      // as a notice is not one.
      const notice = workflowNoticeDataSchema.safeParse(event.data);
      if (notice.success && matchesAttentionLabels(notice.data, labels))
        await emit({
          type: 'notice',
          ...lifecycleFields(delivery, view),
          at: event.created_at,
          ...notice.data,
        });
    }
  };

  const handle = async (delivery: WorkflowRunDelivery): Promise<void> => {
    const { cursor, event } = delivery;
    const runId = event.workflow_run_id;
    if (closed || isolated.has(runId)) return;
    const view = await deliveryView(delivery);
    if (closed || view === undefined) return;
    const inScope = view === null ? scope.kind === 'all' : isInAttentionScope(view.project, scope);
    if (view?.run.status !== 'running' || !inScope) disarm(runId);
    if (!reconciled.has(runId)) {
      await reconcile(runId, view, cursor);
      reconciled.add(runId);
    }
    await emitUnmatched(delivery, view);
    if (inScope) await emitLifecycle(delivery, view);
    if (view?.run.status === 'running' && inScope) arm(view.run, view.project);
  };

  try {
    await armRunning();
    follower = await followWorkflowEventFeed(store, start, handle, {
      pollIntervalMs,
      ...(host.doorbell ? { doorbell: host.doorbell } : {}),
      beginPage: page => {
        // Here, not in `handle`, which returns early for some runs whose events still count.
        for (const { event } of page.events) changedRuns.add(event.workflow_run_id);
        views = new Map();
        codebases = new Map();
        reconciled.clear();
        isolated.clear();
        answers = indexAnswers(page);
      },
      onCaughtUp: async () => {
        // Owner-loss discovery must not wait on an unrelated read: the reconcile's failure
        // still reaches the follower, after the scan ran.
        try {
          // A failed read keeps the changed runs for the next tick's.
          if (Date.now() - lastFullReadAt >= SWEEP_INTERVAL_MS) {
            const startedAt = Date.now();
            const stops = await reconcileItemsWithoutRun();
            lastFullReadAt = startedAt;
            // Info, not debug: the sweep is the one read left that grows with history, and
            // its cost on a real install decides whether it needs bounding too.
            getLog().info(
              { durationMs: Date.now() - startedAt, stops },
              'workflow.attention_watch_sweep_completed'
            );
          } else await reconcileItemsWithoutRun([...changedRuns]);
          changedRuns.clear();
          await refreshPriorities();
        } finally {
          await armRunning(true);
        }
        if (Date.now() - lastLineAt >= bookmarkIntervalMs)
          emit({ type: 'bookmark', cursor: position() });
      },
      onStopped: () => {
        emit({ type: 'error', error: 'cursor_invalid' });
        closed = true;
        stopLiveness();
      },
      logFields: { watch: 'attention' },
    });
  } catch (error) {
    // Already past `ready`: nothing else will close what was armed.
    await close();
    throw error;
  }
  return { close };
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
