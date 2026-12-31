/**
 * The attention queue as a stream (#3050), across runs including those started later.
 * Unreadable run deliveries may be omitted after a `degraded` warning, and an open ask
 * whose row turns unreadable stays open rather than reading as resolved.
 *
 * Queue items reflect the current row; lifecycle lines follow committed events so
 * transitions survive even when the row has already moved on. Out-of-process runs are
 * covered because the feed is the persisted store, not an in-process emitter.
 * A watch that completes no read for a while says so once (`degraded`, `not_reading`), and says
 * `reading` once it has caught up again. The watch reads only.
 */
import { splitAttentionRead } from './schemas/attention-degraded';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '@archon/paths';
import {
  attentionQueueItemsForRun,
  withAttentionClaims,
  isHeldByRun,
  listAttentionQueue,
  stallsGiveWay,
  runProject,
  type AttentionQueueItem,
  type AttentionQueueSource,
  type CodebaseCache,
  type RunAttentionQueueItem,
  heldRunOf,
  itemOccurrence,
  leftByRun,
} from './attention-queue';
import {
  inQuery,
  isInAttentionScope,
  matchesAttentionLabels,
  selectAttentionQueue,
} from './attention-query';
import type { ProjectRef } from './project-ref';
import type { AttentionStreamLine } from './attention-stream-line';
export { attentionStreamLineSchema, type AttentionStreamLine } from './attention-stream-line';
import type {
  AttentionWatch,
  AttentionWatchOptions,
  WorkflowEventDoorbell,
  WorkflowRunDelivery,
} from './engine-port';
import { startAttentionReadClock } from './attention-read-clock';
import { followWorkflowEventFeed, type WorkflowEventFeedFollower } from './run-subscription';
import { needsOwnProcess } from './run-attention-resolution';
import { readRunItemId } from './item-of-run';
import {
  isElsewhereItem,
  reconcileElsewhere,
  withElsewhere,
  type OwnerElsewhereObserver,
} from './attention-watch-elsewhere';
import { scopedRunOf, stoppedReadSchedule, type AttentionScope } from './attention-scope';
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
import {
  LIVE_WORKFLOW_STATUSES,
  attentionAnsweringRunSchema,
  terminalRunStatusForEventType,
  type AttentionAnsweringRun,
  type WorkflowRun,
  type WorkflowRunStatus,
} from './schemas/workflow-run';
import type { RunStopRequest } from './schemas/run-stop-request';
import { ownerLostAnswer } from './stuck-run';
import {
  executionClaim,
  WorkflowEventCursorError,
  type IWorkflowStore,
  type WorkflowEventCursor,
} from './store';
import { workflowNoticeDataSchema } from './workflow-notice';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_BOOKMARK_INTERVAL_MS = 30_000;
const DEFAULT_READ_CHECK_INTERVAL_MS = 10_000;
const UNFINISHED_PAGE_LIMIT = 100;

/**
 * Watches one execution claim until its owner is lost (what its row said then), the claim
 * changes, or the run stops needing its own process (null), including when a sub-run is now
 * the one to name. A loss means every process that could continue the run is proven gone.
 * Rejects or resolves early when `signal` aborts.
 */
export type RunOwnerLossWatch = (
  runId: string,
  signal: AbortSignal,
  claim: ReturnType<typeof executionClaim>
) => Promise<{ observedStatus: WorkflowRunStatus; stopRequested?: RunStopRequest } | null>;

