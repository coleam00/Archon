/**
 * What a start that waits is kept by, in words: the one text of it, for the CLI's reads of a start
 * and for the console, which print the lines as they are. They name what was read
 * (`readWaits`): the slot and the holds as they stand now, and the blocker the request
 * recorded when it queued, which is never refreshed and so is only what the start queued behind.
 * They never conclude that nothing keeps the start: only admission decides that.
 *
 * How a full slot, its holders and their run holds are worded is shared with a paused run that
 * waits for one (`capacity-wait-text` in the CLI).
 */
import { shellQuote } from '@archon/paths/shell-word';
import { fullSlotRuns } from '@archon/workflows/capacity-wait';
import { describeHold, withdrawHoldCommand, type Hold } from '@archon/workflows/schemas/hold';
import { describeItemsLimit, itemsLimitOpens } from '@archon/workflows/schemas/items-limit';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import type { HeldUnpreparedStart, QueuedStart, WaitingStartRead } from './waiting-start-read';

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
 * What it queued behind, unless the full slot's holders already name it or the items limit is what
 * holds it: a run that holds its checkout or item or fills the run limit, or a start
 * ahead. An ended run is named too: whether it still keeps anything is admission's to decide
 * (`holdsCheckout`), not this text's.
 */
function queuedBehindLines({ request, slot, itemsLimit }: QueuedStart): string[] {
  const { blocker, blockerRunStatus } = request;
  if (itemsLimit !== null)
    return [
      `Waiting for ${describeItemsLimit(itemsLimit, request.resource)}. It can start ${itemsLimitOpens(itemsLimit)}; archon capacity list --resource ${shellQuote(request.resource)} names the items.`,
    ];
  if (blocker === null || fullSlotRuns(slot).includes(blocker.id)) return [];
  if (blocker.kind === 'request') return [`It queued behind queued start ${blocker.id}.`];
  const status = blockerRunStatus === null ? '' : `, which is ${blockerRunStatus}`;
  return [`It queued behind run ${blocker.id}${status}.`];
}

const holdLine = (held: string, hold: Hold): string =>
  `${held} ${describeHold(hold)}. Withdraw only this hold with: ${withdrawHoldCommand(hold)}`;

/** The run holds `slotOf` found, on runs the lines before these name. */
export const runHoldLines = (runHolds: readonly Hold[]): string[] =>
  runHolds.map(hold => holdLine('A run named above still occupies what it held, under', hold));

const heldByLines = (holds: readonly Hold[]): string[] =>
  holds.map(hold => holdLine('Held by', hold));

/** What was read to keep a queued start, without what happens to it next; empty when nothing was. */
export function queuedKeptByLines(queued: QueuedStart): string[] {
  const { holds, runHolds, usageLimit } = queued;
  return [
    ...fullSlotLines(queued.slot),
    ...queuedBehindLines(queued),
    ...runHoldLines(runHolds),
    ...heldByLines(holds),
    ...(usageLimit === null
      ? []
      : [
          `Held by the usage limit of ${usageLimit.provider}, which resets ${usageLimit.resetAt}. Run ${usageLimit.runId} waits for it too.`,
        ]),
  ];
}

function queuedWaitLines(queued: QueuedStart): string[] {
  return [
    ...queuedKeptByLines(queued),
    `A drain of host ${queued.request.hostId} starts it once nothing keeps it. Something not named here, such as the run limit, can keep it too.`,
  ];
}

function unpreparedWaitLines({ hostId, start, holds }: HeldUnpreparedStart): string[] {
  const { preparing, problem, retry } = start;
  const drain = `a drain of ${hostId === null ? 'its host' : `host ${hostId}`}`;
  return [
    ...(problem === null ? [] : [`Its last preparation failed: ${problem}`]),
    ...heldByLines(holds),
    preparing
      ? 'A process is preparing it now.'
      : `It is ${retry === null ? 'prepared' : `${preparationRetryText(retry)},`} by ${drain}, once no hold keeps it.`,
  ];
}

/** What the start waits for, one sentence a line; never empty. */
export const waitLines = (start: WaitingStartRead): string[] =>
  start.kind === 'pending' ? unpreparedWaitLines(start) : queuedWaitLines(start);
