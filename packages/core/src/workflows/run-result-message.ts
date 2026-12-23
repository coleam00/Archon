import { createLogger } from '@archon/paths';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import { readRunUsageReport, type RunUsageReadStore } from '@archon/workflows/run-usage-read';
import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import { USAGE_METRICS, type RunUsageReport } from '@archon/workflows/schemas/run-usage-report';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { IWorkflowStore } from '@archon/workflows/store';
import { consoleRunUrl } from '../utils/console-url';
import { publicFailureLine, type PublicSurface } from '../utils/public-message';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.run-result-message');
  return cachedLog;
}

/** What a card reads: the run's terminal status, and the history its usage coverage folds. */
export type ResultMessageStore = Pick<IWorkflowStore, 'getWorkflowRunStatus' | 'getWorkflowRun'> &
  RunUsageReadStore;

const USAGE_UNAVAILABLE = '\n\nUsage: unavailable (persisted run unavailable)';

/**
 * What a warning may carry about a read that failed. The store logs the cause at its own
 * boundary, and the error a reader rethrows can quote a row's text, which may be a user's.
 */
function readFailureName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Whether the run's own event history could not be read. The reader answers a rejected history
 * read with a report rather than a throw, so the card sees it as this gap on the run itself; a
 * gap in a child run carries that run's id. Every other gap says what was measured, so it stays
 * in the report.
 */
function ownHistoryUnreadable(report: RunUsageReport): boolean {
  return USAGE_METRICS.some(metric =>
    report.coverage[metric].gaps.some(
      gap => gap.runId === undefined && gap.reason === 'history_unavailable'
    )
  );
}

/** The one line a card carries when a read of the run's own records cannot answer. */
function usageUnavailable(runId: string): string {
  getLog().warn({ runId }, 'workflow_output_usage_unavailable');
  return USAGE_UNAVAILABLE;
}

/**
 * The result card a conversation gets when a run it started or continued settles, however it
 * was continued; `undefined` when the run did not end here (it paused, or another owner took
 * it over). The card carries the run's final result: its summary, its own cancel node, its
 * cancellation, its failure, or that it finished with no summary, then the usage its records
 * cover. The console link follows when the install has a public URL (`consoleRunUrl`).
 *
 * An unsuccessful result does not say whether the run failed or was cancelled (a cancelled
 * run's executor only sees that it stopped), so the run's persisted terminal status decides.
 */
export async function runResultMessage(
  store: ResultMessageStore,
  workflowName: string,
  runId: string,
  result: WorkflowExecutionResult,
  surface?: PublicSurface
): Promise<string | undefined> {
  const text = await resultText(store, workflowName, runId, result, surface);
  if (text === undefined) return undefined;
  const card = `${text}${await usageBlock(store, runId, result)}`;
  const url = consoleRunUrl(runId);
  return url === undefined ? card : `${card}\nView it: ${url}`;
}

/**
 * The usage a settled card carries. A hand-off card carries none: it points at a run that has
 * not settled here, so there is nothing to read back. A read that cannot answer says so in one
 * line and warns; it never changes what the card says about the run's outcome.
 */
async function usageBlock(
  store: ResultMessageStore,
  runId: string,
  result: WorkflowExecutionResult
): Promise<string> {
  if ('handedOff' in result) return '';
  try {
    const persisted = await store.getWorkflowRun(runId);
    if (persisted === null) return usageUnavailable(runId);
    const report = await readRunUsageReport(store, persisted);
    // A history read the store rejected is the same "could not read" as a run row it could not
    // return, so it takes the same one line rather than a report of unknown coverage.
    if (ownHistoryUnreadable(report)) return usageUnavailable(runId);
    const lines = formatUsageReport(report);
    return lines.length === 0 ? '' : `\n\n${lines.join('\n')}`;
  } catch (error) {
    getLog().warn(
      { errorName: readFailureName(error), runId },
      'workflow_output_usage_unavailable'
    );
    return USAGE_UNAVAILABLE;
  }
}

async function resultText(
  store: Pick<IWorkflowStore, 'getWorkflowRunStatus'>,
  workflowName: string,
  runId: string,
  result: WorkflowExecutionResult,
  surface?: PublicSurface
): Promise<string | undefined> {
  if ('paused' in result || (result.success && 'handedOff' in result)) return undefined;
  if ('cancelledByNode' in result) return cancelledByNodeLabel(result.cancelledByNode);
  if (result.success) return result.summary || `Workflow **${workflowName}** finished.`;
  if (result.workflowRunId === undefined) return undefined;
  const status =
    'handedOff' in result ? result.observedStatus : await store.getWorkflowRunStatus(runId);
  if (status === 'cancelled') return `Workflow **${workflowName}** was cancelled.`;
  const failed = `Workflow **${workflowName}** failed`;
  if (surface?.capabilities?.publicThreads) {
    getLog().warn({ workflowName, runId, error: result.error }, 'workflow_run_failed_public_reply');
    return publicFailureLine(`${failed}.`);
  }
  return `${failed}: ${result.error}`;
}
