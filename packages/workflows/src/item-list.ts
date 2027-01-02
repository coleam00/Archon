/**
 * The list of a project's items by where they stand now (the `itemList` operation, `archon
 * item list`): every item of the project, run or not, placed by `placeItem` (so by
 * `itemStanding`) and kept by its state. Each entry is short: the item, its priority, its
 * standing, the run it stands at and what it waits on. One item's whole history is the item read's
 * (`item-read.ts`), and the items with a run in a window are the window read's
 * (`item-window.ts`).
 *
 * Beside it, the priority list (the `itemPriorityList` operation, `archon item priority-list`):
 * the items of every project that have their own priority, in the order of the list.
 */
import { z } from 'zod';
import { attentionQueueItemVariants, type AttentionQueueItem } from './attention-queue-item';
import { attentionItemBrief } from './attention-brief';
import { waitsOn } from './item-depends-on';
import { itemOpenWaitSchema, readInstallFacts, type ItemReadSource } from './item-read';
import { itemFinished, itemStandingSchema, type ItemStanding } from './item-standing';
import { everyItem, itemStateTotalsSchema, placed, placeItems } from './item-window';
import { runFields, runFieldsSchema } from './run-fields';
import { eventWaitRef } from './run-queue-items';
import { attentionDegradedSchema } from './schemas/attention-degraded';
import { holdSchema } from './schemas/hold';
import { itemPrioritySchema } from './schemas/item-priority';
import { itemPullRequestSchema } from './schemas/item-pull-request';
import { observesItemRecorded, startMovesItem } from './schemas/item-role';
import { operatorPause } from './schemas/operator-pause';
import { runStopRequest } from './schemas/run-stop-request';
import { runAttention } from './schemas/run-attention';
import { pendingScheduledResume, pendingWorkflowWaitDeadline } from './schemas/run-wait';
import { registeredProjectSchema } from './schemas/registered-project';
import { readStartWait, startWaitSchema } from './schemas/start-wait';
import { workflowItemSchema, type WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { itemsLimitOf } from './store/drain-reports';
import { readWorkOrder } from './work-order';

const attentionKinds = Object.keys(attentionQueueItemVariants) as AttentionQueueItem['kind'][];

/** One thing an item waits on, by `on`; ids here are what the other operations take. */
export const itemWaitsOnSchema = z.discriminatedUnion('on', [
  /** A question, stop or other entry of the attention queue: its ref, and what it says first. */
  z.object({
    on: z.literal('attention'),
    kind: z.enum(attentionKinds),
    ref: z.string(),
    text: z.string(),
  }),
  /** An event outside Archon, such as checks finishing, that a completed run left a wait for. */
  itemOpenWaitSchema
    .pick({ event: true, about: true, subject: true, deadline: true, overdue: true })
    .extend({ on: z.literal('event') }),
  /** An item it depends on that is still open. */
  z.object({ on: z.literal('item'), item: workflowItemSchema }),
  /**
   * A start on it that has not begun: `held` until its host prepares it, `preparing`, `queued`
   * for a slot with `ahead` starts before it, or `admitted` as a run that waits to begin. `id`
   * is the start's, which its run has too, or its receipt's when an older version recorded none.
   * `waitsFor` is what it is known to wait for, with the number when that is an items limit.
   */
  z.object({
    on: z.literal('start'),
    state: z.enum(['held', 'preparing', 'queued', 'admitted']),
    id: z.string(),
    workflow: z.string().nullable(),
    ahead: z.number().int().optional(),
    waitsFor: startWaitSchema.shape.kind.optional(),
    itemsLimit: startWaitSchema.shape.itemsLimit,
  }),
  /** A hold that keeps its waiting start; `until` says what a condition waits for. */
  holdSchema.pick({ id: true, target: true, until: true }).extend({ on: z.literal('hold') }),
  /** A run of it continues by itself at `until`. */
  z.object({ on: z.literal('time'), runId: z.string(), until: z.string().datetime() }),
  /** A paused run of it waits for `event` to be signaled by `ref`, at the latest until `until`. */
  z.object({
    on: z.literal('signal'),
    runId: z.string(),
    event: z.string(),
    ref: z.string(),
    until: z.string().datetime(),
  }),
  /** A paused run of it waits for its `count` sub-runs. */
  z.object({ on: z.literal('sub_runs'), runId: z.string(), count: z.number().int() }),
  /** An operator paused a run of it; it continues when resumed. */
  z.object({ on: z.literal('resume'), runId: z.string() }),
]);
export type ItemWaitsOn = z.infer<typeof itemWaitsOnSchema>;

export const itemListEntrySchema = z
  .object({
    item: workflowItemSchema,
    /** Its own or through the items it is `part_of`; null when it has none. */
    priority: itemPrioritySchema.nullable(),
    standing: itemStandingSchema,
    /**
     * The run `standing.runId` names: its live step, else its last. The stage it is at is
     * `pack.workflow`, or `workflow` for a run of no pack. Null when no step has a run.
     */
    run: runFieldsSchema.nullable(),
    pullRequest: itemPullRequestSchema,
    waitsOn: z.array(itemWaitsOnSchema),
    /** Its runs that could not be read, so its standing is without them. */
    degraded: z.array(attentionDegradedSchema),
  })
  .meta({ id: 'ItemListEntry' });
export type ItemListEntry = z.infer<typeof itemListEntrySchema>;

/**
 * `states` names the states read, `totals` counts every item of the project in each state, and
 * `items` holds those standing in one of `states`, most recently active first.
 */
export const itemListSchema = z.object({
  states: z.array(itemStandingSchema.shape.state),
  items: z.array(itemListEntrySchema),
  totals: itemStateTotalsSchema,
});
export type ItemList = z.infer<typeof itemListSchema>;

type Place = Awaited<ReturnType<typeof placeItems>>['kept'][number];

/**
 * What a run of the item waits on that the attention queue does not list: a run an operator
 * paused, one blocked on sub-runs, one waiting for a time or a signal, a failed one with a
 * resume scheduled, or an admitted one that has not begun.
 */
function runWaitsOn(run: WorkflowRun): ItemWaitsOn[] {
  const runId = run.id;
  if (run.status === 'pending') {
    const { kind: waitsFor, itemsLimit } = readStartWait(run) ?? {};
    const workflow = run.workflow_name;
    return [
      {
        on: 'start',
        state: 'admitted',
        id: runId,
        workflow,
        ...(waitsFor && { waitsFor }),
        ...(itemsLimit && { itemsLimit }),
      },
    ];
  }
  // Asked to stop: its executor ends it, whatever it was paused on.
  if (runStopRequest(run) !== undefined) return [];
  if (operatorPause(run)?.state === 'paused') return [{ on: 'resume', runId }];
  const attention = runAttention(run);
  if (attention?.kind === 'blocked_on_children')
    return [{ on: 'sub_runs', runId, count: attention.childRunIds.length }];
  const scheduled = pendingScheduledResume(run);
  if (scheduled !== undefined) return [{ on: 'time', runId, until: scheduled.resumeAt }];
  const wait = pendingWorkflowWaitDeadline(run);
  if (wait?.kind === 'time') return [{ on: 'time', runId, until: wait.resumeAt }];
  const ref = eventWaitRef(run);
  return wait?.kind === 'event' && wait.signaledAt === undefined && ref !== undefined
    ? [{ on: 'signal', runId, event: wait.event, ref, until: wait.resumeAt }]
    : [];
}

type WaitLimits = Pick<Awaited<ReturnType<typeof readInstallFacts>>, 'runLimit' | 'itemsLimited'>;

/** The limit that holds queued start `requestId`, when one does. */
function queuedFor(
  requestId: string,
  { runLimit, itemsLimited }: WaitLimits
): Pick<Extract<ItemWaitsOn, { on: 'start' }>, 'waitsFor' | 'itemsLimit'> {
  if (runLimit?.waiting.includes(requestId)) return { waitsFor: 'run_limit' };
  const itemsLimit = itemsLimitOf(itemsLimited, requestId);
  return itemsLimit === null ? {} : { waitsFor: 'items_limit', itemsLimit };
}

/** What is open on the item, from what placed it: no rule of its own about where it stands. */
export function itemWaitsOn(
  place: Pick<Place, 'own' | 'run' | 'standing'> & { facts: Omit<Place['facts'], 'item'> },
  limits: WaitLimits
): ItemWaitsOn[] {
  const { facts, own, run: at, standing } = place;
  // An ended run waits on nothing unless it is the one the item stands at (a scheduled resume).
  const steps = own.values.filter(
    run =>
      !observesItemRecorded(run.metadata) &&
      (run === at || run.status === 'pending' || run.status === 'paused')
  );
  const starts: ItemWaitsOn[] = [
    ...facts.held.map(
      ({ startId, receiptId, workflow }) =>
        ({ on: 'start', state: 'held', id: startId ?? receiptId, workflow }) as const
    ),
    ...facts.preparing.map(
      ({ startId, receiptId, workflow }) =>
        ({ on: 'start', state: 'preparing', id: startId ?? receiptId, workflow }) as const
    ),
    ...facts.queued.filter(startMovesItem).map(({ requestId, workflow, ahead }) => ({
      on: 'start' as const,
      state: 'queued' as const,
      id: requestId,
      workflow,
      ahead,
      ...queuedFor(requestId, limits),
    })),
  ];
  return [
    ...facts.questions.map(question => ({
      on: 'attention' as const,
      kind: question.kind,
      ref: question.ref,
      text: attentionItemBrief(question),
    })),
    ...facts.waits.map(({ event, about, subject, deadline, overdue }) => ({
      on: 'event' as const,
      event,
      about,
      subject,
      deadline,
      overdue,
    })),
    // An open dependency holds the item back only where the standing rule says it waits.
    ...(standing.state === 'waiting' ? waitsOn(facts.dependsOn) : []).map(item => ({
      on: 'item' as const,
      item,
    })),
    ...steps.flatMap(runWaitsOn),
    ...starts,
    ...(starts.length === 0 ? [] : facts.holds).map(({ id, target, until }) => ({
      on: 'hold' as const,
      id,
      target,
      until,
    })),
  ];
}

export interface ItemListSource extends ItemReadSource {
  store: ItemReadSource['store'] & Pick<IWorkflowStore, 'listProjectItems' | 'listItemPriorities'>;
}

/** Every item of the project, run or not, standing in one of `states`, unpaged. */
export async function readItemList(
  source: ItemListSource,
  projectKey: string,
  states: readonly ItemStanding['state'][]
): Promise<ItemList> {
  const install = await readInstallFacts(source);
  const candidates = await everyItem(page =>
    source.store.listProjectItems({ projectKey, ...page })
  );
  const { kept, totals } = await placeItems(source, candidates, { states }, install);
  const itemIds = kept.map(place => place.facts.item.id);
  const [pullRequests, priorities] = await Promise.all([
    source.store.listItemPullRequests(itemIds),
    source.store.listItemPriorities(itemIds),
  ]);
  return {
    states: [...states],
    items: kept.map(place => ({
      item: place.facts.item,
      priority: priorities.get(place.facts.item.id) ?? null,
      standing: place.standing,
      run: place.run === undefined ? null : runFields(place.run),
      pullRequest: pullRequests.get(place.facts.item.id) ?? null,
      waitsOn: itemWaitsOn(place, install),
      degraded: place.facts.degraded,
    })),
    totals,
  };
}

/**
 * The items with their own priority, the first to go first. `project` is the registered project
 * that has the item's key now; null when none has.
 */
export const priorityListSchema = z.object({
  items: z.array(
    z.object({
      item: workflowItemSchema,
      project: registeredProjectSchema.nullable(),
      standing: itemStandingSchema,
    })
  ),
});
export type PriorityList = z.infer<typeof priorityListSchema>;

export interface PriorityListSource extends ItemReadSource {
  store: ItemReadSource['store'] & Pick<IWorkflowStore, 'listPriorityItems'>;
}

/**
 * The priority list without its finished items (`itemFinished`). Each keeps its place, so one that
 * is opened again is back where it stood.
 */
export async function readPriorityList(source: PriorityListSource): Promise<PriorityList> {
  const install = await readInstallFacts(source);
  const items: PriorityList['items'] = [];
  for (const listed of await source.store.listPriorityItems()) {
    const { standing, facts } = await placed(source, listed, install);
    const { item, ended } = facts;
    const links = await source.store.listItemLinks(item.id);
    const { workOrder } = await readWorkOrder(source.store, item, links);
    if (itemFinished({ standing, ended, workOrder })) continue;
    items.push({ item, project: await source.store.getProjectByKey(item.projectKey), standing });
  }
  return { items };
}
