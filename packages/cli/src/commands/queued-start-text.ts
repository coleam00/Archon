/**
 * How the CLI describes one start that waits: a run id whose run does not exist yet, queued, or
 * sent back from the queue to be prepared again (`pendingStartLines`), or a start that was never
 * queued and so has no run id (`describeUnqueuedStart`). `workflow restart`, `workflow run`, the
 * by-id reads (`run-target`) and `workflow wait --item` all read it here, so they say the same.
 * What holds the resource and which holds stand are read now; the blocker the request recorded
 * when it queued is never refreshed, so it is only what the start queued behind. The text names
 * what it finds and never concludes that nothing keeps the start: only admission decides that.
 *
 * How a full slot, its holders and their run holds are read, worded and printed as JSON is shared
 * with a paused run that waits for one (`capacity-wait-text`).
 */
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import { describeHold, withdrawHoldCommand, type Hold } from '@archon/workflows/schemas/hold';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import type { IWorkflowStore } from '@archon/workflows/store';
import { withdrawCommand } from '@archon/workflows/trigger-commands';
import type { ReturnedStart, WaitingTarget } from './run-target';

/** The store reads that find a queued start and what it waits for. */
export type QueuedStartRead =
  | 'getResourceStartRequest'
  | 'listResourceSlots'
  | 'listHeldStarts'
  | 'listHolds';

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

/**
 * A resource's slot as admission sees it now, with the run holds on the runs that fill it and on
 * `alsoRunId`.
 */
