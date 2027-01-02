/**
 * What a start that waits is kept by, read now (`readWaitingStart`), and the one JSON document of
 * such a start (`waitingStartDocument`), for `runGet` and `archon workflow wait --json`: it has the
 * id its run will have and no run yet.
 */
import { slotOf } from '@archon/workflows/capacity-wait';
import {
  itemsLimitOf,
  type HeldStart,
  type ResourceStartRequestInspection,
} from '@archon/workflows/resource-start-store';
import { listedProjectSchema, type ListedProject } from '@archon/workflows/run-fields';
import { holdSchema, type Hold } from '@archon/workflows/schemas/hold';
import { itemsLimitSchema, type ItemsLimit } from '@archon/workflows/schemas/items-limit';
import { preparationRetrySchema } from '@archon/workflows/schemas/preparation-retry';
import {
  resourceSlotInspectionSchema,
  type ResourceSlotInspection,
} from '@archon/workflows/schemas/resource-slot';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { StartInWait, UnpreparedStart } from './start-state';
import { waitLines } from './waiting-start-text';

/** The store reads that say what a start waits for. */
export type WaitingStartStoreRead =
  | 'listResourceSlots'
  | 'listHeldStarts'
  | 'listHolds'
  | 'listUsageLimitedStarts'
  | 'listItemsLimitedStarts';
type WaitingStartStore = Pick<IWorkflowStore, WaitingStartStoreRead>;

const startUsageLimitSchema = z.object({
  provider: z.string(),
  /** When the limit resets. The first drain after that decides the start again. */
  resetAt: z.string(),
  /** The paused run that waits for the same limit. */
  runId: z.string(),
});
export type StartUsageLimit = z.infer<typeof startUsageLimitSchema>;

/** The provider's usage limit that holds a queued start in its next drain, or null. */
export const readStartUsageLimit = async (
  store: Pick<IWorkflowStore, 'listUsageLimitedStarts'>,
  requestId: string
): Promise<StartUsageLimit | null> =>
  startUsageLimit(await store.listUsageLimitedStarts(), requestId);

function startUsageLimit(
  limited: Awaited<ReturnType<IWorkflowStore['listUsageLimitedStarts']>>,
  requestId: string
): StartUsageLimit | null {
  const held = limited.find(start => start.requestId === requestId);
  if (held === undefined) return null;
  const { provider, resumeAt, runId } = held.usageLimit;
  return { provider, resetAt: resumeAt, runId };
}

export interface QueuedStart {
  request: ResourceStartRequestInspection;
  /** Null when the store lists no such slot, as for the engine's own `start:` slots. */
  slot: ResourceSlotInspection | null;
  /** The holds that keep it out of every drain while they stand; empty when none does. */
  holds: readonly Hold[];
  /**
   * The run holds on a full slot's holders and on the run it queued behind: each keeps what
   * that run occupied, its slots and checkout, after the run ended.
   */
  runHolds: readonly Hold[];
  usageLimit: StartUsageLimit | null;
  /** The items limit of its resource, while that holds it in its next drain; else null. */
  itemsLimit: ItemsLimit | null;
}

const startFields = {
  kind: z.literal('start'),
  /** The id its run will have. */
  id: z.string(),
  /** Null when its record does not read. */
  workflow: z.string().nullable(),
  /** Its project; null for a start in no registered one. */
  project: listedProjectSchema.nullable(),
  /** The host whose drain starts it. */
  hostId: z.string().nullable(),
  /** What it waits for, in words, one sentence a line (`waitLines`). */
  waits: z.array(z.string()),
};

export const waitingStartSchema = z
  .discriminatedUnion('status', [
    z.object({
      ...startFields,
      status: z.literal('queued'),
      resource: z.string(),
      /** The resource as it stands now; null when it has no slot, as a start of its own has. */
      slot: resourceSlotInspectionSchema.nullable(),
      /** What it queued behind when it queued, with the status of that run now. */
      blocker: z
        .object({
          kind: z.enum(['run', 'request']),
          id: z.string(),
          runStatus: workflowRunStatusSchema.nullable(),
        })
        .nullable(),
      /** The holds that keep the start itself. */
      holds: z.array(holdSchema),
      /** The holds on the runs it waits for: each keeps what its run occupied. */
      runHolds: z.array(holdSchema),
      /** The provider's usage limit that holds it; null when none does. */
      usageLimit: startUsageLimitSchema.nullable(),
      /** The items limit of its resource, while that holds it; else null. */
      itemsLimit: itemsLimitSchema.nullable(),
    }),
    z.object({
      ...startFields,
      status: z.literal('pending'),
      receiptId: z.string(),
      bindingId: z.string(),
      /** Whether a process prepares it now. */
      preparing: z.boolean(),
      /** The fault that stopped its last preparation. */
      problem: z.string().nullable(),
      /** When it is prepared again after that fault; null when no time is set. */
      retry: preparationRetrySchema.nullable(),
      /** The holds that keep it from being prepared; empty once a process prepares it. */
      holds: z.array(holdSchema),
    }),
  ])
  .meta({ id: 'WaitingStart' });
