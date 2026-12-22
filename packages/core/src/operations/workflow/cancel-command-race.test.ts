// @archon-test-isolated
/**
 * A command a run starts while it is being cancelled cannot outlive a released checkout: cancel
 * only asks the run's executor to stop. The run and its running descendants stay `running`, so
 * admission keeps counting them, until each executor has ended what its nodes left and records
 * the cancel itself (`withOwnRun`).
 */
import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { createWorkflowOperations } from '../workflow-operations';
import {
  isolationStore,
  isRunOwnedByThisProcess,
  probeRunOwner,
  noOwnerAnswers,
} from './test-harness';
import { startRunLiveOwner, runLiveOwnerPath } from '../../services/run-live-owner';

const trackTempRoot = trackTempRoots();
const posix = process.platform === 'win32' ? test.skip : test;

for (const ownerKind of ['local', 'root', 'remote-root'] as const) {
  posix(`${ownerKind} cancellation leaves the tree running until its executors stop`, async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-cancel-race-')));
    const store = await createFileWorkflowStore({ root: join(dir, 'store') });
    async function running(name: string, parentId?: string) {
      const run = await store.createWorkflowRun({
        workflow_name: name,
        user_message: '',
        working_path: join(dir, name),
        ...(parentId ? { parent_run_id: parentId } : {}),
      });
      await store.claimPendingWorkflowRun(run.id);
      return run;
    }
    const root = await running('root');
    const parent = ownerKind === 'local' ? root : await running('parent', root.id);
    const child = await running('child', parent.id);
    const grandchild = await running('grandchild', child.id);
    const listener =
      ownerKind === 'remote-root' ? createServer(socket => socket.destroy()) : undefined;
    if (listener)
      await new Promise<void>(resolve => listener.listen(runLiveOwnerPath(root.id), resolve));
    const owner = listener
      ? { close: () => new Promise<void>(resolve => listener.close(() => resolve())) }
      : await startRunLiveOwner(root.id);
    const operations = createWorkflowOperations({
      getUserRole: async () => undefined,
      store,
      hostStore: { isolation: isolationStore },
      requestDetachedRunStop: noOwnerAnswers,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimContainerEnv: async () => {},
      reclaimRunWorktree: async () => ({ warnings: [] }),
    });
    try {
      const result = await operations.cancelWorkflow(parent.id, { kind: 'operator' });

      expect(result).toMatchObject({ kind: 'stopping', cascadeFailures: 0 });
      for (const run of [parent, child, grandchild]) {
        const now = await store.getWorkflowRun(run.id);
        expect(now?.status).toBe('running');
        expect(now && runStopRequest(now)).toMatchObject({ reason: 'operator' });
        const events = await store.listWorkflowEvents(run.id);
        expect(events.some(event => event.event_type === 'workflow_cancelled')).toBe(false);
      }
    } finally {
      await owner.close();
    }
  });
}
