/**
 * Item naming in the joined run reads, on both SQL stores: a run carries the key of the item
 * its own `item_id` names, and that item's title once one is recorded; a run on no item,
 * including a `workflow:` sub-run of a run on one, carries neither. Called from each backend's conformance test with its harness factory,
 * after `makeSqlConformanceHarness` has routed the store to that backend's database.
 * The attention rows also name why a binding started a run, from its start receipt.
 */
import { expect, test } from 'bun:test';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { IDatabase } from './adapters/types';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';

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

      const untitled = (await store.listWorkflowRuns()).runs;
      expect(untitled.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: null,
      });

      await store.recordItemTitle({
        projectKey: 'acme/web',
        key: 'acme/web#7',
        title: '#7 Version history',
      });
      const listed = (await store.listWorkflowRuns()).runs;
      expect(listed.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: '#7 Version history',
      });
      expect(listed.find(run => run.id === child.id)).toMatchObject({
        item_key: null,
        item_title: null,
      });

      // The paused-run read the attention queue uses joins the item the same way.
      for (const id of [onItem.id, child.id]) {
        await db.query(
          "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
          [JSON.stringify({ approval: { nodeId: 'review', message: 'Approve?' } }), id]
        );
      }
      const { listAttentionQueueRows } = await import('./workflow-run-lists');
      const paused = splitAttentionRead(await listAttentionQueueRows()).values;
      expect(paused.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: '#7 Version history',
      });
      expect(paused.find(run => run.id === child.id)).toMatchObject({
        item_key: null,
        item_title: null,
      });
    } finally {
      await harness.close();
    }
  });

  test('the attention rows name the binding and cause that started a run', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const receiptId = '00000000-0000-4000-8000-000000000001';
      await db.query(
        `INSERT INTO remote_agent_start_receipts
           (id, source_instance_id, content_digest, received_at, source_actor, outcome)
         VALUES ($1, 'after-plan', 'digest', $2, $3, 'matched')`,
        [
          receiptId,
          new Date().toISOString(),
          JSON.stringify({ source: RUN_ENDED_SOURCE_ACTOR, id: 'run-before' }),
        ]
      );
      const run = await store.createWorkflowRun({ workflow_name: 'review', user_message: '' });
      await db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
        [
          JSON.stringify({
            resource_start: { receiptId, bindingId: 'after-plan' },
            approval: { nodeId: 'review', message: 'Approve?' },
          }),
          run.id,
        ]
      );
      const { listAttentionQueueRows } = await import('./workflow-run-lists');
      const paused = splitAttentionRead(await listAttentionQueueRows()).values;
      expect(paused.find(row => row.id === run.id)?.start_origin).toEqual({
        bindingId: 'after-plan',
        cause: { kind: 'run_ended', runId: 'run-before', sourceInstanceId: 'after-plan' },
      });
    } finally {
      await harness.close();
    }
  });
}