export type WaitingStartDocument = z.infer<typeof waitingStartSchema>;

/** A start that waits to be prepared, with the holds that keep it out of every drain. */
export type HeldUnpreparedStart<Id extends string | null = string | null> = UnpreparedStart<Id> & {
  holds: readonly Hold[];
};

/** A start that waits, with what keeps it. */
export type WaitingStartRead<Id extends string | null = string | null> =
  ({ kind: 'queued' } & QueuedStart) | ({ kind: 'pending' } & HeldUnpreparedStart<Id>);

/**
 * Reads the holds, slots, usage limits and items limits that can keep `starts`, once for all of
 * them, as admission sees them now. The answer gives each of these starts with what keeps it.
 */
export async function readWaits(
  store: WaitingStartStore,
  starts: readonly StartInWait[]
): Promise<<Id extends string | null>(start: StartInWait<Id>) => WaitingStartRead<Id>> {
  const resources = new Set(
    starts.flatMap(start => (start.kind === 'queued' ? [start.request.resource] : []))
  );
  const held = starts.length === 0 ? [] : await store.listHeldStarts();
  const queue =
    resources.size === 0
      ? { slots: [], holds: [], limited: [], itemsLimited: [] }
      : {
          slots: await store.listResourceSlots({ resources: [...resources] }),
          holds: (await store.listHolds()).holds,
          limited: await store.listUsageLimitedStarts(),
          itemsLimited: await store.listItemsLimitedStarts(),
        };
  const holdsOn = (isIt: (start: HeldStart) => boolean): readonly Hold[] =>
    held.find(isIt)?.holds ?? [];
  return start => {
    if (start.kind === 'pending') {
      const { receiptId, bindingId } = start.start;
      const holds = holdsOn(
        candidate =>
          candidate.kind === 'trigger' &&
          candidate.receiptId === receiptId &&
          candidate.bindingId === bindingId
      );
      return { ...start, holds };
    }
    const { request } = start;
    return {
      kind: 'queued',
      request,
      ...slotOf(queue, request.resource, request.blocker?.id),
      holds: holdsOn(
        candidate => candidate.kind === 'queued' && candidate.requestId === request.id
      ),
      usageLimit: startUsageLimit(queue.limited, request.id),
      itemsLimit: itemsLimitOf(queue.itemsLimited, request.id),
    };
  };
}

/** The start `start` with what keeps it now. */
export async function readWaitingStart<Id extends string | null>(
  store: WaitingStartStore,
  start: StartInWait<Id>
): Promise<WaitingStartRead<Id>> {
  return (await readWaits(store, [start]))(start);
}

/** Request `id` with what keeps it now, or null when it is not queued. */
export async function readQueuedStart(
  store: WaitingStartStore & Pick<IWorkflowStore, 'getResourceStartRequest'>,
  id: string
): Promise<({ kind: 'queued' } & QueuedStart) | null> {
  const request = await store.getResourceStartRequest(id);
  if (request?.status !== 'queued') return null;
  const codebaseId = request.launch.run.codebase_id;
  const read = await readWaitingStart(store, { kind: 'queued', request, codebaseId });
  return read.kind === 'queued' ? read : null;
}

type DocumentOf<Status> = Extract<WaitingStartDocument, { status: Status }>;

/** `id` is null only for a start an older binary recorded without one, which no id reads. */
export function waitingStartDocument<Id extends string | null>(
  start: WaitingStartRead<Id>,
  project: ListedProject | null
): DocumentOf<'queued'> | (Omit<DocumentOf<'pending'>, 'id'> & { id: Id }) {
  if (start.kind === 'pending') {
    const { receiptId, bindingId, preparing, problem, retry } = start.start;
    return {
      kind: 'start',
      id: start.startId,
      status: 'pending',
      workflow: start.workflow,
      project,
      hostId: start.hostId,
      waits: waitLines(start),
      receiptId,
      bindingId,
      preparing,
      problem,
      retry,
      holds: [...start.holds],
    };
  }
  const { request, slot, holds, runHolds, usageLimit, itemsLimit } = start;
  const { blocker } = request;
  return {
    kind: 'start',
    id: request.id,
    status: 'queued',
    workflow: request.launch.run.workflow_name,
    project,
    hostId: request.hostId,
    waits: waitLines(start),
    resource: request.resource,
    slot,
    blocker: blocker && { ...blocker, runStatus: request.blockerRunStatus },
    holds: [...holds],
    runHolds: [...runHolds],
    usageLimit,
    itemsLimit,
  };
}
