/**
 * How the hold operations (`archon hold set|allow|withdraw|list`) read as CLI text. The commands
 * are the operator table's (`./operator-operations`); a withdrawal or allow reports the drain it
 * ran, and a failed drain is advice, never 'drained'.
 */
import type { holdOperationEntries } from '@archon/core/operations/hold-operations';
import {
  describeAwaited,
  describeHold,
  describeHoldRead,
  describeHolds,
  describeHoldScope,
  withdrawHoldCommand,
  type HeldStart,
  type Hold,
  type HoldAllow,
  type HoldUntil,
} from '@archon/workflows/schemas/hold';
import { startText } from '@archon/workflows/start-commands';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { queuedStartDrainLines } from '../utils/install-hosts';
import type { OperationText } from './operator-operations';

/** What setting a condition did, by what its first read found. */
function conditionSetText(hold: Hold, until: HoldUntil, alreadySet: boolean): string {
  const scope = describeHoldScope(hold.target);
  const { answer, why } = until.read;
  if (answer === 'met')
    return `Nothing holds ${scope} for this: ${why}, so the wait for ${describeAwaited(until)} is over.`;
  const withdraw = `Withdraw only this condition with: ${withdrawHoldCommand(hold)}`;
  const held = alreadySet
    ? `New runs on ${scope} already waited: ${describeHold(hold)}.`
    : `New runs on ${scope} are held: ${describeHold(hold)}. Running runs continue.`;
  return answer === 'cannot'
    ? `${held} As things stand that cannot happen, so attention asks what to do. ${withdraw}`
    : `${held} They start by themselves once that has happened. ${withdraw}`;
}

function allowLine(allow: HoldAllow): string {
  const reason = allow.reason === null ? '' : `: ${allow.reason}`;
  return `${describeHoldScope(allow.target)} is allowed through ${describeHold(allow.excepts)}, by ${allow.setBy} at ${allow.setAt}${reason}`;
}

/**
 * What a withdrawal or allow left and started: the hosts the drain after it drained, each start it
 * refused or put back to be prepared again and each drain that failed with what to run, the hosts it did not cover, and each start still held.
 */
function openedLines(
  result: {
    stillHeld: readonly HeldStart[];
    drainedHosts: readonly string[];
    refusedStarts: readonly QueuedStartDrain['refusedStarts'][number][];
    retryingStarts: readonly QueuedStartDrain['retryingStarts'][number][];
    failures: readonly QueuedStartDrain['failures'][number][];
    undrainedHosts: readonly string[];
  },
  done: string
): string[] {
  // A drain that did not run covered no host, so an undrained one may be this install's.
  const why = result.failures.some(failure => failure.notRun)
    ? '.'
    : ", which this install does not drain; each host's own drain starts it (archon trigger drain --host <host> where it runs).";
  return [
    ...(result.drainedHosts.length === 0
      ? []
      : [`Drained host(s) ${result.drainedHosts.join(', ')}.`]),
    ...queuedStartDrainLines(result, done),
    ...(result.undrainedHosts.length === 0
      ? []
      : [`Work waits on host(s) ${result.undrainedHosts.join(', ')}${why}`]),
    ...result.stillHeld.map(
      start =>
        `Still held: ${start.workflow ?? '(unreadable)'} ${
          start.kind === 'trigger' ? startText(start) : `start ${start.requestId}`
        }, by ${describeHolds(start.holds)}.`
    ),
  ];
}

type HoldEntries = typeof holdOperationEntries;

/** What each hold operation prints. */
export const HOLD_OPERATION_TEXT: {
  [Name in keyof HoldEntries]: OperationText<HoldEntries[Name]>;
} = {
  holdSet: {
    text: async ({ hold, alreadySet }) => {
      if (hold.until !== null) return conditionSetText(hold, hold.until, alreadySet);
      const scope = describeHoldScope(hold.target);
      return alreadySet
        ? `New runs on ${scope} were already held: ${describeHold(hold)}.`
        : `New runs on ${scope} are held: ${describeHold(hold)}. Running runs continue. Withdraw only this hold with: ${withdrawHoldCommand(hold)}`;
    },
  },
  holdAllow: {
    text: async result =>
      [
        ...result.allows.map(allowLine),
        ...(result.alreadySet
          ? ['Nothing changed: it was already allowed through every hold that keeps it.']
          : []),
        ...openedLines(result, 'The allow is set'),
      ].join('\n'),
  },
  holdWithdraw: {
    text: async result => {
      const lines =
        result.withdrawn === 'hold'
          ? [
              `Withdrew ${describeHold(result.hold)}. Waiting hand starts start on their own.`,
              ...(result.setByOther ? [`It was set by ${result.hold.setBy}, not by you.`] : []),
              ...(result.allows.length === 0
                ? []
                : [
                    `Its allows ended with it: ${result.allows.map(allow => describeHoldScope(allow.target)).join(', ')}.`,
                  ]),
            ]
          : result.allows.map(
              allow =>
                `Removed the allow: ${describeHold(allow.excepts)} keeps ${describeHoldScope(allow.target)} again.`
            );
      const done = result.withdrawn === 'hold' ? 'The hold is withdrawn' : 'The allow is removed';
      return [...lines, ...openedLines(result, done)].join('\n');
    },
  },
  holdList: {
    text: async ({ holds, allows }) =>
      [
        ...(holds.length === 0 ? ['No hold is set.'] : []),
        // The set id is what `hold withdraw --set-id` takes to withdraw only this set.
        ...holds.map(
          hold =>
            `Held: ${describeHoldRead(hold)}${hold.setId === null ? '' : `, set ${hold.setId}`}`
        ),
        ...allows.map(allow => `Allowed: ${allowLine(allow)}`),
      ].join('\n'),
  },
};
