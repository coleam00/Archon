import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowMessageRecorder } from '@archon/core/workflows/headless-platform';
import { runExecutionConversationId } from '@archon/core/workflows/run-settled-delivery';
import type { Conversation } from '@archon/core/schemas/conversation';
import { toPersistedMessageMetadata } from '@archon/core/types';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/** The stored conversation that keeps a run's messages, and what writes one there. */
type RunHistory =
  | { kind: 'none'; record: undefined }
  | { kind: 'conversation'; conversation: Conversation; record: WorkflowMessageRecorder }
  /** The run records a conversation that no longer exists. */
  | { kind: 'unavailable'; reason: string };

/** Where a run this CLI continues keeps its messages. */
export async function runHistory(
  host: Pick<WorkflowHost, 'records'>,
  run: WorkflowRun
): Promise<RunHistory> {
  const id = runExecutionConversationId(run);
  if (id === undefined) return { kind: 'none', record: undefined };
  const conversation = await host.records.conversations.getConversationById(id);
  if (!conversation) return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
  return {
    kind: 'conversation',
    conversation,
    record: async (message, metadata) => {
      await host.records.messages.addMessage(
        id,
        'assistant',
        message,
        toPersistedMessageMetadata(metadata)
      );
    },
  };
}
