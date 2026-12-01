/**
 * Conformance for a child run's item on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: a run cannot record an item beside a parent, whether the item comes
 * from `item_key` or from a prepared start. A child run belongs to its root run's item, so
 * the store refuses the combination instead of writing a child every read resolves
 * elsewhere (#6451).
 */
import { expect, test } from 'bun:test';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';

const REFUSAL = /cannot have both a parent run and an item/;

export function describeSqlChildItemRefusalConformance(
  makeHarness: () => Promise<WorkflowStoreHarness>
): void {
  test('a run with a parent run and an item key is refused', async () => {
    const harness = await makeHarness();
    try {
      const parent = await harness.store.createWorkflowRun({
        workflow_name: 'parent',
        user_message: '',
      });
      await expect(
        harness.store.createWorkflowRun({
          workflow_name: 'child',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: 'child',
          parent_run_id: parent.id,
        })
      ).rejects.toThrow(REFUSAL);
    } finally {
      await harness.close();
    }
  });

  test('a prepared insert with a parent run and an item is refused', async () => {
    const harness = await makeHarness();
    try {
      const parent = await harness.store.createWorkflowRun({
        workflow_name: 'parent',
        user_message: '',
      });
      const { getDatabase } = await import('./connection');
      const { insertWorkflowRun } = await import('./workflows');
      await expect(
        getDatabase().withTransaction(query =>
          insertWorkflowRun(
            query,
            {
              workflow_name: 'child',
              user_message: '',
              codebase_id: CONFORMANCE_CODEBASE_ID,
              parent_run_id: parent.id,
            },
            { itemId: 'child-item' }
          )
        )
      ).rejects.toThrow(REFUSAL);
    } finally {
      await harness.close();
    }
  });
}
