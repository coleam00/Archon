import { generateConversationId } from '../utils/conversation-id';
import { CLIAdapter } from '../adapters/cli-adapter';
import { handleMessage } from '@archon/core';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runStartAnnouncement } from '@archon/core/workflows/run-start-announcement';
import { followStartedRun } from './workflow-run-follow';

/**
 * Answer one message, then follow every run it started to its end, as `archon workflow run`
 * does: the run executes in a detached process, so the command stays only to announce it once
 * admitted (its id and how to cancel it, as a chat thread is told), print its transcript and
 * exit with its result. The message's starts and the agent's operation tools
 * run over `operatorDeps`, the deps the CLI's own operation commands run over, on `host`.
 * Each call opens a fresh conversation, so a message here never continues a paused run:
 * those are resumed per conversation. Returns 1 when handling the message failed (its error
 * was printed as the reply), otherwise the exit code of the run that ended worst; 0 when
 * nothing failed. Runs the message started are followed either way.
 */
export async function chatCommand(
  message: string,
  host: WorkflowHost,
  operatorDeps: OperatorDeps,
  cwd: string
): Promise<number> {
  const adapter = new CLIAdapter();
  const conversationId = generateConversationId('cli-chat');
  const started: RunStarted[] = [];

  const outcome = await handleMessage(adapter, conversationId, message, {
    actor: { kind: 'operator' },
    operatorDeps,
    onRunStarted: start => started.push(start),
  });
  let code = outcome === 'failed' ? 1 : 0;
  for (const start of started) {
    const announce = (runId: string): Promise<void> =>
      adapter.sendMessage(conversationId, runStartAnnouncement(adapter, start.workflowName, runId));
    code = Math.max(code, await followStartedRun(host, start, cwd, announce));
  }
  return code;
}
