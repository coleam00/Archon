/**
 * Whether a paused run is blocked on its sub-runs, and when they release it. The one
 * reader of that fact: attention, the resume hooks, the continuation cursor and the
 * abandon-strand detector all go through `readChildBlock`.
 */
import { pauseContextsAreHistory } from './pause-cause';
import { isTerminalRunStatus, type WorkflowRunStatus } from './run-status';
import { readWorkflowWaitContext } from './run-wait';

/** What a run blocked on children waits for. A `workflow:` node's one child is a list of one. */
export interface ChildBlock {
  nodeId: string;
  childRunIds: readonly string[];
  /** Fan-out items with no child yet because the `max_parallel` window is full. */
  unspawnedItems: number;
}

/**
 * The children a paused run is blocked on, if it is: its `children` wait. It does not
 * describe the pause once an operator paused the run, asked it to stop, or its source was released
 * (`pauseContextsAreHistory`). A sub-run block an older version recorded as an approval
 * gate is not read; `runAttention` reports such a run.
 */
export function readChildBlock(run: {
  status: WorkflowRunStatus;
  metadata?: Record<string, unknown>;
}): ChildBlock | undefined {
  if (run.status !== 'paused' || run.metadata === undefined) return undefined;
  if (pauseContextsAreHistory({ status: run.status, metadata: run.metadata })) return undefined;
  const wait = readWorkflowWaitContext(run.metadata.wait);
  return wait?.kind === 'children'
    ? {
        nodeId: wait.nodeId,
        childRunIds: wait.childRunIds,
        unspawnedItems: wait.unspawnedItems ?? 0,
      }
    : undefined;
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
  return readChildBlock(run)?.childRunIds.includes(childRunId) === true;
}

/**
 * True when a block's children release their parent: every child is terminal (or has no
 * row), or a slot is free for an unspawned item. A paused child holds its `max_parallel`
 * slot, so with `unspawnedItems > 0` one finished child is enough to let the next item
 * start. `childStatus` returns undefined for a missing row.
 */
export function isChildBlockReleased(
  block: ChildBlock,
  childStatus: (childRunId: string) => WorkflowRunStatus | undefined
): boolean {
  const finished = block.childRunIds.filter(id => {
    const status = childStatus(id);
    return status === undefined || isTerminalRunStatus(status);
  }).length;
  return finished === block.childRunIds.length || (block.unspawnedItems > 0 && finished > 0);
}
