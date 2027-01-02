/**
 * The attention queue: everything that needs someone, as a typed item an answerer outside
 * Archon can list, filter, count and read without parsing prose (#4039).
 *
 * `listAttentionQueue` is the one reader. A paused or stalled run is not stored as an item:
 * it is derived into one each time the list is read (`toAttentionQueueItems`), so the run
 * keeps owning its pause or stall. An item may also have no run; `AttentionQueueSource.itemsWithoutRun`
 * is where those come from. Labels are data. The queue filters them by exact match and
 * sorts them as plain strings, and nothing here depends on who is asking.
 */
import { runStopRequest, type RunStopRequest } from './schemas/run-stop-request';
import {
  isAttentionDegraded,
  scopeAttentionDegraded,
  splitAttentionRead,
  type AttentionDegraded,
  type AttentionRead,
} from './schemas/attention-degraded';
import {
  selectAttentionQueue,
  type AttentionQueueOrder,
  type AttentionQueueQuery,
} from './attention-query';
import {
  takesOnlyAbandon,
  queuedRunAttention,
  runAttention,
  type QueuedRunAttention,
  type WorkflowItem,
  type WorkflowRun,
} from './schemas/workflow-run';
import { readParentRecord, readRootRun } from './item-of-run';
import {
  elsewhereFacts,
  observeElsewhere,
  observeLostOwners,
  type LostOwner,
  type OwnerObserver,
  type WaitedOnElsewhere,
} from './owner-observation';
import {
  needsOwnProcess,
  resolveRunAttention,
  type RunAttentionReadStore,
} from './run-attention-resolution';
import { ownerLostRun } from './owner-lost-text';
import { ownerLostAnswer } from './stuck-run';
import { projectRef, projectRefForRun, type ProjectRef } from './project-ref';
import { stateProjectKeySchema } from './state-document-store';
import type { RunOwnerObservation } from './schemas/workflow-run-listing';
import type { IWorkflowStore } from './store';
import type { PreparingStart } from './resource-start-store';
import type { AttentionScope, ItemAttentionScope } from './attention-scope';
import { isItemWithoutRunRef } from './attention-item-refs';
import { readRunLimit } from './node-record-reader';
import { heldRun, toAttentionQueueItems, type AttentionQueueItemSources } from './run-queue-items';
import { runIdOfRef, runItemRef } from './schemas/run-item-ref';
import type { AttentionClaim } from './schemas/attention-claim';

export { eventWaitRef, signalWaitCommand } from './run-queue-items';
export { runIdOfRef } from './schemas/run-item-ref';

export {
  fanOutPositionSchema,
  attentionQueueContextSchema,
  attentionQueueItemVariants,
  attentionQueueItemSchema,
  refusedStartSchema,
  usageLimitName,
  type FanOutPosition,
  type AttentionQueueItem,
} from './attention-queue-item';
import type { AttentionQueueItem } from './attention-queue-item';
/** An item a run holds. */
export type RunAttentionQueueItem = Exclude<
  AttentionQueueItem,
  { kind: Exclude<AttentionQueueItemWithoutRun['kind'], 'ask'> }
> & {
  run: object;
};
/** True when a run holds `item`; narrows to its `run`. */
export function isHeldByRun(item: AttentionQueueItem): item is RunAttentionQueueItem {
  return 'run' in item && item.run !== undefined;
}
/** The run that holds `item`, or undefined when no run holds it. */
export function heldRunOf(item: AttentionQueueItem): RunAttentionQueueItem['run'] | undefined {
  return isHeldByRun(item) ? item.run : undefined;
}
/** The occurrence an answer to `item` resolves; null for an item nobody answers. */
export function itemOccurrence(item: AttentionQueueItem): string | null {
  const run = heldRunOf(item);
  return run !== undefined && 'occurrence' in run ? run.occurrence : null;
}
/** The ended run that left an item no run holds (an ask, overdue waits, a stop, its failure), else undefined. */
export function leftByRun(
  item: AttentionQueueItem
): { runId: string; workflow: string } | undefined {
  if (item.kind === 'ask') return item.askedIn;
  if (item.kind === 'stopped')
    return { runId: item.stoppedIn.runId, workflow: item.stoppedIn.workflow };
  if (item.kind === 'run_failed') return item.failedIn;
  return item.kind === 'overdue_wait' ? item.waitingIn : undefined;
}
/** An ask a completed run left: a question no run holds. */
export type AskQueueItem = Extract<AttentionQueueItem, { kind: 'ask' }> & {
  run?: undefined;
};
/** An item no run holds. */
export type AttentionQueueItemWithoutRun =
  | AskQueueItem
  | Extract<
      AttentionQueueItem,
      {
        kind:
          | 'overdue_wait'
          | 'stopped'
          | 'run_failed'
          | 'refused_start'
          | 'preparation_lost'
          | 'unreadable_start'
          | 'undrained_start'
          | 'unmet_hold'
          | 'drain_failed'
          | 'usage_limited_start'
          | 'no_waker'
          | 'unread_trigger_files'
          | 'overdue_clock'
          | 'wake_job_failing'
          | 'event_sources'
          | 'container_leaked'
          | 'processes_left';
      }
    >;
