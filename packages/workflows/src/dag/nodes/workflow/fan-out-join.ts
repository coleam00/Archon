import type { FanOutConfig, WorkflowNode } from '../../../schemas';
import type { FanOutOutcome } from '../../../schemas/fan-out-outcome';
import type { JsonValue } from '../../../output-ref';
import {
  fanOutJoinElement,
  joinFanOutSlots,
  type FanOutJoinLabel,
  type FanOutJoinResult,
} from '../fan-out-shared';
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

function workflowLabel(
  node: WorkflowNode,
  outcomes: readonly ChildWorkflowOutcome[]
): FanOutJoinLabel {
  return {
    subject: `fan_out node '${node.id}'`,
    title: 'Fan-out',
    nodeId: node.id,
    noun: 'child',
    slotRef: index => {
      const runId = outcomes[index].childRunId;
      return `child ${String(index)}` + (runId ? ` (run ${runId.slice(0, 8)})` : '');
    },
  };
}

/**
 * Reduce the children's outcomes through the declared `join` with {@link joinFanOutSlots}.
 * `all_done` first fails the node when no slot ever became a child run.
 */
export function joinFanOutOutcomes(
  parentRunId: string,
  node: WorkflowNode,
  join: FanOutConfig['join'],
  outcomes: readonly ChildWorkflowOutcome[],
  slots: FanOutOutcome['slots']
): FanOutJoinResult {
  if (join === 'all_done' && slots.every(slot => slot.outcome === 'not_started')) {
    const reason = outcomes[0].error ?? `child ${outcomes[0].status}`;
    const error = `fan_out node '${node.id}' refused all ${String(outcomes.length)} children at spawn: ${reason}`;
    return {
      status: 'failed',
      error,
      notice: `❌ **Fan-out failed** (node \`${node.id}\`): ${error}`,
      failureKind: 'child_failed',
    };
  }
  return joinChildren(parentRunId, node, join, outcomes);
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
  return joinChildren(parentRunId, node, 'all_success', outcomes);
}

function joinChildren(
  parentRunId: string,
  node: WorkflowNode,
  join: FanOutConfig['join'],
  outcomes: readonly ChildWorkflowOutcome[]
): FanOutJoinResult {
  return joinFanOutSlots(join, outcomes, workflowLabel(node, outcomes), (o, i) =>
    childElement(o, i, parentRunId, node.id)
  );
}
