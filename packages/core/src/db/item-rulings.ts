/**
 * Rulings on an item (`remote_agent_item_rulings`): append-only facts. A row is a ruling or
 * the withdrawal of one; no row is ever updated, and nothing here reads a ruling's text
 * beyond returning it.
 */
import {
  ItemRulingNotFoundError,
  ItemRulingWithdrawnError,
  itemRulingSchema,
  type ItemRuling,
  type ItemRulingRead,
  type ItemRulingWritten,
} from '@archon/workflows/schemas/item-ruling';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import { getDatabase, pool } from './connection';
import { ACT_COLUMNS, actColumns, actRead, type ActColumns } from './item-act';
import { ensureItemInProject } from './items';
import type { TransactionQuery } from './resource-slots';
import { getLog } from './workflow-run-shared';

interface RulingRow extends ActColumns {
  id: string;
  text: string | null;
  w_id: string | null;
  w_by_declared: string | null;
  w_by_user_id: string | null;
  w_by_proof: string | null;
  w_via: string | null;
  w_from_run_id: string | null;
  w_from_node_path: string | null;
  w_created_at: string | Date | null;
}

function rulingRead(row: RulingRow): ItemRulingRead {
  const parsed = itemRulingSchema.safeParse({
    kind: 'ruling',
    id: row.id,
    text: row.text,
    ...actRead(row),
    withdrawn:
      row.w_id === null
        ? null
        : actRead({
            by_declared: row.w_by_declared,
            by_user_id: row.w_by_user_id,
            by_proof: row.w_by_proof,
            // NOT NULL in the schema; a missing value fails the parse below.
            via: row.w_via ?? '',
            from_run_id: row.w_from_run_id,
            from_node_path: row.w_from_node_path,
            created_at: row.w_created_at ?? '',
          }),
  });
  if (parsed.success) return parsed.data;
  // The parse error can quote the stored text.
  getLog().error({ rulingId: row.id }, 'item_ruling_unreadable');
  return { type: 'degraded', reason: 'ruling_unreadable', rulingId: row.id };
}

const RULINGS_SELECT = `SELECT r.*, w.id AS w_id, w.by_declared AS w_by_declared,
    w.by_user_id AS w_by_user_id, w.by_proof AS w_by_proof, w.via AS w_via, w.from_run_id AS w_from_run_id,
    w.from_node_path AS w_from_node_path, w.created_at AS w_created_at
  FROM remote_agent_item_rulings r
  LEFT JOIN remote_agent_item_rulings w ON w.withdraws = r.id
  WHERE r.withdraws IS NULL`;

export async function listItemRulings(itemId: string): Promise<ItemRulingRead[]> {
  return readItemRulingsIn(pool.query, itemId);
}

/** Inside a transaction: the item's rulings, withdrawn ones included, in recording order. */
export async function readItemRulingsIn(
  query: TransactionQuery,
  itemId: string
): Promise<ItemRulingRead[]> {
  const result = await query<RulingRow>(`${RULINGS_SELECT} AND r.item_id = $1 ORDER BY r.seq`, [
    itemId,
  ]);
  return result.rows.map(rulingRead);
}

async function readRuling(query: TransactionQuery, rulingId: string): Promise<ItemRuling> {
  const result = await query<RulingRow>(`${RULINGS_SELECT} AND r.id = $1`, [rulingId]);
  const row = result.rows[0];
  if (!row) throw new ItemRulingNotFoundError(rulingId);
  const read = rulingRead(row);
  if ('type' in read) throw new Error(`Ruling '${rulingId}' was written but does not read back`);
  return read;
}

const INSERT_COLUMNS = `item_id, withdraws, text, ${ACT_COLUMNS}`;

export async function recordItemRuling(
  input: { projectKey: string; key: string; text: string } & ItemAct
): Promise<ItemRulingWritten> {
  if (input.text.trim() === '') throw new Error('A ruling needs text.');
  return getDatabase().withTransaction(async query => {
    const itemId = await ensureItemInProject(query, input.projectKey, input.key);
    const inserted = await query<{ id: string }>(
      `INSERT INTO remote_agent_item_rulings (${INSERT_COLUMNS})
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [itemId, input.text, ...actColumns(input)]
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error('The ruling was not written');
    return {
      ruling: await readRuling(query, id),
      item: { id: itemId, projectKey: input.projectKey, key: input.key },
    };
  });
}

export async function withdrawItemRuling(
  input: { rulingId: string } & ItemAct
): Promise<ItemRulingWritten> {
  return getDatabase().withTransaction(async query => {
    const found = await query<{
      item_id: string;
      withdraws: string | null;
      project_key: string;
      key: string;
    }>(
      `SELECT r.item_id, r.withdraws, i.project_key, i.key FROM remote_agent_item_rulings r
       JOIN remote_agent_items i ON i.id = r.item_id WHERE r.id = $1`,
      [input.rulingId]
    );
    const ruling = found.rows[0];
    if (!ruling || ruling.withdraws !== null) throw new ItemRulingNotFoundError(input.rulingId);
    // UNIQUE(withdraws) decides a race between two withdrawals: the loser inserts nothing.
    const inserted = await query(
      `INSERT INTO remote_agent_item_rulings (${INSERT_COLUMNS})
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (withdraws) DO NOTHING`,
      [ruling.item_id, input.rulingId, ...actColumns(input)]
    );
    if (inserted.rowCount === 0) throw new ItemRulingWithdrawnError(input.rulingId);
    return {
      ruling: await readRuling(query, input.rulingId),
      item: { id: ruling.item_id, projectKey: ruling.project_key, key: ruling.key },
    };
  });
}