/** An overdue wait's queue item. */
export type OverdueWaitQueueItem = Extract<AttentionQueueItem, { kind: 'overdue_wait' }>;
/** A stopped item's queue item. */
export type StoppedQueueItem = Extract<AttentionQueueItem, { kind: 'stopped' }>;
/** The queue item of a failed run that observes its item. */
export type RunFailedQueueItem = Extract<AttentionQueueItem, { kind: 'run_failed' }>;
/** A refused start's queue item. */
export type RefusedStartQueueItem = Extract<AttentionQueueItem, { kind: 'refused_start' }>;
/** A lost binding preparation's queue item. */
export type PreparationLostQueueItem = Extract<AttentionQueueItem, { kind: 'preparation_lost' }>;
/** A leaked managed container's queue item. */
export type ContainerLeakedQueueItem = Extract<AttentionQueueItem, { kind: 'container_leaked' }>;
/** The queue item of the processes an ended run left. */
export type ProcessesLeftQueueItem = Extract<AttentionQueueItem, { kind: 'processes_left' }>;
/** An unreadable queued request's queue item. */
export type UnreadableStartQueueItem = Extract<AttentionQueueItem, { kind: 'unreadable_start' }>;
/** The queue item of a queued request on a host this install does not drain. */
export type UndrainedStartQueueItem = Extract<AttentionQueueItem, { kind: 'undrained_start' }>;
/** The queue item of a condition that waits for good unless someone acts. */
export type UnmetHoldQueueItem = Extract<AttentionQueueItem, { kind: 'unmet_hold' }>;
/** The queue item of a host that could not start work waiting on it. */
export type DrainFailedQueueItem = Extract<AttentionQueueItem, { kind: 'drain_failed' }>;

/** What the queue reads: the store, and the host's record of each checkout's branch. */
export interface AttentionQueueSource {
  store: Pick<
    IWorkflowStore,
    | 'listAttentionQueueRows'
    | 'getWorkflowRun'
    | 'getWorkflowRunForAttention'
    | 'getProjectIdentity'
    | 'getItem'
    | 'getItemPriority'
    | 'listEventsForRuns'
    | 'listAttentionClaims'
    | 'subscribeAttention'
  >;
  /** The branch of a run's checkout; null when the host has no record of one. */
  branchOf(run: WorkflowRun): Promise<string | null>;
  /**
   * The open items no run holds, such as the asks completed runs left, their overdue waits and
   * the items they stopped (the readers in `queue-items-without-run.ts`), which a host sets here. It is where a source of such items joins the one reader. An entry
   * that does not read is reported in its place. With a watch's `scope`, stopped items and failed
   * runs that stopped no item only where it covers them (`AttentionScope`); one outside it is
   * absent, open or not. With an item's (`ItemAttentionScope`), only what can name that item, each
   * kind read for it alone; a kind that never names an item is not read.
   * With `reads`, the host uses the reads a caller already made instead of reading again, so
   * an item read and its questions see one snapshot (`readOpenEntries` in `item-open.ts`).
   */
  itemsWithoutRun?(
    scope?: AttentionScope | ItemAttentionScope,
    reads?: { preparing: readonly PreparingStart[] }
  ): Promise<readonly AttentionRead<AttentionQueueItemWithoutRun>[]>;
  /**
   * Without it the queue lists no `owner_lost` and no `owner_elsewhere` items, and an item read
   * observes no owners.
   */
  ownerLost?: OwnerObserver;
}

