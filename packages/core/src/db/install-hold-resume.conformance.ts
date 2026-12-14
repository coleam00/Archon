import { expect, test } from 'bun:test';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import { StartHeldError } from '@archon/workflows/store';

/**
 * The install hold and a resume, on each SQL dialect: a failed top-level run starts its work
 * again only after the lift; a paused run and a child are never held, on the resume or on the
 * slot a child takes.
 */
export function describeInstallHoldResumeConformance(
  makeHarness: () => Promise<WorkflowStoreHarness>
): void {
  const withStore = async (body: (store: WorkflowStoreHarness['store']) => Promise<void>) => {
    const harness = await makeHarness();
    try {
      await body(harness.store);
    } finally {
      await harness.store.liftHold({ scope: 'install' }).catch(() => undefined);
      await harness.close();
    }
  };
  const running = async (store: WorkflowStoreHarness['store'], parent_run_id?: string) => {
    const run = await store.createWorkflowRun({
      workflow_name: 'held-resume',
      user_message: '',
      ...(parent_run_id === undefined ? {} : { parent_run_id }),
    });
    await store.claimPendingWorkflowRun(run.id);
    return run;
  };

  test('under the install hold a failed run is not resumed, stays failed, and resumes after the lift', async () => {
    await withStore(async store => {
      const failed = await running(store);
      await store.failWorkflowRun(failed.id, 'boom');
      const { hold } = await store.setHold({
        target: { scope: 'install' },
        setBy: 'operator',
        reason: null,
      });
      const refused = await store.resumeWorkflowRun(failed.id).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(StartHeldError);
      expect((refused as StartHeldError).holds).toEqual([hold]);
      expect((await store.getWorkflowRun(failed.id))?.status).toBe('failed');
      await store.liftHold({ scope: 'install' });
      expect((await store.resumeWorkflowRun(failed.id)).status).toBe('running');
    });
  });

  test('under the install hold a paused run and a failed child resume', async () => {
    await withStore(async store => {
      const paused = await running(store);
      await store.pauseWorkflowRun(paused.id, {
        nodeId: 'review',
        message: 'Choose',
        type: 'approval',
        pauseId: 'first',
      });
      const parent = await running(store);
      const child = await running(store, parent.id);
      await store.failWorkflowRun(child.id, 'boom');
      await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
      expect((await store.resumeWorkflowRun(paused.id)).status).toBe('running');
      expect((await store.resumeWorkflowRun(child.id)).status).toBe('running');
    });
  });

  test('under the install hold a child of a running parent takes its resource slot', async () => {
    await withStore(async store => {
      const parent = await running(store);
      const child = await store.createWorkflowRun({
        workflow_name: 'held-resume',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: parent.id,
      });
      await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
      const blocker = await store.admitPendingRun({
        resource: 'held-resume',
        capacity: 1,
        launch: {
          version: 2,
          run: {
            id: child.id,
            workflow_name: 'held-resume',
            codebase_id: CONFORMANCE_CODEBASE_ID,
            user_message: '',
            metadata: {},
          },
          execution: {
            cwd: `/tmp/held-resume/${child.id}`,
            conversationId: CONFORMANCE_CONVERSATION_ID,
            isolation: { kind: 'in-place' },
          },
        },
      });
      expect(blocker).toBeNull();
      expect(await store.getResourceStartRequest(child.id)).toMatchObject({ status: 'admitted' });
    });
  });
}
