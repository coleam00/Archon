/**
 * How the CLI words one start that waits, its id the one its run will have: queued
 * (`queuedStartLines`) or to be prepared (`waitingStartLines` words either). `workflow restart`,
 * `workflow run`, the by-id reads (`run-target`) and `workflow wait --item` all take it from here,
 * so they say the same.
 * What holds the resource and which holds stand are read now; the blocker the request recorded
 * when it queued is never refreshed, so it is only what the start queued behind. The text names
 * what it finds and never concludes that nothing keeps the start: only admission decides that.
 *
 * How a full slot, its holders and their run holds are worded is shared with a paused run that
 * waits for one (`capacity-wait-text`).
 */
import type { UnpreparedStart } from '@archon/core/workflows/start-state';
import type { QueuedStart, WaitingStartRead } from '@archon/core/workflows/waiting-start-read';
import { fullSlotRuns } from '@archon/workflows/capacity-wait';
import { describeHold, withdrawHoldCommand, type Hold } from '@archon/workflows/schemas/hold';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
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

function unpreparedStartLines({ startId, workflow, hostId, start }: UnpreparedStart): string[] {
  const { receiptId, bindingId, preparing, problem, retry } = start;
  const drain = `a drain of ${hostId === null ? 'its host' : `host ${hostId}`}`;
  const name = { startId, receiptId, bindingId };
  return [
    `${startSubject(name)} (${workflow ?? 'an unreadable workflow'}) waits to be prepared and has not started.`,
    ...(problem === null ? [] : [`Its last preparation failed: ${problem}`]),
    preparing
      ? 'A process is preparing it now.'
      : `It is ${retry === null ? 'prepared' : `${preparationRetryText(retry)},`} by ${drain}, once no hold keeps it.`,
    `Read where it stands: ${inspectStartCommand(name)}`,
    `Withdraw this start: ${withdrawCommand(name)}`,
  ];
}

/** A start that waits, as it was read, in words. Its JSON is core's (`waitingStartDocument`). */
export const waitingStartLines = (start: WaitingStartRead): string[] =>
  start.kind === 'pending' ? unpreparedStartLines(start) : queuedStartLines(start);

/** A start as text names it (`startText`), with the workflow it starts. */
export const startLabel = (workflow: string | null, start: StartName): string =>
  `${startText(start)} (${workflow ?? 'an unreadable workflow'})`;
