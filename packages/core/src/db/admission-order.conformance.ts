/**
 * The order the SQL stores give their refusals in (`decideStart`), run by the SQLite and
 * PostgreSQL integration tests. The run limit comes last at every admission point: it clears by
 * itself, and a start blocked by more than one thing reports what it would still wait for once
 * the limit had room. The file store has no run limit; what it shares of the order is in the
 * store conformance (`store-conformance/checkout.ts`).
 */
import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONFORMANCE_CODEBASE_ID,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';

export function describeSqlAdmissionOrderConformance(
  makeHarness: () => Promise<WorkflowStoreHarness>
): void {
  test('a held checkout is reported before a full run limit by the claim, the slot step and the resume', async () => {
    const harness = await makeHarness();
    const { store } = harness;
    const path = '/checkout/limit-order';
    const create = () =>
      store.createWorkflowRun({
        workflow_name: 'order',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        working_path: path,
      });
    try {
      // Points the store at a config home of its own, which the limit is then written to.
      await harness.setResourceCapacity('order', 5);
      const setRunLimit = (runs: number) =>
        writeFile(
          join(process.env.ARCHON_HOME ?? '', 'config.yaml'),
          JSON.stringify({ concurrency: { runs } })
        );
      const failed = await create();
      await store.claimPendingWorkflowRun(failed.id);
      await store.failWorkflowRun(failed.id, 'failed');
      const holder = await create();
      await store.claimPendingWorkflowRun(holder.id);
      const [claimed, slotted] = [await create(), await create()];
      const admissions = () => [
        store.claimPendingWorkflowRun(claimed.id),
        store.admitPendingRun({
          resource: 'order',
          capacity: 5,
          launch: {
            version: 2,
            run: {
              id: slotted.id,
              workflow_name: 'order',
              codebase_id: CONFORMANCE_CODEBASE_ID,
              user_message: '',
              metadata: {},
            },
            execution: { cwd: path, conversationId: 'order', isolation: { kind: 'in-place' } },
          },
        }),
        store.resumeWorkflowRun(failed.id),
      ];
      const refusals = async () =>
        (await Promise.allSettled(admissions())).map(result =>
          result.status === 'rejected' ? (result.reason as Error).name : result.value?.id
        );
      await setRunLimit(1);
      expect(await refusals()).toEqual(['CheckoutHeldError', holder.id, 'ResumeCheckoutHeldError']);
      await setRunLimit(9);
      expect(await refusals()).toEqual(['CheckoutHeldError', holder.id, 'ResumeCheckoutHeldError']);
    } finally {
      await harness.close();
    }
  });

  test("a full resource is reported before a full run limit by a failed run's resume", async () => {
    const harness = await makeHarness();
    const { store } = harness;
    const launch = (id: string) => ({
      version: 2 as const,
      run: {
        id,
        workflow_name: 'order',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        user_message: '',
        metadata: {},
      },
      execution: {
        cwd: `/checkout/${id}`,
        conversationId: id,
        isolation: { kind: 'in-place' as const },
      },
    });
    // Each run takes the one slot through its own hand start, in a checkout of its own.
    const start = async () => {
      const run = await store.createWorkflowRun({
        workflow_name: 'order',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      await store.admitPendingRun({ resource: 'busy', capacity: 1, launch: launch(run.id) });
      await store.claimPendingWorkflowRun(run.id, `/checkout/${run.id}`);
      return run;
    };
    try {
      await harness.setResourceCapacity('busy', 1);
      const failed = await start();
      await store.failWorkflowRun(failed.id, 'failed');
      await start();
      await writeFile(
        join(process.env.ARCHON_HOME ?? '', 'config.yaml'),
        JSON.stringify({ concurrency: { runs: 1 } })
      );
      const refusal = await store.resumeWorkflowRun(failed.id).then(
        () => 'resumed',
        (error: Error) => error.name
      );
      expect(refusal).toBe('WorkflowResourceBusyError');
    } finally {
      await harness.close();
    }
  });
}
