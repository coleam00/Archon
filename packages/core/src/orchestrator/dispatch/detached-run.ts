// The detached half of a run a conversation started or continued: wait for it to settle,
// release its live owner, then tell the conversation what it still lacks. Nothing here
// throws to the dispatcher.
import { spellWorkflowCommand } from '@archon/workflows/deps';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { IPlatformAdapter } from '../../types';
import { consoleRunUrl } from '../../utils/console-url';
import { toError } from '../../utils/error';
import { getLog } from '../agent-log';
import type { RunEstate } from './launch';

export interface DetachedRun {
  platform: IPlatformAdapter;
  /** The conversation that started or continued the run. */
  conversationId: string;
  estate: RunEstate;
  workflowName: string;
  runId: string;
  settle: () => Promise<WorkflowExecutionResult>;
  closeOwner: () => Promise<void>;
}

/** Resolves once the run settled and its outcome was reported; never rejects. */
export async function runDetached(detached: DetachedRun): Promise<void> {
  // The owner closes once, as soon as the run settles, before anything is reported.
  let ownerClosed: Promise<void> | undefined;
  const run = { ...detached, closeOwner: () => (ownerClosed ??= detached.closeOwner()) };
  const { estate } = run;
  let finalizeConversation: (() => Promise<void>) | undefined;
  try {
    try {
      if (estate.kind === 'worker')
        finalizeConversation = await estate.prepareConversation({
          workerConversationId: estate.conversationId,
          parentConversationId: run.conversationId,
        });
      const result = await run.settle();
      await run.closeOwner();
      await surfaceResult(run, result);
    } catch (error) {
      await reportFailure(run, error);
    } finally {
      await finalizeConversation?.();
    }
  } catch (outerError) {
    getLog().error({ err: toError(outerError), runId: run.runId }, 'detached_run_unhandled_error');
  } finally {
    await run.closeOwner();
  }
}

/**
 * Post the result card the start's conversation still lacks. A worker's output went to the
 * worker conversation, so its summary and its failure are carried over. In a thread, the
 * run's output and its failure already reached the thread, so the card only marks the end.
 */
async function surfaceResult(run: DetachedRun, result: WorkflowExecutionResult): Promise<void> {
  const message = resultMessage(run, result);
  if (message === undefined) return;
  try {
    const url = consoleRunUrl(run.runId);
    await run.platform.sendMessage(
      run.conversationId,
      url && run.estate.kind === 'thread' ? `${message}\nView it: ${url}` : message,
      {
        category: 'workflow_result',
        segment: 'new',
        workflowResult: { workflowName: run.workflowName, runId: run.runId },
      }
    );
  } catch (surfaceError) {
    getLog().warn(
      { err: toError(surfaceError), conversationId: run.conversationId },
      'workflow_output_surface_failed'
    );
  }
}

function resultMessage(run: DetachedRun, result: WorkflowExecutionResult): string | undefined {
  if ('cancelledByNode' in result) return cancelledByNodeLabel(result.cancelledByNode);
  if (run.estate.kind === 'thread')
    return result.success && !('paused' in result) && !('handedOff' in result)
      ? `✅ **${run.workflowName}** completed, run \`${run.runId}\`.`
      : undefined;
  if ('summary' in result && result.summary) return result.summary;
  if (!result.success) return `Workflow **${run.workflowName}** failed: ${result.error}`;
  return undefined;
}

async function reportFailure(run: DetachedRun, error: unknown): Promise<void> {
  const err = toError(error);
  const terminalWriteFailed = error instanceof TerminalStatusWriteError;
  getLog().error(
    { err, workflowName: run.workflowName, runId: run.runId },
    terminalWriteFailed ? 'detached_run_terminal_write_failed' : 'detached_run_failed'
  );
  await run.closeOwner();
  const failureMessage = terminalWriteFailed
    ? `⚠️ Workflow **${run.workflowName}** finished, but its final status could not be saved. ` +
      `It may still show as running: check \`${spellWorkflowCommand(run.platform, `get ${run.runId}`)}\` before starting another.`
    : `Workflow **${run.workflowName}** failed: ${err.message}`;
  await run.platform
    .sendMessage(run.conversationId, failureMessage, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName: run.workflowName, runId: run.runId },
    })
    .catch((sendErr: unknown) => {
      getLog().error({ err: toError(sendErr) }, 'detached_run_notify_failed');
    });
}