/**
 * `items` with the claim each question's operator holds now: the one place a queue read
 * attaches claims, so every list, read and feed shows the same holder. Other kinds take no
 * claim, so only the questions' are read.
 */
export async function withAttentionClaims<T extends AttentionRead<AttentionQueueItem>>(
  source: Pick<AttentionQueueSource, 'store'>,
  items: readonly T[]
): Promise<T[]> {
  const refs = items.flatMap(item =>
    isAttentionDegraded(item) || item.kind !== 'ask' ? [] : [item.ref]
  );
  if (refs.length === 0) return [...items];
  const claims = await source.store.listAttentionClaims(refs);
  return items.map(item => withClaim(claims, item));
}

/** `item` with its claim (`withAttentionClaims`), for a read of one item. */
export async function withAttentionClaim<T extends AttentionQueueItem>(
  source: Pick<AttentionQueueSource, 'store'>,
  item: T
): Promise<T> {
  const [claimed = item] = await withAttentionClaims(source, [item]);
  return claimed;
}

function withClaim<T extends AttentionRead<AttentionQueueItem>>(
  claims: ReadonlyMap<string, AttentionClaim>,
  item: T
): T {
  if (isAttentionDegraded(item) || item.kind !== 'ask') return item;
  const claim = claims.get(item.ref);
  return claim === undefined ? item : { ...item, claim };
}

/** The item `itemId` names and whether it has priority, as a queue item carries them. */
export async function queueItemOf(
  store: Pick<IWorkflowStore, 'getItem' | 'getItemPriority'>,
  itemId: string | null
): Promise<Pick<AttentionQueueItemSources, 'item' | 'priority'>> {
  const item = itemId === null ? null : await store.getItem(itemId);
  return withPriority(store, item);
}

/**
 * The project of an item no run names one for: the registered project that has the item's key
 * now, else the key alone. Null without an item, or for a key that is no project key.
 */
export async function itemProject(
  store: Pick<IWorkflowStore, 'getProjectByKey'>,
  item: WorkflowItem | null
): Promise<ProjectRef | null> {
  if (item === null || !stateProjectKeySchema.safeParse(item.projectKey).success) return null;
  return projectRef(item.projectKey, await store.getProjectByKey(item.projectKey));
}

/** `item` and whether it has priority; false without an item. */
export async function withPriority(
  store: Pick<IWorkflowStore, 'getItemPriority'>,
  item: WorkflowItem | null
): Promise<Pick<AttentionQueueItemSources, 'item' | 'priority'>> {
  return { item, priority: item !== null && (await store.getItemPriority(item.id)) !== null };
}

export type CodebaseCache = Map<string, Promise<AttentionQueueItemSources['codebase']>>;

/** The codebase `run` is in, read once per `codebases`; null when it is in none. */
export function codebaseFor(
  source: { store: Pick<IWorkflowStore, 'getProjectIdentity'> },
  run: WorkflowRun,
  codebases: CodebaseCache
): Promise<AttentionQueueItemSources['codebase']> {
  if (run.codebase_id === null) return Promise.resolve(null);
  const cached = codebases.get(run.codebase_id) ?? source.store.getProjectIdentity(run.codebase_id);
  codebases.set(run.codebase_id, cached);
  return cached;
}

/** The project `run` belongs to, by the rule its queue item reports. */
export async function runProject(
  source: { store: Pick<IWorkflowStore, 'getProjectIdentity'> },
  run: WorkflowRun,
  codebases: CodebaseCache = new Map()
): Promise<ProjectRef | null> {
  return projectRefForRun(run, await codebaseFor(source, run, codebases));
}

/** `store` with a row that does not read as missing: that row's own queue entry reports it. */
export function readableRuns(
  store: Pick<IWorkflowStore, 'getWorkflowRunForAttention'>
): RunAttentionReadStore {
  return {
    getWorkflowRun: async id => {
      const run = await store.getWorkflowRunForAttention(id);
      return run === null || isAttentionDegraded(run) ? null : run;
    },
  };
}

