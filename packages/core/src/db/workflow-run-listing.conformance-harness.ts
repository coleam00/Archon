/**
 * Item naming in the joined run reads, on both SQL stores: a run carries the key of the item
 * its own `item_id` names, and a run on no item, including a `workflow:` sub-run of a run on
 * one, carries none. Called from each backend's conformance test with its harness factory,
 * after `makeSqlConformanceHarness` has routed the store to that backend's database.
 */
import { expect, test } from 'bun:test';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { IDatabase } from './adapters/types';

export function describeRunItemListingConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  test("joined run reads name a run's own item, and a sub-run of it names none", async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const inserted = await db.query<{ id: string }>(
        "INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', 'acme/web#7') RETURNING id"
      );
      const itemId = inserted.rows[0]?.id ?? '';
      const onItem = await store.createWorkflowRun({ workflow_name: 'review', user_message: '' });
      const child = await store.createWorkflowRun({
        workflow_name: 'assist',
        user_message: '',
        parent_run_id: onItem.id,
      });
      await db.query('UPDATE remote_agent_workflow_runs SET item_id = $1 WHERE id = $2', [
        itemId,
        onItem.id,
      ]);

      const listed = (await store.listWorkflowRuns()).runs;
      expect(listed.find(run => run.id === onItem.id)?.item_key).toBe('acme/web#7');
      expect(listed.find(run => run.id === child.id)?.item_key).toBeNull();

      // The paused-run read the attention queue uses joins the item the same way.
      for (const id of [onItem.id, child.id]) {
        await db.query(
          "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
          [JSON.stringify({ approval: { nodeId: 'review', message: 'Approve?' } }), id]
        );
      }
      const { listAttentionQueueRows } = await import('./workflow-run-lists');
      const paused = splitAttentionRead(await listAttentionQueueRows()).values;
      expect(paused.find(run => run.id === onItem.id)?.item_key).toBe('acme/web#7');
      expect(paused.find(run => run.id === child.id)?.item_key).toBeNull();
    } finally {
      await harness.close();
    }
  });
}
