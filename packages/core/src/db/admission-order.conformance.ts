/**
 * The order the SQL stores give their refusals in, run by the SQLite and PostgreSQL integration
 * tests. The run limit clears by itself and often frees the checkout too, so it answers before
 * a held checkout at the claim and the resume. The file store has no run limit; what it shares
 * of the order is in the store conformance (`store-conformance/checkout.ts`).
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
  test('a full run limit is reported before a held checkout by claim and resume, and after it by the slot step', async () => {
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
      // The slot step waits for either, and reports the checkout's holder first.
      expect(await refusals()).toEqual(['RunLimitError', holder.id, 'RunLimitError']);
      await setRunLimit(9);
      expect(await refusals()).toEqual(['CheckoutHeldError', holder.id, 'ResumeCheckoutHeldError']);
    } finally {
      await harness.close();
    }
  });
}
