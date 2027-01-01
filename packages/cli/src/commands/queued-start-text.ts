/**
 * How the CLI describes one start that waits, its id the one its run will have: queued
 * (`queuedStartLines`) or to be prepared (`describeUnpreparedStart`). `workflow restart`,
 * `workflow run`, the by-id reads (`run-target`) and `workflow wait --item` all read it here, so
 * they say the same.
 * What holds the resource and which holds stand are read now; the blocker the request recorded
 * when it queued is never refreshed, so it is only what the start queued behind. The text names
 * what it finds and never concludes that nothing keeps the start: only admission decides that.
 *
 * How a full slot, its holders and their run holds are worded and printed as JSON is shared
 * with a paused run that waits for one (`capacity-wait-text`).
 */
import type { StartInWait, UnpreparedStart } from '@archon/core/workflows/start-state';
import {
  type QueuedStart,
  readQueuedStart,
  type WaitingStartRead,
} from '@archon/core/workflows/waiting-start-read';
import { fullSlotRuns } from '@archon/workflows/capacity-wait';
import { describeHold, withdrawHoldCommand, type Hold } from '@archon/workflows/schemas/hold';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import {
  inspectStartCommand,
  type StartName,
  startSubject,
  startText,
  withdrawCommand,
} from '@archon/workflows/start-commands';

/** A run or start id with its workflow, when that is known. */
export const namedId = (id: string, workflow: string | null): string =>
  workflow === null ? id : `${id} (${workflow})`;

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
  const { request, holds, runHolds, usageLimit } = queued;
  return [
    `Workflow run ${namedId(request.id, request.launch.run.workflow_name)} is queued and has not started.`,
    ...fullSlotLines(queued.slot),
    ...queuedBehindLines(queued),
    ...runHoldLines(runHolds),
    ...holds.map(hold => holdLine('Held by', hold)),
    ...(usageLimit === null
      ? []
      : [
          `Held by the usage limit of ${usageLimit.provider}, which resets ${usageLimit.resetAt}. Run ${usageLimit.runId} waits for it too.`,
        ]),
    `A drain of host ${request.hostId} starts it once nothing keeps it. Something not named here, such as the run limit, can keep it too.`,
    `Withdraw this start: ${withdrawCommand({ startId: request.id })}`,
  ];
}

/** A paused run waiting for a slot as `workflow wait --json` prints it. */
export const waiterJson = ({
  runId,
  workflowName,
  since,
}: ResourceSlotInspection['waiters'][number]) => ({
  run_id: runId,
  workflow_name: workflowName,
  since,
});

/** A resource's slot as `workflow wait --json` prints it. */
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

/** The queued start as `workflow wait --json` prints it. */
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

/** A start that waits to be prepared, in words and as `workflow wait --json` prints it. */
export function describeUnpreparedStart(waiting: UnpreparedStart) {
  const { startId, workflow, hostId, codebaseId, start } = waiting;
  const { receiptId, bindingId, preparing, problem } = start;
  const name = { startId, receiptId, bindingId };
  return {
    lines: [
      `${startSubject(name)} (${workflow ?? 'an unreadable workflow'}) waits to be prepared and has not started.`,
      ...(problem === null ? [] : [`Its last preparation failed: ${problem}`]),
      preparing
        ? 'A process is preparing it now.'
        : `A drain of ${hostId === null ? 'its host' : `host ${hostId}`} prepares it once no hold keeps it.`,
      `Read where it stands: ${inspectStartCommand(name)}`,
      `Withdraw this start: ${withdrawCommand(name)}`,
    ],
    json: {
      id: startId,
      status: 'pending' as const,
      workflow_name: workflow,
      codebase_id: codebaseId,
      host_id: hostId,
      receipt_id: receiptId,
      binding_id: bindingId,
      problem,
    },
  };
}

/** A start that waits, as it was read, in words. */
export const waitingStartLines = (start: WaitingStartRead): string[] =>
  start.kind === 'pending' ? describeUnpreparedStart(start).lines : queuedStartLines(start);

/** A start that waits, in words and as `workflow wait --json` prints it. */
export async function describeWaitingStart(
  store: Parameters<typeof readQueuedStart>[0],
  target: StartInWait
) {
  if (target.kind === 'pending') return describeUnpreparedStart(target);
  const queued = await readQueuedStart(store, target.request);
  return { lines: queuedStartLines(queued), json: queuedStartJson(queued) };
}

/** A start as text names it (`startText`), with the workflow it starts. */
export const startLabel = (workflow: string | null, start: StartName): string =>
  `${startText(start)} (${workflow ?? 'an unreadable workflow'})`;
