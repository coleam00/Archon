import type { IWorkflowStore } from '@archon/workflows/store';

/**
 * Pause a running run at an approval-form attention wait at `nodeId`: the engine's one
 * pause an answer moves on, for a test that needs a paused run and does not care why.
 */
export async function pauseAtAttention(
  store: Pick<IWorkflowStore, 'pauseWorkflowRunForWait'>,
  runId: string,
  { nodeId = 'review', pauseId = `${nodeId}-1` }: { nodeId?: string; pauseId?: string } = {}
): Promise<void> {
  await store.pauseWorkflowRunForWait(
    runId,
    {
      owner: 'node',
      nodeId,
      kind: 'attention',
      form: 'approval',
      pauseId,
      waitingSince: new Date().toISOString(),
      message: 'Choose',
    },
    { kind: 'started', stepName: nodeId }
  );
}
