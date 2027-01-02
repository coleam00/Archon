/**
 * An item's change (`remote_agent_item_changes`): the forge's identity of the change
 * proposed for the item, such as a pull request URL, one row per item. Recording again
 * replaces the row, so a new pull request on the item takes the old one's place. The engine
 * never parses it; a run's end, and a host's pass (`duePullRequests` says for which items), hand
 * it to the forge to read the change's merge. With the item's recorded merge it is also the
 * item's pull request, which the reads of runs and items show (`listItemPullRequests`).
 */
import {
  itemChangeSchema,
  type ItemChange,
  type ItemChangeDegraded,
  type ItemChangeReport,
} from '@archon/workflows/schemas/item-change';
import type { ItemPullRequest } from '@archon/workflows/schemas/item-pull-request';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { getDatabase, pool } from './connection';
import { ensureItemInProject, ITEM_COLUMNS, itemOf, type ItemRow } from './items';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { toIsoTimestamp } from './timestamps';
import { getLog } from './workflow-run-shared';

/**
 * The number of change row `c`, null once it belongs to another change: an older binary on the
 * same database replaces `change` and leaves `number` and `number_of` as they were.
 */
const CHANGE_NUMBER = 'CASE WHEN c.number_of = c.change THEN c.number END';

/**
 * SQL true when the current pull request of the item `itemSql` names is merged: a merge of its
 * recorded change was reported, compared as exact text, be it the item's first merge or a later
 * one (`noteChangeMerged`); or it has no recorded change and a merge on record. An item with a
 * merge and a newer change still open is not. `c` and `m` are used inside, so `itemSql` may not
 * use them.
 */
export function currentChangeMerged(itemSql: string): string {
  return `COALESCE(
    (SELECT CASE WHEN c.merged_change = c.change OR c.change =
                   (SELECT m.change FROM remote_agent_item_merges m WHERE m.item_id = c.item_id)
                 THEN TRUE ELSE FALSE END
       FROM remote_agent_item_changes c WHERE c.item_id = ${itemSql}),
    EXISTS (SELECT 1 FROM remote_agent_item_merges m WHERE m.item_id = ${itemSql}))`;
}

interface ChangeRow {
  item_id: string;
  change: string;
  change_number: number | null;
  from_run_id: string | null;
  from_node_path: string | null;
  recorded_at: string | Date;
}

function changeRead(row: ChangeRow): ItemChange | ItemChangeDegraded {
  const parsed = itemChangeSchema.safeParse({
    change: row.change,
    number: row.change_number,
    recordedAt: toIsoTimestamp(row.recorded_at),
    fromRun:
      row.from_run_id === null
        ? null
        : { runId: row.from_run_id, nodePath: row.from_node_path ?? '' },
  });
  if (parsed.success) return parsed.data;
  getLog().error({ itemId: row.item_id }, 'item_change_unreadable');
  return { type: 'degraded', reason: 'change_unreadable', itemId: row.item_id };
}

export async function readChange(
  query: TransactionQuery,
  itemId: string
): Promise<ItemChange | ItemChangeDegraded | null> {
  const result = await query<ChangeRow>(
    `SELECT c.*, ${CHANGE_NUMBER} AS change_number
       FROM remote_agent_item_changes c WHERE c.item_id = $1`,
    [itemId]
  );
  const row = result.rows[0];
  return row ? changeRead(row) : null;
}

/** The items one of `changes` is the recorded change of. */
export async function itemsOfChange(
  query: TransactionQuery,
  changes: readonly string[]
): Promise<WorkflowItem[]> {
  const params: unknown[] = [];
  const found = await query<ItemRow>(
    `SELECT ${ITEM_COLUMNS}
       FROM remote_agent_item_changes c JOIN remote_agent_items i ON i.id = c.item_id
      WHERE c.change IN (${sqlInList(params, changes)})
      ORDER BY i.project_key, i.key`,
    params
  );
  return found.rows.map(itemOf);
}

export function getItemChange(itemId: string): Promise<ItemChange | ItemChangeDegraded | null> {
  return readChange(pool.query, itemId);
}

/**
 * The pull request of each of `itemIds` that has one on record: its recorded change, or, without
 * one, the change its merge names, and whether that change merged (`currentChangeMerged`). Read in
 * one query for any number of items.
 */
export async function listItemPullRequests(
  itemIds: readonly string[]
): Promise<ReadonlyMap<string, ItemPullRequest>> {
  if (itemIds.length === 0) return new Map();
  const params: unknown[] = [];
  const { rows } = await pool.query<{
    item_id: string;
    url: string;
    change_number: number | null;
    merged: boolean | number | null;
  }>(
    `SELECT i.id AS item_id, COALESCE(c.change, m.change) AS url,
            ${CHANGE_NUMBER} AS change_number,
            ${currentChangeMerged('i.id')} AS merged
       FROM remote_agent_items i
       LEFT JOIN remote_agent_item_changes c ON c.item_id = i.id
       LEFT JOIN remote_agent_item_merges m ON m.item_id = i.id
      WHERE i.id IN (${sqlInList(params, itemIds)})
        AND COALESCE(c.change, m.change) IS NOT NULL`,
    params
  );
  return new Map(
    rows.map(({ item_id, url, change_number, merged }) => [
      item_id,
      { url, number: change_number, merged: Boolean(merged) },
    ])
  );
}

/**
 * Note that `change` merged when it is the item's current change. The item's merge row keeps its
 * first merge, so without this a later pull request on the item would never read as merged.
 */
export async function noteChangeMerged(
  query: TransactionQuery,
  itemId: string,
  change: string
): Promise<void> {
  await query(
    'UPDATE remote_agent_item_changes SET merged_change = change WHERE item_id = $1 AND change = $2',
    [itemId, change]
  );
}

export async function recordItemChange(input: ItemChangeReport): Promise<ItemChange> {
  return getDatabase().withTransaction(async query => {
    const itemId = await ensureItemInProject(query, input.projectKey, input.key);
    await query(
      `INSERT INTO remote_agent_item_changes
         (item_id, change, number, number_of, from_run_id, from_node_path, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (item_id) DO UPDATE SET change = excluded.change,
         number = excluded.number, number_of = excluded.number_of,
         from_run_id = excluded.from_run_id, from_node_path = excluded.from_node_path,
         recorded_at = excluded.recorded_at`,
      [
        itemId,
        input.change,
        input.number,
        input.number === null ? null : input.change,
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
