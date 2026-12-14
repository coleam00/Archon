// The detached half of a run a conversation started or continued: wait for it to settle,
// release its live owner, then tell the conversation what it still lacks. Nothing here
// throws to the dispatcher.
import { spellWorkflowCommand } from '@archon/workflows/deps';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { IPlatformAdapter } from '../../types';
import { toError } from '../../utils/error';
import { runResultMessage } from '../../workflows/run-result-message';
import { createWorkflowDeps } from '../../workflows/store-adapter';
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

/** Post the run's result card to the conversation that started or continued it. */
async function surfaceResult(run: DetachedRun, result: WorkflowExecutionResult): Promise<void> {
  try {
    const message = await runResultMessage(
      createWorkflowDeps().store,
      run.workflowName,
      run.runId,
      result
    );
    if (message === undefined) return;
    await run.platform.sendMessage(run.conversationId, message, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName: run.workflowName, runId: run.runId },
    });
  } catch (surfaceError) {
    getLog().warn(
      { err: toError(surfaceError), conversationId: run.conversationId },
      'workflow_output_surface_failed'
    );
  }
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
