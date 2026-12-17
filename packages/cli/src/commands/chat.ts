import { generateConversationId } from '../utils/conversation-id';
import { CLIAdapter } from '../adapters/cli-adapter';
import { handleMessage } from '@archon/core';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';

/**
 * Answer one message, then wait for every run it started. A run detaches from the message
 * that starts it, and the process exits when this returns, which would stop the run
 * mid-flight and leave it marked running with no live owner. The agent's operation tools run
 * over `operatorDeps`, the deps the CLI's own operation commands run over. Each call opens a
 * fresh conversation, so a message here never continues a paused run: those are resumed per
 * conversation.
 */
export async function chatCommand(message: string, operatorDeps: OperatorDeps): Promise<void> {
  const adapter = new CLIAdapter();
  const conversationId = generateConversationId('cli-chat');
  const detached: Promise<void>[] = [];

  await handleMessage(adapter, conversationId, message, {
    actor: { kind: 'operator' },
    operatorDeps,
    onRunDetached: ({ settled }) => detached.push(settled),
  });
  await Promise.all(detached);
}
