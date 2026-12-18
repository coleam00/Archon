import { setSystemTime } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { describeStateDocumentConformance } from '../state-document-conformance';
import type { WorkflowRunStatus } from '../schemas/run-status';
import { createFileWorkflowStore } from './store';
import { commit } from './commit';
import { skipFsyncInThisFile } from './test-utils';

skipFsyncInThisFile();

type FileStore = Awaited<ReturnType<typeof createFileWorkflowStore>>;
function fileStoreLeaseRuns(store: FileStore, root: string) {
  return {
    create: async () =>
      (await store.createWorkflowRun({ workflow_name: 'lease', user_message: '' })).id,
    setStatus: async (id: string, status: WorkflowRunStatus) => {
      if (status === 'completed') await store.completeWorkflowRun(id, { duration_ms: 0 });
      else if (status === 'failed') await store.failWorkflowRun(id, 'stopped');
      else if (status === 'cancelled') await store.cancelWorkflowRun(id);
      else await store.updateWorkflowRun(id, { status });
    },
    // Runs are deleted only by age: this one is made two days old, and a one-day sweep takes
    // it and no run the test started since.
    remove: async (id: string) => {
      await commit(root, [id], async runs => {
        const run = runs.get(id);
        if (!run) throw new Error('Missing run');
        run.started_at = new Date(Date.now() - 2 * 86_400_000);
        run.active_phase_started_at = run.started_at;
        run.completed_at = run.started_at;
        return { result: undefined, changes: { runs: [{ run }] } };
      });
      const { runs } = await store.deleteOldWorkflowRuns(1);
      if (runs.map(run => run.id).join() !== id) throw new Error(`Expected to delete only ${id}`);
    },
  };
}

describeStateDocumentConformance('files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-state-contract-'));
  setSystemTime(new Date('2000-01-01T00:00:00Z'));
  try {
    const store = await createFileWorkflowStore({ root });
    return {
      store,
      runs: fileStoreLeaseRuns(store, root),
      backdate: async () => {
        setSystemTime();
      },
      close: async () => {
        setSystemTime();
        await removeTempTree(root);
      },
    };
  } catch (error) {
    setSystemTime();
    await removeTempTree(root);
    throw error;
  }
});
