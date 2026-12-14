/**
 * Whether a paused run is blocked on its sub-runs, and when they release it. The one
 * reader of that fact: attention, the resume hooks, the continuation cursor and the
 * abandon-strand detector all go through `readChildBlock`.
 */
import { isApprovalContext } from './approval-context';
import { pauseContextsAreHistory } from './pause-cause';
import { isTerminalRunStatus, type WorkflowRunStatus } from './run-status';
import { readWorkflowWaitContext } from './run-wait';

/** What a run blocked on children waits for. A `workflow:` node's one child is a list of one. */
export type ChildBlock =
  | {
      kind: 'block';
      nodeId: string;
      childRunIds: readonly string[];
      /** Fan-out items with no child yet because the `max_parallel` window is full. */
      unspawnedItems: number;
    }
  /** A legacy gate that names no child to follow: a corrupt row, never a state to wait on. */
  | { kind: 'malformed'; nodeId: string; detail: string };

/**
 * The children a paused run is blocked on, if it is. A `children` wait is the record the
 * engine writes. A `child_workflow` or `fan_out` approval gate is the record older builds
 * wrote; it is read so a run paused on one still resumes when its children finish. Neither
 * describes the pause once an operator paused the run or its source was released
 * (`pauseContextsAreHistory`).
 */
export function readChildBlock(run: {
  status: WorkflowRunStatus;
  metadata?: Record<string, unknown>;
}): ChildBlock | undefined {
  if (run.status !== 'paused' || run.metadata === undefined) return undefined;
  if (pauseContextsAreHistory({ status: run.status, metadata: run.metadata })) return undefined;
  const wait = readWorkflowWaitContext(run.metadata.wait);
  if (wait?.kind === 'children') {
    return {
      kind: 'block',
      nodeId: wait.nodeId,
      childRunIds: wait.childRunIds,
      unspawnedItems: wait.unspawnedItems ?? 0,
    };
  }
  const gate = run.metadata.approval;
  if (!isApprovalContext(gate)) return undefined;
  if (gate.type === 'child_workflow') {
    return gate.childRunId === undefined || gate.childRunId === ''
      ? {
          kind: 'malformed',
          nodeId: gate.nodeId,
          detail: `blocked on a sub-run at node '${gate.nodeId}' but the child run id is missing`,
        }
      : { kind: 'block', nodeId: gate.nodeId, childRunIds: [gate.childRunId], unspawnedItems: 0 };
  }
  if (gate.type === 'fan_out') {
    return gate.childRunIds === undefined || gate.childRunIds.length === 0
      ? {
          kind: 'malformed',
          nodeId: gate.nodeId,
          detail: `blocked on fan-out sub-runs at node '${gate.nodeId}' but no child run ids are recorded`,
        }
      : {
          kind: 'block',
          nodeId: gate.nodeId,
          childRunIds: gate.childRunIds,
          unspawnedItems: gate.unspawnedItems ?? 0,
        };
  }
  return undefined;
}

/**
 * True when `run` is paused blocked on the sub-run `childRunId`. Shared by the auto-resume
 * hook (`maybeResumeParentRun`) and the abandon-strand detector (`findParentBlockedOn`,
 * @archon/core) so the two cannot drift.
 */
export function isRunBlockedOnChild(
  run: { status: WorkflowRunStatus; metadata?: Record<string, unknown> },
  childRunId: string
): boolean {
  const block = readChildBlock(run);
  return block?.kind === 'block' && block.childRunIds.includes(childRunId);
}

/**
 * True when a block's children release their parent: every child is terminal (or has no
 * row), or a slot is free for an unspawned item. A paused child holds its `max_parallel`
 * slot, so with `unspawnedItems > 0` one finished child is enough to let the next item
 * start. `childStatus` returns undefined for a missing row.
 */
export function isChildBlockReleased(
  block: Extract<ChildBlock, { kind: 'block' }>,
  childStatus: (childRunId: string) => WorkflowRunStatus | undefined
): boolean {
  const finished = block.childRunIds.filter(id => {
    const status = childStatus(id);
    return status === undefined || isTerminalRunStatus(status);
  }).length;
  return finished === block.childRunIds.length || (block.unspawnedItems > 0 && finished > 0);
}
