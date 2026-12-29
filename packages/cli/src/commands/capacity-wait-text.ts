/**
 * How the CLI describes a paused run that is ready to continue while other runs keep it out of its
 * resource: the holders that fill it, or a paused run refused before it (`resumeRunHolder`).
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
import { resumeRunHolder } from '@archon/workflows/start-admission';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  fullSlotLines,
  namedId,
  readSlot,
  runHoldLines,
  slotJson,
  waiterJson,
} from './queued-start-text';
import { getLog } from './workflow-shared';

export interface CapacityWait {
  /** When its continuation was first refused. */
  since: string;
  /** The time before which no wake pass tries it again; undefined until the engine records it. */
  retryAt: string | undefined;
  /** The slot it waits for. */
  slot: ResourceSlotInspection;
  /**
   * The first of the paused runs that go before it, when the slot's holders do not fill it; null
   * when they do.
   */
  ahead: ResourceSlotInspection['waiters'][number] | null;
  /** The run holds on its holders: such a run ended and still keeps its slot. */
  runHolds: readonly Hold[];
}

/**
 * The resource `run` waits for and what keeps it out, as admission sees it now. Null for a run no
 * other run keeps out: it is not marked, nothing continues it by itself, or its resource has room
 * for it. Undefined when that could not be read.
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
    const retryAt = readContinuationRetryAt(run.metadata);
    return { since: mark.since, retryAt, slot, ahead, runHolds };
  } catch (error) {
    // This only adds to what the caller shows. A record that does not read must not fail
    // `workflow get`, nor end a follow, which may be the run's only waker.
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.capacity_wait_read_failed');
    return undefined;
  }
}

/** The earlier waiting run that keeps a run out of a slot its holders do not fill. */
const aheadLines = (
  slot: ResourceSlotInspection,
  { runId, workflowName }: NonNullable<CapacityWait['ahead']>
): string[] => [
  `Waiting for resource '${slot.resource}': ${String(slot.holders.length)} of ${String(slot.limit)} held, but an earlier paused run goes first:`,
  `  run ${namedId(runId, workflowName)}`,
];

export function capacityWaitLines({ retryAt, slot, ahead, runHolds }: CapacityWait): string[] {
  const next =
    retryAt === undefined ? 'The next wake pass' : `The first wake pass after ${retryAt}`;
  return [
    ...(ahead === null ? fullSlotLines(slot) : aheadLines(slot, ahead)),
    ...runHoldLines(runHolds),
    `The run is ready to continue and needs no answer. ${next} tries it again.`,
  ];
}

/** The capacity wait as `workflow get --json` prints it. */
export function capacityWaitJson({ since, retryAt, slot, ahead, runHolds }: CapacityWait) {
  return {
    resource: slot.resource,
    since,
    retry_at: retryAt ?? null,
    slot: slotJson(slot),
    ahead: ahead && waiterJson(ahead),
    run_holds: runHolds,
  };
}
