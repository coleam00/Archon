import type { FanOutConfig, WorkflowNode } from '../../../schemas';
import type { FanOutOutcome } from '../../../schemas/fan-out-outcome';
import type { NodeFailureKind } from '../../../schemas/node-execution';
import type { JsonValue } from '../../../output-ref';
import { fanOutFailureMarker, fanOutJoinElement } from '../fan-out-shared';
import { getLog } from '../../log';
import type { ChildWorkflowOutcome } from '../../child-run';

/**
 * A completed child's aggregate element, built by {@link fanOutJoinElement}. Each child
 * certified its own value against its own `returns:` contract (#2453); the aggregate is
 * engine-owned and asserts nothing further. A completed child with no terminal output
 * reads as '' downstream, indistinguishable from an intentional empty result, so leave a
 * trace first, as the 1:1 path does.
 */
function childElement(
  o: ChildWorkflowOutcome,
  index: number,
  parentRunId: string,
  nodeId: string
): JsonValue {
  if (o.output === undefined) {
    getLog().warn(
      { parentRunId, nodeId, childRunId: o.childRunId, childIndex: index },
      'workflow.subrun_completed_without_output'
    );
  }
  return fanOutJoinElement(o);
}

/** A fan-out join's verdict over every child's terminal outcome, in item order. */
export type FanOutJoinResult =
  | { status: 'completed'; elements: JsonValue[] }
  | { status: 'failed'; error: string; notice: string; failureKind: NodeFailureKind };

/**
 * Reduce the children's outcomes through the declared `join`. `all_success` fails on the
 * lowest-index non-completed child; `all_done` completes with a failure marker in each
 * failed slot, unless no slot ever became a child run.
 */
export function joinFanOutOutcomes(
  parentRunId: string,
  node: WorkflowNode,
  join: FanOutConfig['join'],
  outcomes: readonly ChildWorkflowOutcome[],
  slots: FanOutOutcome['slots']
): FanOutJoinResult {
  if (join === 'all_success') return joinAllSuccess(parentRunId, node, outcomes);

  if (slots.every(slot => slot.outcome === 'not_started')) {
    const reason = outcomes[0].error ?? `child ${outcomes[0].status}`;
    const error = `fan_out node '${node.id}' refused all ${String(outcomes.length)} children at spawn: ${reason}`;
    return {
      status: 'failed',
      error,
      notice: `❌ **Fan-out failed** (node \`${node.id}\`): ${error}`,
      failureKind: 'child_failed',
    };
  }

  // join: all_done — node succeeds once all children are terminal; a failed/cancelled
  // entry is represented as a failure-marker object in the aggregate array (so a
  // collector can reconcile partial results). Never fails the node on a partial failure.
  return {
    status: 'completed',
    elements: outcomes.map((o, i) =>
      o.status === 'completed'
        ? childElement(o, i, parentRunId, node.id)
        : fanOutFailureMarker(o.status, o.error ?? `child ${o.status}`)
    ),
  };
}

/**
 * `all_success` decides from the outcomes alone: it fails on the lowest-index
 * non-completed child, and needs no slot record to say which one.
 */
export function joinAllSuccess(
  parentRunId: string,
  node: WorkflowNode,
  outcomes: readonly ChildWorkflowOutcome[]
): FanOutJoinResult {
  // Every child ran to its own terminal state, so the lowest-index non-completed outcome
  // IS the causal one — nothing here is a casualty of another child's failure.
  const firstBad = outcomes.findIndex(o => o.status !== 'completed');
  if (firstBad !== -1) {
    const bad = outcomes[firstBad];
    const ref = bad.childRunId ? ` (run ${bad.childRunId.slice(0, 8)})` : '';
    return {
      status: 'failed',
      error:
        `fan_out node '${node.id}' (join: all_success): child ${String(firstBad)}${ref} ${bad.status}` +
        (bad.error ? `: ${bad.error}` : ''),
      notice:
        `❌ **Fan-out failed** (node \`${node.id}\`): child ${String(firstBad)}${ref} ${bad.status}` +
        (bad.error ? ` — ${bad.error}` : ''),
      failureKind: 'child_failed',
    };
  }
  // All completed → aggregate the child results in item order: a LOGICAL array
  // (#2637), serialized once for the text channel.
  return {
    status: 'completed',
    elements: outcomes.map((o, i) => childElement(o, i, parentRunId, node.id)),
  };
}
