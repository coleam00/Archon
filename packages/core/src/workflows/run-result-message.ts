import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { IWorkflowStore } from '@archon/workflows/store';
import { consoleRunUrl } from '../utils/console-url';

/**
 * The result card a conversation gets when a run it started or continued settles, however it
 * was continued; `undefined` when the run did not end here (it paused, or another owner took
 * it over). The card carries the run's final result: its summary, its own cancel node, its
 * cancellation, its failure, or that it finished with no summary. The console link follows
 * when the install has a public URL (`consoleRunUrl`).
 *
 * An unsuccessful result does not say whether the run failed or was cancelled (a cancelled
 * run's executor only sees that it stopped), so the run's persisted terminal status decides.
 */
export async function runResultMessage(
  store: Pick<IWorkflowStore, 'getWorkflowRunStatus'>,
  workflowName: string,
  runId: string,
  result: WorkflowExecutionResult
): Promise<string | undefined> {
  const text = await resultText(store, workflowName, runId, result);
  if (text === undefined) return undefined;
  const url = consoleRunUrl(runId);
  return url === undefined ? text : `${text}\nView it: ${url}`;
}

async function resultText(
  store: Pick<IWorkflowStore, 'getWorkflowRunStatus'>,
  workflowName: string,
  runId: string,
  result: WorkflowExecutionResult
): Promise<string | undefined> {
  if ('paused' in result || (result.success && 'handedOff' in result)) return undefined;
  if ('cancelledByNode' in result) return cancelledByNodeLabel(result.cancelledByNode);
  if (result.success) return result.summary || `Workflow **${workflowName}** finished.`;
  if (result.workflowRunId === undefined) return undefined;
  const status =
    'handedOff' in result ? result.observedStatus : await store.getWorkflowRunStatus(runId);
  return status === 'cancelled'
    ? `Workflow **${workflowName}** was cancelled.`
    : `Workflow **${workflowName}** failed: ${result.error}`;
}
