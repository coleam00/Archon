import type { WorkflowRun } from '../schemas/workflow-run';
import type { RunEndUsage } from './run-writes';

/** Clearing a conversation's resumable runs, so its next message starts fresh (`/reset`). */
export interface IConversationResetStore {
  /**
   * The runs `cancelResumableRunsForConversation` would cancel now, newest first, read without
   * a lock. A caller that must judge them outside the lock (a network probe) checks the locked
   * snapshot in the cancel's `assertMayCancel`.
   */
  listResumableRunsForConversation(conversationId: string): Promise<WorkflowRun[]>;
  /**
   * Atomically cancel resumable runs matching conversation_id or parent_conversation_id; return
   * their pre-cancellation rows. Invoke assertMayCancel on the locked snapshot before any write;
   * a thrown refusal aborts the transaction and is rethrown as is.
   * `usage` is what each run has spent, by run id (`runEndUsageWrite`).
   */
  cancelResumableRunsForConversation(
    conversationId: string,
    assertMayCancel?: (runs: WorkflowRun[]) => void,
    usage?: ReadonlyMap<string, RunEndUsage>
  ): Promise<WorkflowRun[]>;
}
