import { generateConversationId } from '../utils/conversation-id';
import { CLIAdapter } from '../adapters/cli-adapter';
import { handleMessage } from '@archon/core';

/**
 * Answer one message, then wait for every run it started or continued. A run detaches from
 * the message that starts it, and the process exits when this returns, which would stop the
 * run mid-flight and leave it marked running with no live owner.
 */
export async function chatCommand(message: string): Promise<void> {
  const adapter = new CLIAdapter();
  const conversationId = generateConversationId('cli-chat');
  const detached: Promise<void>[] = [];

  await handleMessage(adapter, conversationId, message, {
    actor: { kind: 'operator' },
    onRunDetached: ({ settled }) => detached.push(settled),
  });
  await Promise.all(detached);
}
