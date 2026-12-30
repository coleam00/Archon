import type { WorkflowDeps } from '../../../deps';
import { noExecutorCanWrite } from '../../../run-scratch';
import type { WorkflowRun } from '../../../schemas';
import { executionClaim } from '../../../store';
import { requireTerminalStatusWrite } from '../../../terminal-status-write';

/**
 * A sub-run its parent finds unfinished on re-entry. One that was interrupted is recorded as
 * failed, so the parent runs it again in the same row through the failed-child path, with that
 * path's protection for an unknown outcome. Any other child is returned as it is.
 *
 * This guesses no ownership. A `running` child is failed only when its recorded process is
 * proven gone, and only under the claim that was read: a resume by hand writes its new claim
 * and owner in one update, so it wins or loses this write as a whole. A `pending` child never
 * ran a node, and only its parent's executor starts one, which is now this process. The row is
 * read again after the write, so the caller acts on whoever won.
 */
export async function settleInterruptedChild(
  store: WorkflowDeps['store'],
  child: WorkflowRun
): Promise<WorkflowRun> {
  let failure: Promise<unknown>;
  if (child.status === 'pending') {
    failure = store.failWorkflowRun(
      child.id,
      'The process that created this sub-run ended before the sub-run started.',
      { pendingOnly: true }
    );
  } else if (child.status === 'running' && noExecutorCanWrite(child)) {
    failure = store.failWorkflowRun(
      child.id,
      'The process running this sub-run ended before the sub-run finished.',
      {
        expectedExecutionClaim: executionClaim(child.metadata),
        exitReason: 'not_finalized',
      }
    );
  } else {
    return child;
  }
  await requireTerminalStatusWrite(failure, {
    workflowRunId: child.id,
    site: 'dag.interrupted_child_fail_failed',
  });
  const settled = await store.getWorkflowRun(child.id);
  if (!settled) throw new Error(`Sub-run ${child.id} disappeared while it was being recovered.`);
  return settled;
}

/** `settleInterruptedChild` for each child of a fan-out, in place. */
export async function settleInterruptedChildren(
  store: WorkflowDeps['store'],
  children: Map<number, WorkflowRun>
): Promise<void> {
  for (const [index, child] of children)
    children.set(index, await settleInterruptedChild(store, child));
}
