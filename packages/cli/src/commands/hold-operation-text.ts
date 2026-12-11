/**
 * How the hold operations (`archon hold set|allow|lift|list`) read as CLI text. The commands
 * are the operator table's (`./operator-operations`), which also starts what a lift or allow
 * opened before this prints.
 */
import type { holdOperationEntries } from '@archon/core/operations/hold-operations';
import {
  describeHold,
  describeHolds,
  describeHoldScope,
  type HeldStart,
  type HoldAllow,
  type HoldScope,
} from '@archon/workflows/schemas/hold';
import { servedHosts } from '../utils/install-hosts';
import type { OperationText } from './operator-operations';

/** The flags that name `scope` again, for a command the operator runs next. */
function scopeFlags(scope: HoldScope): string {
  if (scope.scope === 'install') return '';
  if (scope.scope === 'project') return ` --project ${scope.projectKey}`;
  return ` --project ${scope.item.projectKey} --item ${scope.item.key}`;
}

function allowLine(allow: HoldAllow): string {
  const reason = allow.reason === null ? '' : `: ${allow.reason}`;
  return `${describeHoldScope(allow.target)} is allowed through ${describeHold(allow.excepts)}, by ${allow.setBy} at ${allow.setAt}${reason}`;
}

/**
 * What a lift or allow left: the hosts drained here, the hosts only another machine drains,
 * and each start another hold still keeps.
 */
async function openedLines(result: {
  stillHeld: readonly HeldStart[];
  waitingHosts: readonly string[];
}): Promise<string[]> {
  const served = await servedHosts();
  const here = result.waitingHosts.filter(hostId => served.has(hostId));
  const elsewhere = result.waitingHosts.filter(hostId => !served.has(hostId));
  return [
    ...(here.length === 0 ? [] : [`Drained host(s) ${here.join(', ')}.`]),
    ...(elsewhere.length === 0
      ? []
      : [
          `Work waits on host(s) ${elsewhere.join(', ')}, which no trigger file here names; each host's own drain starts it (archon trigger drain --host <host> where it runs).`,
        ]),
    ...result.stillHeld.map(
      start =>
        `Still held: ${start.workflow ?? '(unreadable)'} ${
          start.kind === 'trigger' ? `receipt ${start.receiptId}` : `request ${start.requestId}`
        }, by ${describeHolds(start.holds)}.`
    ),
  ];
}

type HoldEntries = typeof holdOperationEntries;

/** What each hold operation prints. */
export const HOLD_OPERATION_TEXT: {
  [Name in keyof HoldEntries]: OperationText<HoldEntries[Name]>;
} = {
  'hold-set': {
    text: async ({ hold, alreadySet }) => {
      const scope = describeHoldScope(hold.target);
      return alreadySet
        ? `New runs on ${scope} were already held: ${describeHold(hold)}.`
        : `New runs on ${scope} are held: ${describeHold(hold)}. Running runs continue. Lift with: archon hold lift${scopeFlags(hold.target)}`;
    },
  },
  'hold-allow': {
    text: async result =>
      [
        ...result.allows.map(allowLine),
        ...(result.alreadySet
          ? ['Nothing changed: it was already allowed through every hold that keeps it.']
          : []),
        ...(await openedLines(result)),
      ].join('\n'),
  },
  'hold-lift': {
    text: async result => {
      const lines =
        result.lifted === 'hold'
          ? [
              `Lifted ${describeHold(result.hold)}. Waiting hand starts start on their own.`,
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
      return [...lines, ...(await openedLines(result))].join('\n');
    },
  },
  'hold-list': {
    text: async ({ holds, allows }) =>
      [
        ...(holds.length === 0 ? ['No hold is set.'] : []),
        ...holds.map(hold => `Held: ${describeHold(hold)}`),
        ...allows.map(allow => `Allowed: ${allowLine(allow)}`),
      ].join('\n'),
  },
};
