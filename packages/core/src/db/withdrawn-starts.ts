/**
 * The withdrawn starts on an item, as the item read lists them: those an operator withdrew
 * before they were prepared, which only their binding records, and those withdrawn from the
 * queue, which their request records. A queued start its drain sent back to preparation is
 * neither: that request is detached from its receipt.
 */
import type { WithdrawnItemStart } from '@archon/workflows/resource-start-store';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { getDatabase } from './connection';
import { heldIntent } from './install-hold';
import { storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';

interface WithdrawnRow {
  receipt_id: string;
  binding_id: string;
  received_at: string | Date;
}

/** Exported for the index test. */
export const withdrawnBindingsSql = `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, b.intent, r.received_at
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.withdrawn_at IS NOT NULL AND COALESCE(b.item_key, r.item_key) = $1`;

/**
 * The withdrawn starts on `item`, oldest first. An unprepared start names only a key, so its
 * checkout says which project it was in (`projectKeyOf`, null when it has none), as for a held one.
 */
export async function listWithdrawnItemStarts(
  item: Pick<WorkflowItem, 'id' | 'projectKey' | 'key'>,
  projectKeyOf: (cwd: string) => Promise<string | null>
): Promise<WithdrawnItemStart[]> {
  const db = getDatabase();
  const unprepared = await db.query<WithdrawnRow & { intent: unknown }>(withdrawnBindingsSql, [
    item.key,
  ]);
  const queued = await db.query<WithdrawnRow & { launch: unknown }>(
    `SELECT CAST(q.receipt_id AS TEXT) AS receipt_id, q.binding_id, q.launch, r.received_at
       FROM remote_agent_resource_start_requests q
       JOIN remote_agent_start_receipts r ON r.id = q.receipt_id
      WHERE q.item_id = $1 AND q.status = 'withdrawn'`,
    [item.id]
  );
  const listed = (row: WithdrawnRow, workflow: string | null): WithdrawnItemStart => ({
    receiptId: row.receipt_id,
    bindingId: row.binding_id,
    workflow,
    receivedAt: toIsoTimestamp(row.received_at),
  });
  const withdrawn = queued.rows.map(row => listed(row, storedWorkflowName(row.launch)));
  for (const row of unprepared.rows) {
    const intent = heldIntent(row.intent);
    if (intent !== null && (await projectKeyOf(intent.cwd)) === item.projectKey)
      withdrawn.push(listed(row, intent.workflow));
  }
  return withdrawn.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
}