/** What a host gives the watch beyond the store. */
export interface AttentionWatchHost
  extends Pick<AttentionQueueSource, 'branchOf' | 'itemsWithoutRun'> {
  /** Without it the stream reports no `owner_lost` and closes no stall for one. */
  ownerLoss?: RunOwnerLossWatch;
  /** Without it the stream carries no `owner_elsewhere` items. */
  ownerElsewhere?: OwnerElsewhereObserver;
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
  | 'getProjectIdentity'
  | 'getItem'
  | 'getItemPriority'
  | 'getItemAsk'
  | 'listWorkflowRuns'
  | 'listEventsForRuns'
  | 'listAttentionClaims'
  | 'subscribeAttention'
>;

/** What the queue reports for one run now: its row, its own items, its project. */
interface RunView {
  run: WorkflowRun;
  items: RunAttentionQueueItem[];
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

/** The key of the item `run`'s tree works on; null for none, or when unreadable so the line still goes out. */
async function itemKeyOf(store: AttentionWatchStore, run: WorkflowRun): Promise<string | null> {
  try {
    const itemId = await readRunItemId(store, run);
    return itemId === null ? null : ((await store.getItem(itemId))?.key ?? null);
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

type OwnerLoss = Awaited<ReturnType<RunOwnerLossWatch>>;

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
  options: AttentionWatchOptions & { bookmarkIntervalMs?: number; readCheckIntervalMs?: number }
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

  /** The items this stream holds open, by ref. */
  const open = new Map<string, AttentionQueueItem>();
  /** The open items the row of `runId` tells of: one for a pause, one per stalled stream. */
  const heldBy = (runId: string): RunAttentionQueueItem[] =>
    [...open.values()]
      .filter(isHeldByRun)
      .filter(item => item.run.id === runId && !isElsewhereItem(item));
  let follower: WorkflowEventFeedFollower | undefined;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let lastLineAt = Date.now();
  let undelivered = 0;
  /** Where the feed is read from; undefined until the head was read. */
  let start = options.after;
  const knownPosition = (): WorkflowEventCursor | undefined => follower?.cursor() ?? start;
  const position = (): WorkflowEventCursor => {
    const cursor = knownPosition();
    if (cursor === undefined) throw new Error('The attention watch has no feed position yet');
    return cursor;
  };

  // Every line, including asynchronous liveness lines, goes through one chain so the
  // listener sees one line at a time. Feed handlers await the original delivery.
  function emit(line: AttentionStreamLine): Promise<void> {
    if (closed) return Promise.resolve();
    lastLineAt = Date.now();
    undelivered += 1;
    const delivery = chain.then(() => listener(line));
    chain = delivery
      .catch(error => {
        getLog().warn(
          { err: error as Error, type: line.type },
          'workflow.attention_watch_listener_failed'
        );
      })
      .finally(() => {
        undelivered -= 1;
      });
    return delivery;
  }

  // Started before the first read, so it covers a start that hangs.
  const clock = startAttentionReadClock({
    checkIntervalMs: options.readCheckIntervalMs ?? DEFAULT_READ_CHECK_INTERVAL_MS,
    isPaused: () => undelivered > 0,
    onLost: withoutProgressMs => {
      const cursor = knownPosition();
      getLog().warn({ cursor, withoutProgressMs }, 'workflow.attention_watch_not_reading');
      emit({
        type: 'degraded',
        reason: 'not_reading',
        ...(cursor === undefined ? {} : { cursor }),
      });
    },
  });

  // The list's own rule (`inQuery`), so the install's own kinds show in every scope here too.
  const inWatch = (item: AttentionQueueItem): boolean => inQuery(item, { scope, labels });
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
  /** The owner watches are this stream's evidence, so no read of the feed waits on an owner. */
  const isOwnerLost = (run: WorkflowRun): boolean =>
    lost.has(run.id) && lost.get(run.id) === executionClaim(run.metadata);
  const isWatched = (run: WorkflowRun, claim = executionClaim(run.metadata)): boolean =>
    waiters.get(run.id)?.claim === claim || lost.get(run.id) === claim;
  const arm = (run: WorkflowRun, project: ProjectRef | null): void => {
    const watchOwner = host.ownerLoss;
    if (watchOwner === undefined || closed) return;
    const runId = run.id;
    const claim = executionClaim(run.metadata);
    if (isWatched(run, claim)) return;
    disarm(runId);
    lost.delete(runId);
    const controller = new AbortController();
    const { signal } = controller;
    waiters.set(runId, { claim, controller });
    void (async (): Promise<void> => {
      let result: OwnerLoss;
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
          // It rejects only when aborted, which the next line reads.
          await setTimeout(pollIntervalMs, undefined, { signal }).catch(() => undefined);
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
        ...result,
        item,
        // The watch read the row again when it judged the owner, so its facts are the newer ones.
        ...ownerLostAnswer(run, { ...result, status: result.observedStatus }),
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
      clock.stop();
      stopLiveness();
      await follower?.close();
      await chain;
    })();
    return closing;
  };

  // Runs with an unreadable row, already reported: a reconcile warns again only for a new one.
  let unreadableAskRuns = new Set<string>();
  const stoppedReads = stoppedReadSchedule();

  // Arm liveness for every run in scope that waits on a process itself (`needsOwnProcess`,
  // the list's rule), at start and on every caught-up read: a claim commits no event, and an
  // owner can die before it writes its first one. A pending top-level run is left out: it
  // waits for its start, which no owner endpoint tells about.
  // A rescan skips a row it cannot read and retries it next tick, so one unreadable row
  // cannot keep later claims unwatched; at start the failure still stops it.
  const armScanned = async (run: WorkflowRun, rescan: boolean): Promise<void> => {
    if (run.status === 'pending' && run.parent_run_id === null) return;
    try {
      if (!(await needsOwnProcess(store, run))) return;
      const project = await runProject(source, run);
      if (isInAttentionScope(project, scope)) arm(run, project);
    } catch (error) {
      if (!rescan) throw error;
      getLog().warn(
        { err: error as Error, runId: run.id },
        'workflow.attention_watch_run_scan_failed'
      );
    }
  };
  const armUnfinished = async (rescan = false): Promise<void> => {
    if (host.ownerLoss === undefined) return;
    for (let offset = 0; ; offset += UNFINISHED_PAGE_LIMIT) {
      const page = await store.listWorkflowRuns({
        status: [...LIVE_WORKFLOW_STATUSES],
        limit: UNFINISHED_PAGE_LIMIT,
        offset,
      });
      for (const run of page.runs) if (!closed && !isWatched(run)) await armScanned(run, rescan);
      if (page.runs.length < UNFINISHED_PAGE_LIMIT || offset + UNFINISHED_PAGE_LIMIT >= page.total)
        break;
    }
  };

  // The tail. Caches live for one page: a run is read once per page, after the page
  // was read, so the row reflects at least every event in it.
  let views = new Map<string, Promise<RunView | null>>();
  let codebases: CodebaseCache = new Map();
  let answers = new Map<string, AnswerOrigin>();
  const projectRun = async (
    runId: string,
    cache: CodebaseCache = new Map()
  ): Promise<RunView | null> => {
    const run = await store.getWorkflowRun(runId);
    if (run === null) return null;
    const own = await attentionQueueItemsForRun(source, run, cache, isOwnerLost);
    const items = await withAttentionClaims(source, stallsGiveWay(own, open.values()));
    return { run, items, project: await runProject(source, run, cache) };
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
    const items = view?.items ?? [];
    const shown = items.filter(inWatch);
    // What closed goes first: a new pause of the run has a new ref.
    for (const prev of heldBy(runId)) {
      if (shown.some(item => item.ref === prev.ref)) continue;
      // Still open at the same ref but no longer matching the labels: the stream stops
      // tracking it, and `unmatched` tells the consumer.
      if (items.some(item => item.ref === prev.ref)) open.delete(prev.ref);
      else await resolve(prev, cursor, view?.run ?? null);
    }
    for (const item of shown)
      if (!isDeepStrictEqual(open.get(item.ref), item)) await emitOpen(item, cursor, false);
  };

  /**
   * Close the items of runs whose own owner this stream reported gone: a stall or a stop, and
   * the question a run asked before it was cancelled, since the cancel commits no event. A dead
   * owner commits none either, so this runs each time the tail reaches the head. A run that
   * cannot be read keeps its items until a later pass, and an event still to be delivered owns
   * any other change to the run.
   */
  const closeLostRunItems = async (): Promise<void> => {
    for (const item of [...open.values()]) {
      if (!isHeldByRun(item) || !lost.has(item.run.id)) continue;
      try {
        const run = await store.getWorkflowRun(item.run.id);
        if (run !== null && isOwnerLost(run) && (await needsOwnProcess(store, run)))
          await resolve(item, position(), run);
      } catch (error) {
        getLog().warn(
          { err: error as Error, runId: item.run.id },
          'workflow.attention_watch_lost_run_read_failed'
        );
      }
    }
  };

  /**
   * Items no run holds commit no event of their own to the feed, so they are read again
   * when the tail reaches the head after the attention signal moved or a page delivered runs
   * not yet read (`readsAttention`), and compared with the open set.
   * Stopped items are read as `stoppedReadSchedule` scopes them; the scope names every open
   * stop and failed run that stopped no item (`scopedRunOf`), so either read can close any open item it no longer lists. Resolves to the number
   * of stopped items the read listed.
   */
  const reconcileItemsWithoutRun = async (scope?: AttentionScope): Promise<number> => {
    if (source.itemsWithoutRun === undefined) return 0;
    const cursor = position();
    const read = splitAttentionRead(await source.itemsWithoutRun(scope));
    const now = new Map(read.values.filter(inWatch).map(item => [item.ref, item]));
    const unreadable = new Set(read.degraded.map(report => report.runId));
    if ([...unreadable].some(runId => !unreadableAskRuns.has(runId)))
      await emit({ type: 'degraded', reason: 'run_unreadable', cursor });
    // A scoped read cannot see an unreadable stopped run, which no shown item names, so it
    // forgets none: otherwise the next whole read would report it again.
    unreadableAskRuns =
      scope === undefined ? unreadable : new Set([...unreadableAskRuns, ...unreadable]);
    for (const prev of [...open.values()])
      if (!isHeldByRun(prev) && !now.has(prev.ref)) {
        // A degraded row names only its run, so any open ask of that run may be the one
        // that cannot be read: the watch cannot say it closed.
        if (prev.kind === 'ask' && unreadable.has(prev.askedIn?.runId ?? '')) continue;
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
   * on an item is read for its priority with `reconcileItemsWithoutRun`, and sent again when
   * it changed. Items no run holds are read by `reconcileItemsWithoutRun`.
   */
  const refreshPriorities = async (): Promise<void> => {
    const cursor = position();
    for (const item of [...open.values()]) {
      if (!isHeldByRun(item) || item.item === undefined) continue;
      const priority = (await store.getItemPriority(item.item.id)) !== null;
      if (priority !== item.priority) await emitOpen({ ...item, priority }, cursor, false);
    }
  };

  const emitUnmatched = async (
    { cursor, event }: WorkflowRunDelivery,
    view: RunView | null
  ): Promise<void> => {
    if (!filtersLabels || event.event_type !== 'attention_labeled') return;
    for (const item of view?.items ?? []) {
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
      // The cause is the record's on this event, so a replayed line keeps its cause after the
      // run resumed and failed again.
      const { outcome, firstFailedNode, firstFailedKind, reason } = terminalFacts(event, status);
      await emit({
        type: 'terminal',
        ...lifecycleFields(delivery, view),
        status,
        outcome,
        cause:
          status === 'failed' && firstFailedNode !== null
            ? { node: firstFailedNode, errorClass: firstFailedKind }
            : null,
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

  const handleDelivery = async (delivery: WorkflowRunDelivery): Promise<void> => {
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
  const handle = async (delivery: WorkflowRunDelivery): Promise<void> => {
    await handleDelivery(delivery);
    clock.progressed();
  };

  /**
   * Whether the tail reaching the head reads what commits no event: first, then after the
   * attention signal moved, while delivered runs are not yet read or when an owed sweep is due; on
   * every tick for a store with no signal. The pending runs matter because a move can be consumed by a read that ran
   * before the event that caused it committed: that read cannot see the run, and the next page
   * delivers it with no move left. The flag clears before the read, so a move during it is kept
   * for the next; a read that throws sets it again, so the next tick repeats it.
   */
  let attentionMoved = true;
  const readsAttention = (): boolean => {
    if (store.subscribeAttention !== undefined && !attentionMoved && !stoppedReads.pending())
      return false;
    attentionMoved = false;
    return true;
  };
  const readWhatCommitsNoEvent = async (): Promise<void> => {
    try {
      await stoppedReads.read([...open.values()].flatMap(scopedRunOf), reconcileItemsWithoutRun);
      await reconcileElsewhere(source, host.ownerElsewhere, open, inWatch, {
        close: item => resolve(item, position(), null),
        send: item => emitOpen(item, position(), false),
        refresh: async runId => reconcile(runId, await projectRun(runId), position()),
      });
      await refreshPriorities();
    } catch (error) {
      attentionMoved = true;
      throw error;
    }
  };
  const readAtHead = async (): Promise<void> => {
    // Owner-loss discovery must not wait on an unrelated read: the reconcile's failure
    // still reaches the follower, after the scan ran.
    try {
      if (readsAttention()) await readWhatCommitsNoEvent();
      await closeLostRunItems();
    } finally {
      await armUnfinished(true);
    }
  };
  // A move also ticks the tail, so the read runs without waiting for the next poll.
  const doorbell = async (ring: () => void): Promise<() => void> => {
    const unsubscribeEvents = await host.doorbell?.(ring);
    const unsubscribeAttention = await store.subscribeAttention?.(() => {
      attentionMoved = true;
      ring();
    });
    return async () => {
      unsubscribeEvents?.();
      await unsubscribeAttention?.();
    };
  };

  try {
    if (options.after === undefined) start = await store.getWorkflowEventHead();
    else await store.readWorkflowEventsAfter(options.after, { limit: 1 });
    const from = position();
    // Refill the open set on every connect, reporting rows we cannot read.
    const listed = await listAttentionQueue(source);
    const { values, degraded } = splitAttentionRead(
      await withElsewhere(source, host.ownerElsewhere, listed)
    );
    clock.progressed();
    const snapshot = selectAttentionQueue(values, { scope, labels, order: { by: 'age' } });
    for (const item of snapshot) await emitOpen(item, from, true);
    for (const report of degraded)
      await emit({ type: report.type, reason: report.reason, cursor: from });
    unreadableAskRuns = new Set(degraded.map(report => report.runId));
    await emit({ type: 'ready', cursor: from });
    await armUnfinished();
    follower = await followWorkflowEventFeed(store, from, handle, {
      pollIntervalMs,
      doorbell,
      beginPage: page => {
        // Here, not in `handle`, which returns early for some runs whose events still count.
        stoppedReads.noteEvents(page.events.map(({ event }) => event.workflow_run_id));
        views = new Map();
        codebases = new Map();
        reconciled.clear();
        isolated.clear();
        answers = indexAnswers(page);
      },
      onCaughtUp: async () => {
        await clock.catchUp(readAtHead, async () => {
          getLog().info({ cursor: position() }, 'workflow.attention_watch_reading');
          await emit({ type: 'reading', cursor: position() });
        });
        if (Date.now() - lastLineAt >= bookmarkIntervalMs)
          emit({ type: 'bookmark', cursor: position() });
      },
      onStopped: () => {
        emit({ type: 'error', error: 'cursor_invalid' });
        closed = true;
        clock.stop();
        stopLiveness();
      },
      logFields: { watch: 'attention' },
    });
  } catch (error) {
    // The caller got no watch to close, so the clock and what was armed stop here.
    await close();
    throw error;
  }
  return { close };
}
