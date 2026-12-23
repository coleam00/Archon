/**
 * Settled-run result delivery: the one rule every drain (server or CLI) uses to decide
 * which conversation records execution, which (if any) receives the terminal result card,
 * and how that result or failure card is posted.
 */
import { createLogger } from '@archon/paths';
import { spellWorkflowCommand, type IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { acceptsResultCards } from '../platforms/registry';
import { formatPublicFailure, publicFailureLine, replyText } from '../utils/public-message';
import { runResultMessage, type ResultMessageStore } from './run-result-message';

const log = createLogger('run-delivery');

/** Where a settled run posts its result or failure card. */
export interface RunResultDestination {
  platform: IWorkflowPlatform;
  resultConversationId?: string;
}

/** The run and its destination, once delivery decided them; read when the run settles. */
export interface Delivered {
  run: WorkflowRun;
  destination: RunResultDestination | undefined;
}

/**
 * Which conversation records a run's execution messages and which (if any) receives its
 * terminal `workflow_result` card.
 */
export interface RunConversationDestinations {
  /** Conversation DB id that records execution messages (worker, else origin), if any. */
  executionConversationId: string | undefined;
  /** Conversation DB id that receives the terminal result or failure card, if any. */
  resultConversationId: string | undefined;
}

/** The conversation DB id that records a run's execution messages (worker, else parent), if any. */
export function runExecutionConversationId(
  run: Pick<WorkflowRun, 'conversation_id' | 'parent_conversation_id'>
): string | undefined {
  return run.conversation_id ?? run.parent_conversation_id ?? undefined;
}

/** The conversation DB id that owns a run's terminal result card (parent, else worker), if any. */
export function runResultConversationId(
  run: Pick<WorkflowRun, 'conversation_id' | 'parent_conversation_id'>
): string | undefined {
  return run.parent_conversation_id ?? run.conversation_id ?? undefined;
}

/**
 * Decide which conversation records execution and which (if any) receives the terminal result
 * card, given the run and the platform type of its result-owning conversation
 * (`runResultConversationId(run)`).
 *
 * - Execution messages record on the worker (`conversation_id`) when present, else the parent.
 * - The terminal result card goes to the parent of a worker, else the run's conversation,
 *   whenever that platform's policy accepts result cards (`acceptsResultCards`).
 */
export function runConversationDestinations(
  run: Pick<WorkflowRun, 'conversation_id' | 'parent_conversation_id'>,
  resultPlatformType: string | undefined
): RunConversationDestinations {
  const executionConversationId = runExecutionConversationId(run);
  if (executionConversationId === undefined) {
    return { executionConversationId: undefined, resultConversationId: undefined };
  }
  const resultOwnerId = runResultConversationId(run);
  return {
    executionConversationId,
    resultConversationId: acceptsResultCards(resultPlatformType) ? resultOwnerId : undefined,
  };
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
  const failed = `Workflow **${run.workflow_name}** failed`;
  return replyText(platform, {
    message: `${failed}: ${error instanceof Error ? error.message : String(error)}`,
    publicMessage:
      error instanceof Error
        ? formatPublicFailure(error, `${failed}.`)
        : publicFailureLine(`${failed}.`),
  });
}

/**
 * Post a settled run's end to its destination: the result card, or the failure card for an
 * error, which is then rethrown for the caller to log. `delivered` is read once `settled`
 * ends; undefined when the run never reached delivery.
 */
export async function deliverSettled(
  store: ResultMessageStore,
  settled: Promise<WorkflowExecutionResult>,
  delivered: () => Delivered | undefined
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
      runResultMessage(store, end.run.workflow_name, end.run.id, result, end.destination?.platform)
    );
  return result;
}
