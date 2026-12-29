/**
 * How the CLI describes a paused run that is ready to continue while its resource is full.
 * `workflow get` and the follow of `workflow run` both read it here, so they say the same. The
 * engine marks such a run when it refuses its continuation (`readCapacityWait`), whatever kind of
 * wait it was on. The mark names no resource or holder, and stays when the resource frees, so
 * both are read now.
 */
import { answeredPauseContinuation } from '@archon/workflows/schemas/run-attention';
import { readContinuationGiveUp } from '@archon/workflows/schemas/continuation-give-up';
import { readContinuationRetryAt } from '@archon/workflows/schemas/continuation-retry';
import type { Hold } from '@archon/workflows/schemas/hold';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { readCapacityWait } from '@archon/workflows/schemas/run-metadata';
import { pendingWorkflowWaitDeadline } from '@archon/workflows/schemas/run-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { fullSlotLines, fullSlotRuns, readSlot, runHoldLines, slotJson } from './queued-start-text';
import { getLog } from './workflow-shared';

export interface CapacityWait {
  /** When its continuation was first refused. */
  since: string;
  /** The time before which no wake pass tries it again; undefined until the engine records it. */
  retryAt: string | undefined;
  /** The full slot. */
  slot: ResourceSlotInspection;
  /** The run holds on its holders: such a run ended and still keeps its slot. */
  runHolds: readonly Hold[];
}

/**
 * The full resource `run` waits for, as admission sees it now. Null for a run that waits for none:
 * it is not marked, nothing continues it by itself, or its resource has room. Undefined when that
 * could not be read.
 */
export async function readCapacityWaitNow(
  store: Pick<IWorkflowStore, 'getResourceStartRequest' | 'listResourceSlots' | 'listHolds'>,
  run: WorkflowRun
): Promise<CapacityWait | null | undefined> {
  const mark = readCapacityWait(run.metadata);
  const continues =
    pendingWorkflowWaitDeadline(run) !== undefined || answeredPauseContinuation(run) !== undefined;
  if (mark === undefined || !continues || readContinuationGiveUp(run.metadata) !== undefined)
    return null;
  try {
    const request = await store.getResourceStartRequest(run.id);
    if (request?.status !== 'admitted') return null;
    const { slot, runHolds } = await readSlot(store, request.resource);
    if (slot === null || fullSlotRuns(slot).length === 0) return null;
    return { since: mark.since, retryAt: readContinuationRetryAt(run.metadata), slot, runHolds };
  } catch (error) {
    // This only adds to what the caller shows. A record that does not read must not fail
    // `workflow get`, nor end a follow, which may be the run's only waker.
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.capacity_wait_read_failed');
    return undefined;
  }
}

export function capacityWaitLines({ retryAt, slot, runHolds }: CapacityWait): string[] {
  const next =
    retryAt === undefined ? 'The next wake pass' : `The first wake pass after ${retryAt}`;
  return [
    ...fullSlotLines(slot),
    ...runHoldLines(runHolds),
    `The run is ready to continue and needs no answer. ${next} tries it again.`,
  ];
}

/** The capacity wait as `workflow get --json` prints it. */
export function capacityWaitJson({ since, retryAt, slot, runHolds }: CapacityWait) {
  return {
    resource: slot.resource,
    since,
    retry_at: retryAt ?? null,
    slot: slotJson(slot),
    run_holds: runHolds,
  };
}
