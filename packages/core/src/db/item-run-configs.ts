/**
 * The run config an item carries (`remote_agent_item_run_configs`): one row per item, sealed as
 * a run's `metadata.run_config` is. Recording again replaces the row. A run keeps the config it
 * started with; only a later start reads the row.
 */
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import {
  itemRunConfigSchema,
  type ItemRunConfig,
  type ItemRunConfigDegraded,
} from '@archon/workflows/schemas/item-run-config';
import type { WorkflowRunConfigMetadata } from '@archon/workflows/schemas/run-config';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { ACT_COLUMNS, actColumns, actRead, type ActColumns } from './item-act';
import { getDatabase, pool } from './connection';
import { ensureItemInProject, getItem } from './items';
import type { TransactionQuery } from './resource-slots';
import { getLog } from './workflow-run-shared';

interface RunConfigRow extends ActColumns {
  item_id: string;
  run_config: unknown;
}

/** SQLite returns a JSON column as text, PostgreSQL as the parsed value. */
function jsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * A binary from before `by_proof` upserts the row and leaves the previous `by_proof`, so
 * while it shares the database its `--as` config can read as proved by a token. The proof is
 * attribution and never authorizes.
 */
function runConfigRead(row: RunConfigRow): ItemRunConfig | ItemRunConfigDegraded {
  const parsed = itemRunConfigSchema.safeParse({
    config: jsonColumn(row.run_config),
    ...actRead(row),
  });
  if (parsed.success) return parsed.data;
  getLog().error({ itemId: row.item_id }, 'item_run_config_unreadable');
  return { type: 'degraded', reason: 'run_config_unreadable', itemId: row.item_id };
}

async function readRunConfig(
  query: TransactionQuery,
  itemId: string
): Promise<ItemRunConfig | ItemRunConfigDegraded | null> {
  const result = await query<RunConfigRow>(
    'SELECT * FROM remote_agent_item_run_configs WHERE item_id = $1',
    [itemId]
  );
  const row = result.rows[0];
  return row ? runConfigRead(row) : null;
}

export function getItemRunConfig(
  itemId: string
): Promise<ItemRunConfig | ItemRunConfigDegraded | null> {
  return readRunConfig(pool.query, itemId);
}

/** A start records its config before its run writes the item, so the item is written on first use. */
export async function recordItemRunConfigs(
  input: {
    items: readonly { projectKey: string; key: string }[];
    config: WorkflowRunConfigMetadata;
  } & ItemAct
): Promise<{ item: WorkflowItem; record: ItemRunConfig }[]> {
  const itemIds = await getDatabase().withTransaction(async query => {
    const ids: string[] = [];
    for (const { projectKey, key } of input.items) {
      const itemId = await ensureItemInProject(query, projectKey, key);
      await query(
        `INSERT INTO remote_agent_item_run_configs (item_id, run_config, ${ACT_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (item_id) DO UPDATE SET run_config = excluded.run_config,
           by_declared = excluded.by_declared, by_user_id = excluded.by_user_id,
           by_proof = excluded.by_proof, via = excluded.via, from_run_id = excluded.from_run_id,
           from_node_path = excluded.from_node_path, created_at = excluded.created_at`,
        [itemId, JSON.stringify(input.config), ...actColumns(input)]
      );
      ids.push(itemId);
    }
    return ids;
  });
  const recorded: { item: WorkflowItem; record: ItemRunConfig }[] = [];
  for (const [index, itemId] of itemIds.entries()) {
    const [item, record] = await Promise.all([getItem(itemId), getItemRunConfig(itemId)]);
    if (item === null || record === null || 'type' in record)
      throw new Error(
        `The run config of item '${input.items[index]?.key ?? itemId}' was written but does not read back`
      );
    recorded.push({ item, record });
  }
  return recorded;
}
