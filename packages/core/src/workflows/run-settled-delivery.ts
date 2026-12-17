/**
 * Settled-run result delivery: the one rule every drain (server or CLI) uses to post a run's
 * final result or failure card to the conversation it names.
 */
import { createLogger } from '@archon/paths';
import { spellWorkflowCommand, type IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { runResultMessage, type ResultMessageStore } from './run-result-message';

const log = createLogger('run-delivery');

/** Where a settled run posts its result or failure card. */
export interface RunResultDestination {
  platform: IWorkflowPlatform;
  resultConversationId?: string;
}

/** The run and its destination, once delivery decided them; read when the run settles. */
export interface Delivered<D extends RunResultDestination = RunResultDestination> {
  run: WorkflowRun;
  destination: D | undefined;
}

/**
 * Post the settled run's result card where its origin reads results. A success's card follows
 * the one rule every chat result follows (`runResultMessage`).
 */
async function surfaceEnd(
  destination: RunResultDestination | undefined,
  run: WorkflowRun,
  message: () => Promise<string | undefined> | string | undefined
): Promise<void> {
  if (destination?.resultConversationId === undefined) return;
  try {
    const text = await message();
    if (text === undefined) return;
    await destination.platform.sendMessage(destination.resultConversationId, text, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName: run.workflow_name, runId: run.id },
    });
  } catch (error) {
    log.warn({ err: error as Error, runId: run.id }, 'run_delivery.result_surface_failed');
  }
}

/** The card for a run that ended in an error rather than a result. */
function failureCard(platform: IWorkflowPlatform, run: WorkflowRun, error: unknown): string {
  if (error instanceof TerminalStatusWriteError) {
    const get = spellWorkflowCommand(platform, `get ${run.id}`);
    return (
      `⚠️ Run \`${run.id.slice(0, 8)}\` of **${run.workflow_name}** finished, but its ` +
      'final status could not be saved. The run may still show as running — check it ' +
      `with \`${get}\` before starting another.`
    );
  }
  return `Workflow **${run.workflow_name}** failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Post a settled run's end to its destination: the result card, or the failure card for an
 * error, which is then rethrown for the caller to log. `delivered` is read once `settled`
 * ends; undefined when the run never reached delivery.
 */
export async function deliverSettled<D extends RunResultDestination = RunResultDestination>(
  store: ResultMessageStore,
  settled: Promise<WorkflowExecutionResult>,
  delivered: () => Delivered<D> | undefined
): Promise<WorkflowExecutionResult> {
  let result: WorkflowExecutionResult;
  try {
    result = await settled;
  } catch (error) {
    const end = delivered();
    const destination = end?.destination;
    if (end && destination)
      await surfaceEnd(destination, end.run, () =>
        failureCard(destination.platform, end.run, error)
      );
    throw error;
  }
  const end = delivered();
  if (end)
    await surfaceEnd(end.destination, end.run, () =>
      runResultMessage(store, end.run.workflow_name, end.run.id, result)
    );
  return result;
}
