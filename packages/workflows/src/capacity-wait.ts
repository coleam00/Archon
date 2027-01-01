/**
 * What a paused run that is ready to continue waits for while other runs keep it out of its
 * resource: the holders that fill it, or a paused run refused before it (`resumeRunHolder`). The
 * item read, `workflow get` and the follow of `workflow run` all read it here, so they say the
 * same. The engine marks such a run when it refuses its continuation (`readCapacityWait`),
 * whatever kind of wait it was on. The mark names no resource or holder, and stays when the
 * resource frees, so both are read now.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { readContinuationGiveUp } from './schemas/continuation-give-up';
import { holdSchema, type Hold } from './schemas/hold';
import { resourceSlotInspectionSchema, type ResourceSlotInspection } from './schemas/resource-slot';
import { answeredPauseContinuation } from './schemas/run-attention';
import { readCapacityWait } from './schemas/run-metadata';
import { pendingWorkflowWaitDeadline } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';
import { resumeRunHolder } from './start-admission';
import type { IWorkflowStore } from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.capacity-wait');
  return cachedLog;
}

export const capacityWaitSchema = z.object({
  /** When its continuation was first refused. */
  since: z.string(),
  /** The slot it waits for. */
  slot: resourceSlotInspectionSchema,
  /**
   * The first of the paused runs that go before it, when the slot's holders do not fill it; null
   * when they do.
   */
  ahead: resourceSlotInspectionSchema.shape.waiters.element.nullable(),
  /** The run holds on its holders: such a run ended and still keeps its slot. */
  runHolds: z.array(holdSchema),
});
export type CapacityWait = z.infer<typeof capacityWaitSchema>;

/** The runs that fill a slot; none while the resource has room, when no holder is in the way. */
export const fullSlotRuns = (slot: ResourceSlotInspection | null): string[] =>
  slot === null || slot.holders.length < slot.limit ? [] : slot.holders.map(({ runId }) => runId);

/**
 * A resource's slot as admission sees it now, with the run holds on the runs that fill it and on
 * `alsoRunId`. `slot` is null when the store lists no such slot, as for the engine's own `start:`
 * slots.
 */
export async function readSlot(
  store: Pick<IWorkflowStore, 'listResourceSlots' | 'listHolds'>,
  resource: string,
  alsoRunId?: string
): Promise<{ slot: ResourceSlotInspection | null; runHolds: Hold[] }> {
  const slots = await store.listResourceSlots({ resources: [resource] });
  return slotOf({ slots, holds: (await store.listHolds()).holds }, resource, alsoRunId);
}

/** `readSlot` from the slots and holds already read, for a read that asks for many starts. */
export function slotOf(
  read: { slots: readonly ResourceSlotInspection[]; holds: readonly Hold[] },
  resource: string,
  alsoRunId?: string
): { slot: ResourceSlotInspection | null; runHolds: Hold[] } {
  const slot = read.slots.find(candidate => candidate.resource === resource) ?? null;
  const runs = [...fullSlotRuns(slot), alsoRunId];
  const runHolds = read.holds.filter(
    ({ target }) => target.scope === 'run' && runs.includes(target.runId)
  );
  return { slot, runHolds };
}

/**
 * The resource `run` waits for and what keeps it out, as admission sees it now. Null for a run no
 * other run keeps out: it is not marked, nothing continues it by itself, or its resource has room
 * for it. Undefined when that could not be read. An unmarked run costs no store read.
 */
export async function readCapacityWaitNow(
  store: Pick<IWorkflowStore, 'getResourceStartRequest' | 'listResourceSlots' | 'listHolds'>,
  run: WorkflowRun
): Promise<CapacityWait | null | undefined> {
  const mark = readCapacityWait(run.metadata);
  const continues =
    pendingWorkflowWaitDeadline(run) !== undefined || answeredPauseContinuation(run) !== undefined;
  if (
    run.status !== 'paused' ||
    mark === undefined ||
    !continues ||
    readContinuationGiveUp(run.metadata) !== undefined
  )
    return null;
  try {
    const request = await store.getResourceStartRequest(run.id);
    if (request?.status !== 'admitted') return null;
    const { slot, runHolds } = await readSlot(store, request.resource);
    if (slot === null) return null;
    const blocker = resumeRunHolder(
      {
        capacity: slot.limit,
        holders: slot.holders.map(({ runId }) => ({ id: runId })),
        waiters: slot.waiters.map(({ runId, since }) => ({ id: runId, since })),
      },
      { ...run, status: run.status }
    );
    if (blocker === null) return null;
    const ahead = slot.waiters.find(({ runId }) => runId === blocker.id) ?? null;
    return { since: mark.since, slot, ahead, runHolds };
  } catch (error) {
    // This only adds to what the caller shows. A record that does not read must not fail the
    // read it is part of, nor end a follow, which may be the run's only waker.
    getLog().warn({ err: error as Error, runId: run.id }, 'workflow.capacity_wait_read_failed');
    tellOperator(`What run ${run.id} waits for could not be read: ${(error as Error).message}`);
    return undefined;
  }
}
