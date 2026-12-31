import type { ComposeFanOutNode } from '../../../schemas';
import type { FanOutInstanceSnapshot } from '../../../fan-out-identity';
import { aggregateProviderFailure, type ForwardedFailure } from '../../../executor-shared';
import type { RunLayersContext } from '../../run-context';
import { fanOutJoinElement, joinFanOutSlots, type FanOutJoinResult } from '../fan-out-shared';
import type { ComposeInstanceOutcome } from './compose-fan-out-instance';

/**
 * A composed fan-out join's verdict. An `all_success` failure carries the provider
 * failure aggregated over the instances that did not complete, with its source.
 */
export type ComposeFanOutJoinResult =
  | Extract<FanOutJoinResult, { status: 'completed' }>
  | (Extract<FanOutJoinResult, { status: 'failed' }> & { forwarded?: ForwardedFailure });

type SettledInstanceOutcome = ComposeInstanceOutcome & {
  status: Exclude<ComposeInstanceOutcome['status'], 'ambiguous'>;
};

function isSettled(outcome: ComposeInstanceOutcome): outcome is SettledInstanceOutcome {
  return outcome.status !== 'ambiguous';
}

/**
 * Reduce the instance outcomes through the declared `join` with {@link joinFanOutSlots}.
 * An ambiguous instance blocks either join first.
 */
export function joinComposeOutcomes(
  node: ComposeFanOutNode,
  join: ComposeFanOutNode['fan_out']['join'],
  snapshots: readonly FanOutInstanceSnapshot[],
  outcomes: readonly ComposeInstanceOutcome[],
  providerLimitDeadline: RunLayersContext['providerLimitDeadline']
): ComposeFanOutJoinResult {
  const ambiguous = outcomes.find(outcome => !isSettled(outcome));
  if (ambiguous !== undefined) {
    const error = ambiguous.error ?? 'a composed instance has ambiguous non-terminal work';
    return {
      status: 'failed',
      error,
      failureKind: 'unknown',
      notice: `❌ **Composed fan-out blocked** (node \`${node.id}\`): ${error}`,
    };
  }

  const settled = outcomes.filter(isSettled);
  const joined = joinFanOutSlots(
    join,
    settled,
    {
      subject: `composed fan_out node '${node.id}'`,
      title: 'Composed fan-out',
      nodeId: node.id,
      noun: 'instance',
      slotRef: index => `instance ${snapshots[index].identity}`,
    },
    fanOutJoinElement
  );
  // Only `all_success` fails on a non-completed instance; a forged marker is not a provider fault.
  if (joined.status === 'failed' && joined.failureKind === 'child_failed') {
    return {
      ...joined,
      forwarded: aggregateProviderFailure(
        settled
          .filter(o => o.status !== 'completed')
          // An outcome is a valid candidate as it is, but the fan-out records only these fields.
          .map(({ providerFailure, failureProvider, failureCredential }) => ({
            providerFailure,
            failureProvider,
            failureCredential,
          })),
        Date.now(),
        providerLimitDeadline
      ),
    };
  }
  return joined;
}