/** Whether `run`'s own owner is proven gone; an owner nobody could observe is not. */
type OwnerLostCheck = (run: WorkflowRun) => boolean | Promise<boolean>;

/**
 * The items `run` holds for `attention`. This is where a lost owner ends a stall: a process
 * that died mid-call leaves it on the row, and nothing is left to end the turn. Only the
 * stalled run's own owner counts, because sub-runs can run in processes of their own: a lost
 * parent or sibling says nothing about a live one. The list and the stream pass the
 * owners they observed; the single read has already answered `owner_lost` for such a run.
 */
async function itemsFor(
  source: AttentionQueueSource,
  run: WorkflowRun,
  attention: QueuedRunAttention,
  codebases: CodebaseCache,
  isOwnerLost: OwnerLostCheck
): Promise<RunAttentionQueueItem[]> {
  if (attention.kind === 'stalled_tool_calls' && (await isOwnerLost(run))) return [];
  return toAttentionQueueItems(run, attention, {
    ...(await itemSources(source, run, codebases)),
    ...(attention.kind === 'usage_limit' ? { limit: await readRunLimit(source.store, run) } : {}),
    ...(attention.kind === 'unreadable'
      ? { parent: await readParentRecord(source.store, run) }
      : {}),
  });
}

/**
 * The attention that makes `run` an item of its own: what the walk the single read uses says
 * of `run` itself. The walk reads the run's own row first. A parent blocked on sub-runs is an
 * item only when the walk stops at the parent, because its sub-run tree cannot be read;
 * otherwise the walk reaches a child, which is listed by its own row.
 */
