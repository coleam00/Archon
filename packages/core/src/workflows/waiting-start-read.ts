/**
 * What a start that waits is kept by, read now, and the start as a read by its id answers
 * (`runGet`): it has the id its run will have and no run yet.
 */
import { readSlot } from '@archon/workflows/capacity-wait';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import { listedProjectSchema, type ListedProject } from '@archon/workflows/run-fields';
import { holdSchema, type Hold } from '@archon/workflows/schemas/hold';
import {
  resourceSlotInspectionSchema,
  type ResourceSlotInspection,
} from '@archon/workflows/schemas/resource-slot';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { UnpreparedStart } from './start-state';

/** The store reads that find a queued start and what it waits for. */
export type QueuedStartRead =
  'getResourceStartRequest' | 'listResourceSlots' | 'listHeldStarts' | 'listHolds';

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
}

/** The queued start `request` with its resource's slot and its holds, as admission sees them now. */
export async function readQueuedStart(
  store: Pick<IWorkflowStore, Exclude<QueuedStartRead, 'getResourceStartRequest'>>,
  request: ResourceStartRequestInspection
): Promise<QueuedStart> {
  const { slot, runHolds } = await readSlot(store, request.resource, request.blocker?.id);
  const held = (await store.listHeldStarts()).find(
    start => start.kind === 'queued' && start.requestId === request.id
  );
  return { request, slot, holds: held?.holds ?? [], runHolds };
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
    }),
  ])
  .meta({ id: 'WaitingStart' });
export type WaitingStartDocument = z.infer<typeof waitingStartSchema>;

/** A start that waits, with what was read of a queued one. */
export type WaitingStartRead =
  ({ kind: 'queued' } & QueuedStart) | ({ kind: 'pending'; startId: string } & UnpreparedStart);

export function waitingStartDocument(
  start: WaitingStartRead,
  project: ListedProject | null
): WaitingStartDocument {
  if (start.kind === 'pending') {
    const { receiptId, bindingId, preparing, problem } = start.start;
    return {
      kind: 'start',
      id: start.startId,
      status: 'pending',
      workflow: start.workflow,
      project,
      hostId: start.hostId,
      receiptId,
      bindingId,
      preparing,
      problem,
    };
  }
  const { request, slot, holds, runHolds } = start;
  const { blocker } = request;
  return {
    kind: 'start',
    id: request.id,
    status: 'queued',
    workflow: request.launch.run.workflow_name,
    project,
    hostId: request.hostId,
    resource: request.resource,
    slot,
    blocker: blocker && { ...blocker, runStatus: request.blockerRunStatus },
    holds: [...holds],
    runHolds: [...runHolds],
  };
}