export async function readSlot(
  store: Pick<IWorkflowStore, 'listResourceSlots' | 'listHolds'>,
  resource: string,
  alsoRunId?: string
): Promise<Pick<QueuedStart, 'slot' | 'runHolds'>> {
  const [slot = null] = await store.listResourceSlots({ resources: [resource] });
  const runs = [...fullSlotRuns(slot), alsoRunId];
  const runHolds = (await store.listHolds()).holds.filter(
    ({ target }) => target.scope === 'run' && runs.includes(target.runId)
  );
  return { slot, runHolds };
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

/** A run or start id with its workflow, when that is known. */
export const namedId = (id: string, workflow: string | null): string =>
  workflow === null ? id : `${id} (${workflow})`;

/** The runs that fill a slot; none while the resource has room, when no holder is in the way. */
const fullSlotRuns = (slot: ResourceSlotInspection | null): string[] =>
  slot === null || slot.holders.length < slot.limit ? [] : slot.holders.map(({ runId }) => runId);

export function fullSlotLines(slot: ResourceSlotInspection | null): string[] {
  if (slot === null || fullSlotRuns(slot).length === 0) return [];
  return [
    `Waiting for resource '${slot.resource}': ${String(slot.holders.length)} of ${String(slot.limit)} held by`,
    ...slot.holders.map(holder => `  run ${namedId(holder.runId, holder.workflowName)}`),
  ];
}

/**
 * What it queued behind, unless the full slot's holders already name it: a run that holds its
 * checkout or item or fills the run limit, or a start ahead. An ended run is named too: whether
 * it still keeps anything is admission's to decide (`holdsCheckout`), not this text's.
 */
function queuedBehindLines({ request, slot }: QueuedStart): string[] {
  const { blocker, blockerRunStatus } = request;
  if (blocker === null || fullSlotRuns(slot).includes(blocker.id)) return [];
  if (blocker.kind === 'request') return [`It queued behind queued start ${blocker.id}.`];
  const status = blockerRunStatus === null ? '' : `, which is ${blockerRunStatus}`;
  return [`It queued behind run ${blocker.id}${status}.`];
}

const holdLine = (held: string, hold: Hold): string =>
  `${held} ${describeHold(hold)}. Withdraw only this hold with: ${withdrawHoldCommand(hold)}`;

/** The run holds `readSlot` found, on runs the lines before these name. */
export const runHoldLines = (runHolds: readonly Hold[]): string[] =>
  runHolds.map(hold => holdLine('A run named above still occupies what it held, under', hold));

export function queuedStartLines(queued: QueuedStart): string[] {
  const { request, holds, runHolds } = queued;
  return [
    `Workflow run ${namedId(request.id, request.launch.run.workflow_name)} is queued and has not started.`,
    ...fullSlotLines(queued.slot),
    ...queuedBehindLines(queued),
    ...runHoldLines(runHolds),
    ...holds.map(hold => holdLine('Held by', hold)),
    `A drain of host ${request.hostId} starts it once nothing keeps it. Something not named here, such as a provider's usage limit, can keep it too.`,
    `Withdraw this start: ${withdrawCommand(request.id)}`,
  ];
}

/** A paused run waiting for a slot as `workflow get --json` prints it. */
export const waiterJson = ({
  runId,
  workflowName,
  since,
}: ResourceSlotInspection['waiters'][number]) => ({
  run_id: runId,
  workflow_name: workflowName,
  since,
});

/** A resource's slot as `workflow get --json` prints it. */
export function slotJson(slot: ResourceSlotInspection) {
  return {
    limit: slot.limit,
    source: slot.source,
    holders: slot.holders.map(holder => ({
      run_id: holder.runId,
      workflow_name: holder.workflowName,
    })),
    waiters: slot.waiters.map(waiterJson),
  };
}

/** The queued start as `workflow get --json` prints it. */
export function queuedStartJson({ request, slot, holds, runHolds }: QueuedStart) {
  return {
    id: request.id,
    status: 'queued' as const,
    workflow_name: request.launch.run.workflow_name,
    codebase_id: request.launch.run.codebase_id,
    host_id: request.hostId,
    resource: request.resource,
    slot: slot === null ? null : slotJson(slot),
    blocker:
      request.blocker === null
        ? null
        : { ...request.blocker, run_status: request.blockerRunStatus },
    holds,
    run_holds: runHolds,
  };
}

/** What a start waiting for preparation waits for, and the commands that read and withdraw it. */
function preparationLines(start: ReturnedStart['start'], host: string): string[] {
  const { receiptId, bindingId, preparing, problem } = start;
  return [
    ...(problem === null ? [] : [`Its last preparation failed: ${problem}`]),
    preparing
      ? 'A process is preparing it now.'
      : `A drain of ${host} prepares it once no hold keeps it.`,
    `Read where it stands: archon trigger inspect ${receiptId}`,
    `Withdraw this start: ${withdrawCommand(receiptId, bindingId)}`,
  ];
}

/** A start a drain sent back from the queue, which waits to be prepared again. */
function pendingStartLines({ request, start }: ReturnedStart): string[] {
  return [
    `Workflow run ${namedId(request.id, request.launch.run.workflow_name)} was sent back from the queue to be prepared again and has not started.`,
    ...preparationLines(start, `host ${request.hostId}`),
  ];
}

/** The start waiting to be prepared again as `workflow get --json` prints it. */
function pendingStartJson({ request, start }: ReturnedStart) {
  return {
    id: request.id,
    status: 'pending' as const,
    workflow_name: request.launch.run.workflow_name,
    codebase_id: request.launch.run.codebase_id,
    host_id: request.hostId,
    receipt_id: start.receiptId,
    binding_id: start.bindingId,
    problem: start.problem,
  };
}

/** A start that waits, in words and as `workflow get --json` prints it. */
export async function describeWaitingStart(
  store: Parameters<typeof readQueuedStart>[0],
  target: WaitingTarget
) {
  if (target.kind === 'pending')
    return { lines: pendingStartLines(target), json: pendingStartJson(target) };
  const queued = await readQueuedStart(store, target.request);
  return { lines: queuedStartLines(queued), json: queuedStartJson(queued) };
}

/** A start with no run id, as text names it. */
export const unqueuedStartName = (workflow: string | null, receiptId: string | null): string =>
  `the start of ${workflow ?? 'an unreadable workflow'} (receipt ${receiptId ?? 'unknown'})`;

/** A start that waits to be prepared and was never queued, in words and as `--json` prints it. */
export function describeUnqueuedStart(workflow: string | null, start: ReturnedStart['start']) {
  return {
    lines: preparationLines(start, 'its host'),
    json: {
      id: null,
      status: 'pending' as const,
      workflow_name: workflow,
      receipt_id: start.receiptId,
      binding_id: start.bindingId,
      problem: start.problem,
    },
  };
}