async function ownQueuedAttention(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<QueuedRunAttention | undefined> {
  const resolution = await resolveRunAttention(source.store, run);
  return resolution.kind === 'attention' && resolution.attention.runId === run.id
    ? queuedRunAttention(run, resolution.attention)
    : undefined;
}

/** What the queue item of a run says of the run beyond its attention. */
async function itemSources(
  source: AttentionQueueSource,
  run: WorkflowRun,
  codebases: CodebaseCache
): Promise<AttentionQueueItemSources> {
  return {
    codebase: await codebaseFor(source, run, codebases),
    branch: await source.branchOf(run),
    // Only a run started for an item has one, so most reads skip the store.
    ...(await queueItemOf(
      source.store,
      (await readRootRun(readableRuns(source.store), run))?.item_id ?? null
    )),
  };
}

/** The `stopping` item of `run`, which was asked to stop. */
async function stoppingItem(
  source: AttentionQueueSource,
  run: WorkflowRun,
  stopRequested: RunStopRequest,
  codebases: CodebaseCache
): Promise<RunAttentionQueueItem> {
  const sources = await itemSources(source, run, codebases);
  return {
    kind: 'stopping',
    ref: runItemRef(run.id),
    project: projectRefForRun(run, sources.codebase),
    ...(sources.item === null ? {} : { item: sources.item }),
    priority: sources.priority,
    revision: 1,
    labels: {},
    pausedAt: stopRequested.at,
    run: heldRun(run, sources),
    stopRequested,
  };
}

/**
 * The items `run` holds on its own: one for a paused run, one for a run asked to stop, which
 * its stalls no longer matter to, one per stalled stream of any other
 * running run, and none for any other run or for a parent whose walk reaches a child,
 * which is an item by its own row. The list and the stream use this one rule, and
 * each passes the owners it observed as `isOwnerLost`.
 */
export async function attentionQueueItemsForRun(
  source: AttentionQueueSource,
  run: WorkflowRun,
  codebases: CodebaseCache = new Map(),
  isOwnerLost: OwnerLostCheck = () => false
): Promise<RunAttentionQueueItem[]> {
  const stop = runStopRequest(run);
  if (stop !== undefined)
    return (await isOwnerLost(run)) ? [] : [await stoppingItem(source, run, stop, codebases)];
  const attention = await ownQueuedAttention(source, run);
  return attention === undefined ? [] : itemsFor(source, run, attention, codebases, isOwnerLost);
}

/** A requested stop that `run`'s gone executor never carried out. */
function stopRequestOf(run: WorkflowRun): { stopRequested?: RunStopRequest } {
  const stop = runStopRequest(run);
  return stop === undefined ? {} : { stopRequested: stop };
}

/** The `owner_lost` item of `run`, whose owner `lost` proves gone. */
async function ownerLostItem(
  source: AttentionQueueSource,
  run: WorkflowRun,
  lost: LostOwner,
  codebases: CodebaseCache
): Promise<RunAttentionQueueItem> {
  const sources = await itemSources(source, run, codebases);
  return {
    kind: 'owner_lost',
    ref: runItemRef(run.id),
    project: projectRefForRun(run, sources.codebase),
    ...(sources.item === null ? {} : { item: sources.item }),
    priority: sources.priority,
    revision: 1,
    labels: {},
    pausedAt: null,
    run: heldRun(run, sources),
    observedStatus: run.status,
    ...lost,
    ...stopRequestOf(run),
    ...ownerLostAnswer(run, { ...ownerLostRun(run), ...lost }),
  };
}

/**
 * The runs of `runs` that wait on a process themselves (`needsOwnProcess`) and whose owner is
 * proven gone, each with what proves it.
 */
async function lostOwnersOf(
  source: AttentionQueueSource,
  runs: readonly WorkflowRun[]
): Promise<ReadonlyMap<string, LostOwner>> {
  if (source.ownerLost === undefined) return new Map();
  const reader = readableRuns(source.store);
  const waiting: WorkflowRun[] = [];
  for (const run of runs) if (await needsOwnProcess(reader, run)) waiting.push(run);
  const observed = await observeLostOwners(source.ownerLost, waiting);
  return new Map(
    waiting.flatMap((run, index) => {
      const lost = observed[index];
      return lost == null ? [] : [[run.id, lost] as const];
    })
  );
}

/** The `owner_elsewhere` item of `run`, whose process `elsewhere` names. */
async function ownerElsewhereItem(
  source: AttentionQueueSource,
  run: WorkflowRun,
  elsewhere: WaitedOnElsewhere,
  codebases: CodebaseCache
): Promise<RunAttentionQueueItem> {
  const sources = await itemSources(source, run, codebases);
  const facts = elsewhereFacts(run, elsewhere);
  return {
    kind: 'owner_elsewhere',
    ref: runItemRef(run.id),
    project: projectRefForRun(run, sources.codebase),
    ...(sources.item === null ? {} : { item: sources.item }),
    priority: sources.priority,
    revision: 1,
    labels: {},
    pausedAt: null,
    ...facts,
    run: { ...heldRun(run, sources), ...facts.run },
  };
}

/**
 * The `owner_elsewhere` items of `runs`, in their order, by the one rule the list, the single
 * read and the stream share. A run that rule could not judge is reported unreadable.
 */
export async function ownerElsewhereItems(
  source: AttentionQueueSource,
  observer: Pick<OwnerObserver, 'elsewhere'> | undefined,
  runs: readonly WorkflowRun[],
  now: number = Date.now()
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  if (observer === undefined) return [];
  const observed = await observeElsewhere(observer, runs, now);
  const items: AttentionRead<RunAttentionQueueItem>[] = [];
  const codebases: CodebaseCache = new Map();
  for (const [index, run] of runs.entries()) {
    const found = observed[index];
    if (found === 'unreadable')
      items.push({ type: 'degraded', reason: 'run_unreadable', runId: run.id });
    else if (found != null) items.push(await ownerElsewhereItem(source, run, found, codebases));
  }
  return items;
}

/**
 * `items` without the stalls of the runs `replacing` lists as `owner_elsewhere`: such a stall
 * tells of a call only the quiet process could end, as one of a lost owner does (`itemsFor`).
 * The list and the stream each pass the items they show; the single read answers with the
 * `owner_elsewhere` item before it looks for a stall.
 */
export function stallsGiveWay<T extends AttentionRead<AttentionQueueItem>>(
  items: readonly T[],
  replacing: Iterable<AttentionRead<AttentionQueueItem>>
): T[] {
  const quiet = new Set<string>();
  for (const item of replacing)
    if (!isAttentionDegraded(item) && item.kind === 'owner_elsewhere') quiet.add(item.run.id);
  return items.filter(
    item => isAttentionDegraded(item) || item.kind !== 'stalled' || !quiet.has(item.run.id)
  );
}

/** The items the store's queue rows hold, in the rows' order. */
async function runAttentionQueueItems(
  source: AttentionQueueSource,
  runs: readonly AttentionRead<WorkflowRun>[],
  isOwnerLost: OwnerLostCheck
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  const unreadableIds = new Set(splitAttentionRead(runs).degraded.map(report => report.runId));
  const reportedUnreadableRun = new Error('Run already reported unreadable by attention batch');
  const unreadableDescendant = new Error('Unreadable attention descendant');
  const batchSource: AttentionQueueSource = {
    ...source,
    store: {
      listAttentionQueueRows: runIds => source.store.listAttentionQueueRows(runIds),
      getWorkflowRunForAttention: id => source.store.getWorkflowRunForAttention(id),
      getProjectIdentity: id => source.store.getProjectIdentity(id),
      getItem: id => source.store.getItem(id),
      getItemPriority: id => source.store.getItemPriority(id),
      listEventsForRuns: (...args) => source.store.listEventsForRuns(...args),
      listAttentionClaims: refs => source.store.listAttentionClaims(refs),
      getWorkflowRun: async id => {
        // The batch already reports this row. Rereading it could log stored parser text;
        // treating it as missing would instead invent a missing-child queue item.
        if (unreadableIds.has(id)) throw reportedUnreadableRun;
        const child = await source.store.getWorkflowRunForAttention(id);
        if (child !== null && isAttentionDegraded(child)) throw unreadableDescendant;
        return child;
      },
    },
  };
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<RunAttentionQueueItem>[] = [];
  for (const run of runs) {
    if (isAttentionDegraded(run)) {
      items.push(run);
      continue;
    }
    try {
      items.push(...(await attentionQueueItemsForRun(batchSource, run, codebases, isOwnerLost)));
    } catch (error) {
      if (error === reportedUnreadableRun) continue;
      if (error !== unreadableDescendant) throw error;
      items.push({ type: 'degraded', reason: 'run_unreadable', runId: run.id });
    }
  }
  return items;
}

/**
 * Every open item in the install: the one entry every surface lists through. The items
 * paused and stalled runs hold come first, in the store's order (most recently started run first),
 * then the other runs asked to stop (`stopping`), then the runs whose owner is gone (`owner_lost`), oldest first,
 * then the sub-runs whose process is on another host (`owner_elsewhere`), then the items no run holds.
 * A run that ended while the list was read is listed by what it left, not by what it held. A host that also needs the queue rows passes the ones it
 * read as `runs`, so both come from one read. With `item`, the same list read for one item
 * (`ItemAttentionScope`): every entry of the item is in it, by the same rules and in the same
 * order, and little of the rest of the install.
 */
export async function listAttentionQueue(
  source: AttentionQueueSource,
  { runs, item }: { runs?: readonly AttentionRead<WorkflowRun>[]; item?: ItemAttentionScope } = {}
): Promise<AttentionRead<AttentionQueueItem>[]> {
  const rows = runs ?? (await source.store.listAttentionQueueRows(item?.runs));
  const unfinished = splitAttentionRead((await source.ownerLost?.runs(item?.runs)) ?? []);
  const lost = await lostOwnersOf(source, unfinished.values);
  // The rows are the paused and stalled runs; a run asked to stop is often neither.
  const listed = new Set(splitAttentionRead(rows).values.map(run => run.id));
  const stopping = unfinished.values.filter(
    run => runStopRequest(run) !== undefined && !listed.has(run.id)
  );
  const held = await runAttentionQueueItems(source, [...rows, ...stopping], run =>
    lost.has(run.id)
  );
  // A run both reads could not read is reported once.
  const reported = new Set(splitAttentionRead(held).degraded.map(report => report.runId));
  const codebases: CodebaseCache = new Map();
  const ownerLost: RunAttentionQueueItem[] = [];
  for (const run of unfinished.values) {
    const owner = lost.get(run.id);
    if (owner !== undefined) ownerLost.push(await ownerLostItem(source, run, owner, codebases));
  }
  const elsewhere = await ownerElsewhereItems(source, source.ownerLost, unfinished.values);
  const heldByRuns = [
    ...stallsGiveWay(held, elsewhere),
    ...unfinished.degraded.filter(report => !reported.has(report.runId)),
    ...ownerLost,
    ...elsewhere,
  ];
  // Read last: what a run left is then newer than what it held above, so the held entry goes.
  const withoutRun = (await source.itemsWithoutRun?.(item)) ?? [];
  const ended = new Set(
    splitAttentionRead(withoutRun).values.flatMap(left => leftByRun(left)?.runId ?? [])
  );
  return withAttentionClaims(source, [
    ...heldByRuns.filter(entry => isAttentionDegraded(entry) || !ended.has(entry.run.id)),
    ...withoutRun,
  ]);
}

/**
 * The attention list in a query's scope: the items the query selects, in its order, and the
 * rows that did not read. In project scope `degraded` withholds each row's run id
 * (`scopeAttentionDegraded`), since an unreadable row's project is unknown.
 * `unreadableRunIds` names them all, for a reader that must not take an item of an
 * unreadable run as closed; it is never printed.
 */
export interface AttentionList {
  items: AttentionQueueItem[];
  degraded: AttentionDegraded[];
  unreadableRunIds: ReadonlySet<string>;
}

/**
 * The attention list as every operator surface lists it: the CLI list, the HTTP list, the
 * chat tool and the attention feed. `runs` is as for `listAttentionQueue`.
 */
export async function readAttentionList(
  source: AttentionQueueSource,
  query: AttentionQueueQuery & { order: AttentionQueueOrder },
  runs?: readonly AttentionRead<WorkflowRun>[]
): Promise<AttentionList> {
  const { values, degraded } = splitAttentionRead(await listAttentionQueue(source, { runs }));
  return {
    items: selectAttentionQueue(values, query),
    degraded: scopeAttentionDegraded(degraded, query.scope).degraded ?? [],
    unreadableRunIds: new Set(degraded.map(report => report.runId)),
  };
}

/** The sub-runs `run` is paused on; none for any other run. */
function blockingRunIds(run: WorkflowRun): readonly string[] {
  const attention = runAttention(run);
  return attention?.kind === 'blocked_on_children' ? attention.childRunIds : [];
}

/**
 * `source` with the owners a surface already observed: `owners` answers for each run it has, null
 * included, so no owner is probed twice and what the surface says of an owner agrees with the
 * items it reads. Any other run's owner is observed as `source` observes it.
 */
export function withObservedOwners<Source extends AttentionQueueSource>(
  source: Source,
  owners: ReadonlyMap<string, RunOwnerObservation | null>
): Source {
  const { ownerLost } = source;
  if (ownerLost === undefined) return source;
  return {
    ...source,
    ownerLost: {
      ...ownerLost,
      observe: async run => {
        const observed = owners.get(run.id);
        return observed === undefined ? ownerLost.observe(run) : observed;
      },
    },
  };
}

/**
 * What `run` itself needs, as the list judges it: that its owner is gone, or that its process on
 * another host went quiet, or else the items of its row (`attentionQueueItemsForRun`). It never
 * answers with a sub-run's item, so a surface that describes one run reads it here. Claims are
 * not attached. When nobody could read whether its process is elsewhere, a degraded entry comes
 * first.
 */
export async function readRunOwnItems(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  const lost = (await lostOwnersOf(source, [run])).get(run.id);
  if (lost !== undefined) return [await ownerLostItem(source, run, lost, new Map())];
  const elsewhere = await ownerElsewhereItems(source, source.ownerLost, [run]);
  if (splitAttentionRead(elsewhere).values.length > 0) return elsewhere;
  return [...elsewhere, ...(await attentionQueueItemsForRun(source, run))];
}

/**
 * The items a run stands for, none when it has no queue item. A parent blocked on sub-runs
 * stands for the first of them that is an item, by the walk `workflow wait` uses, or else for
 * the first whose owner is gone or, on another host, quiet. Each run is judged as the list
 * judges it.
 */
async function runQueueItems(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<RunAttentionQueueItem[]> {
  const own = splitAttentionRead(await readRunOwnItems(source, run)).values;
  if (own.length > 0) return own;
  const resolution = await resolveRunAttention(source.store, run);
  if (resolution.kind === 'attention' && resolution.attention.runId === run.id) return [];
  const standIns =
    resolution.kind === 'attention' ? [resolution.attention.runId] : blockingRunIds(run);
  for (const id of standIns) {
    const child = await source.store.getWorkflowRun(id);
    const items = child === null ? [] : await runQueueItems(source, child);
    if (items.length > 0) return items;
  }
  return [];
}

/** The items of the run `runId` names (`runQueueItems`); undefined when there is no such run. */
async function readRunQueueItems(
  source: AttentionQueueSource,
  runId: string
): Promise<RunAttentionQueueItem[] | undefined> {
  return (await readRunAndItems(source, runId))?.items;
}

/** The run `runId` names and its items; undefined when there is no such run. */
async function readRunAndItems(
  source: AttentionQueueSource,
  runId: string
): Promise<{ run: WorkflowRun; items: RunAttentionQueueItem[] } | undefined> {
  const run = await source.store.getWorkflowRun(runId);
  if (run === null) return undefined;
  return { run, items: await withAttentionClaims(source, await runQueueItems(source, run)) };
}

/**
 * The item a run stands for (`readRunQueueItems`), null when it has none. Of a run with
 * several stalled streams, the one whose stall was raised first.
 */
export async function readAttentionQueueItem(
  source: AttentionQueueSource,
  runId: string
): Promise<RunAttentionQueueItem | null | undefined> {
  const items = await readRunQueueItems(source, runId);
  return items === undefined ? undefined : (items[0] ?? null);
}

/**
 * What an item ref names now: the item it was handed out with (`found`), a different
 * item where that one was (`moved`: the pause it named is over and its run holds another),
 * no open item (`none`), or nothing this install knows (`unknown`).
 */
export type AttentionItemRefRead = (
  | { kind: 'found'; item: AttentionQueueItem }
  | { kind: 'moved'; item: AttentionQueueItem }
  | { kind: 'none' }
  | { kind: 'unknown' }
) & {
  /**
   * The run a run item's ref names, as read, when it exists. A pause the queue does not
   * list, such as a healthy event wait, is read from it.
   */
  run?: WorkflowRun;
};

/**
 * Read the item `ref` names: an item no run holds, or else the item of the run it names. A
 * run an older version paused at a removed pause shape (`isRemovedPauseReason`), or whose
 * workflow this version no longer loads, is one item
 * whatever pause its ref names: an old `legacy:` or gate ref reads that item, with its reason
 * and `abandon`, never as moved. So is a run asked to stop: its questions are withdrawn, so a
 * ref to one reads the stop. Every operation that takes a ref reads it here.
 */
export async function readAttentionQueueItemByRef(
  source: AttentionQueueSource,
  ref: string
): Promise<AttentionItemRefRead> {
  const withoutRun = (await source.itemsWithoutRun?.())?.find(
    (item): item is AttentionQueueItemWithoutRun => !isAttentionDegraded(item) && item.ref === ref
  );
  if (withoutRun !== undefined)
    return { kind: 'found', item: await withAttentionClaim(source, withoutRun) };
  // An ask, a set of waits or a stop that closed is no longer an item: its ref names nothing open.
  if (isItemWithoutRunRef(ref)) return { kind: 'none' };
  const runId = runIdOfRef(ref);
  if (runId === undefined) return { kind: 'unknown' };
  const read = await readRunAndItems(source, runId);
  if (read === undefined) return { kind: 'unknown' };
  const { run, items } = read;
  const named =
    items.find(item => item.ref === ref) ??
    (runStopRequest(run) === undefined
      ? items.find(item => item.kind === 'unreadable' && takesOnlyAbandon(item.reason))
      : items[0]);
  if (named !== undefined) return { kind: 'found', item: named, run };
  const [other] = items;
  return other === undefined ? { kind: 'none', run } : { kind: 'moved', item: other, run };
}
