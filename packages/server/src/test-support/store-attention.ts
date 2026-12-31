/**
 * Attention over the real SQL store, where a write from any process on the database is a change:
 * the queue `/mcp` reads, and a question to put on it.
 */
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';

type Store = ReturnType<typeof createWorkflowStore>;

export function storeQueue(store: Store): OperatorDeps['queue'] {
  return attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
}

/** A run of item `itemKey` in project `codebaseId`, paused on a question. */
export async function openStoreAsk(
  store: Store,
  codebaseId: string,
  itemKey: string
): Promise<void> {
  const run = await store.createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: codebaseId,
    item_key: itemKey,
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'decide',
      kind: 'attention',
      form: 'select',
      options: [{ id: 'apply' }, { id: 'discard' }],
      pauseId: 'decide-1',
      waitingSince: new Date().toISOString(),
      message: 'Apply the changes?',
    },
    { kind: 'started', stepName: 'decide' }
  );
}
