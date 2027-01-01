import { cancelStoppedSubrun, type SubrunEndDeps } from '../../../own-run';
import { noExecutorCanWrite } from '../../../run-scratch';
import type { WorkflowRun } from '../../../schemas';
import { readRunStopRequest } from '../../../schemas/run-stop-request';
import { executionClaim } from '../../../store';
import { requireTerminalStatusWrite } from '../../../terminal-status-write';

/**
 * Whether `child` was itself asked to stop and has stopped: it failed before it recorded the
 * cancel, or its process is proven gone. A request it only inherited is taken back by the resume
 * of the run above it, which is what re-enters its parent.
 */
function stoppedOnRequest(child: WorkflowRun): boolean {
  const request = readRunStopRequest(child.metadata);
  if (request === undefined || request.inherited) return false;
  if (child.status === 'failed') return true;
  return (child.status === 'running' || child.status === 'paused') && noExecutorCanWrite(child);
}

/**
 * A sub-run its parent finds on re-entry, with the end its process did not record. One that was
 * itself asked to stop is recorded as cancelled, so it does not run again. One that was
 * interrupted is recorded as failed, so the parent runs it again in the same row through the
 * failed-child path, with that path's protection for an unknown outcome. Any other child is
 * returned as it is.
 *
 * This guesses no ownership. An unfinished child is ended only when its recorded process is
 * proven gone, and only under the claim that was read: a resume by hand writes its new claim
 * and owner in one update, so it wins or loses this write as a whole. A `pending` child never
 * ran a node, and only its parent's executor starts one, which is now this process. The row is
 * read again after the write, so the caller acts on whoever won.
 */
export async function settleInterruptedChild(
  deps: SubrunEndDeps,
  child: WorkflowRun
): Promise<WorkflowRun> {
  const { store } = deps;
  let end: Promise<unknown>;
  let site = 'dag.interrupted_child_fail_failed';
  if (stoppedOnRequest(child)) {
    end = cancelStoppedSubrun(deps, child);
    site = 'dag.interrupted_child_cancel_failed';
  } else if (child.status === 'pending') {
    end = store.failWorkflowRun(
      child.id,
      'The process that created this sub-run ended before the sub-run started.',
      { pendingOnly: true }
    );
  } else if (child.status === 'running' && noExecutorCanWrite(child)) {
    end = store.failWorkflowRun(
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
  await requireTerminalStatusWrite(end, { workflowRunId: child.id, site });
  const settled = await store.getWorkflowRun(child.id);
  if (!settled) throw new Error(`Sub-run ${child.id} disappeared while it was being recovered.`);
  return settled;
}

/** `settleInterruptedChild` for each child of a fan-out, in place. */
export async function settleInterruptedChildren(
  deps: SubrunEndDeps,
  children: Map<number, WorkflowRun>
): Promise<void> {
  for (const [index, child] of children)
    children.set(index, await settleInterruptedChild(deps, child));
}
