/**
 * An item's change (`remote_agent_item_changes`): the forge's identity of the change
 * proposed for the item, such as a pull request URL, one row per item. Recording again
 * replaces the row, so a new pull request on the item takes the old one's place. The engine
 * never parses it; a run's end hands it to the forge to read the change's merge.
 */
import {
  itemChangeSchema,
  type ItemChange,
  type ItemChangeDegraded,
  type ItemChangeReport,
} from '@archon/workflows/schemas/item-change';
import { getDatabase, pool } from './connection';
import { ensureItemInProject } from './items';
import type { TransactionQuery } from './resource-slots';
import { toHydratedTimestamp } from './timestamps';
import { getLog } from './workflow-run-shared';

interface ChangeRow {
  item_id: string;
  change: string;
  from_run_id: string | null;
  from_node_path: string | null;
  recorded_at: string | Date;
}

function changeRead(row: ChangeRow): ItemChange | ItemChangeDegraded {
  const time = toHydratedTimestamp(row.recorded_at);
  const parsed = itemChangeSchema.safeParse({
    change: row.change,
    recordedAt: Number.isNaN(time.getTime()) ? String(row.recorded_at) : time.toISOString(),
    fromRun:
      row.from_run_id === null
        ? null
        : { runId: row.from_run_id, nodePath: row.from_node_path ?? '' },
  });
  if (parsed.success) return parsed.data;
  getLog().error({ itemId: row.item_id }, 'item_change_unreadable');
  return { type: 'degraded', reason: 'change_unreadable', itemId: row.item_id };
}

async function readChange(
  query: TransactionQuery,
  itemId: string
): Promise<ItemChange | ItemChangeDegraded | null> {
  const result = await query<ChangeRow>(
    'SELECT * FROM remote_agent_item_changes WHERE item_id = $1',
    [itemId]
  );
  const row = result.rows[0];
  return row ? changeRead(row) : null;
}

export function getItemChange(itemId: string): Promise<ItemChange | ItemChangeDegraded | null> {
  return readChange(pool.query, itemId);
}

export async function recordItemChange(input: ItemChangeReport): Promise<ItemChange> {
  return getDatabase().withTransaction(async query => {
    const itemId = await ensureItemInProject(query, input.projectKey, input.key);
    await query(
      `INSERT INTO remote_agent_item_changes
         (item_id, change, from_run_id, from_node_path, recorded_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (item_id) DO UPDATE SET change = excluded.change,
         from_run_id = excluded.from_run_id, from_node_path = excluded.from_node_path,
         recorded_at = excluded.recorded_at`,
      [
        itemId,
        input.change,
        input.fromRun?.runId ?? null,
        input.fromRun?.nodePath ?? null,
        new Date().toISOString(),
      ]
    );
    const change = await readChange(query, itemId);
    if (change === null || 'type' in change)
      throw new Error(`The change of item '${input.key}' was written but does not read back`);
    return change;
  });
}
