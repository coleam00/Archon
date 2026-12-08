import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import { consoleRunUrl } from '../utils/console-url';

/**
 * The result card a conversation gets when a run it started or continued settles, however it
 * was continued; `undefined` when the run did not end here (it paused, or another owner took
 * it over). The card carries the run's final result: its summary, its own cancel node, its
 * failure, or that it finished with no summary. The console link follows when the install has
 * a public URL (`consoleRunUrl`).
 */
export function runResultMessage(
  workflowName: string,
  runId: string,
  result: WorkflowExecutionResult
): string | undefined {
  const text = resultText(workflowName, result);
  if (text === undefined) return undefined;
  const url = consoleRunUrl(runId);
  return url === undefined ? text : `${text}\nView it: ${url}`;
}

function resultText(workflowName: string, result: WorkflowExecutionResult): string | undefined {
  if ('paused' in result || (result.success && 'handedOff' in result)) return undefined;
  if ('cancelledByNode' in result) return cancelledByNodeLabel(result.cancelledByNode);
  if (!result.success)
    return result.workflowRunId === undefined
      ? undefined
      : `Workflow **${workflowName}** failed: ${result.error}`;
  return result.summary || `Workflow **${workflowName}** finished.`;
}
