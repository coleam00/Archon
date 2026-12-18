/**
 * Item priority (`remote_agent_item_priorities`): a row means the item has its own priority,
 * and every item `part_of` it through active links, at any depth, has it too. This module
 * owns the rule and the queue order it gives: every query that orders or compares queued
 * start requests ranks them through `queueRankSql`, so the drain, a new start's place and
 * every report of what is ahead agree. `queue_position` on the requests is never rewritten,
 * so an older binary sharing the database still admits in its own order.
 */
import type { ItemPriority, ItemPriorityTarget } from '@archon/workflows/schemas/item-priority';
import { getDatabase, getDatabaseType, pool } from './connection';
import { ensureItemInProject } from './items';
import type { TransactionQuery } from './resource-slots';

/**
 * `name(item_id, source_id)`: each item `seed` selects (one `item_id` column), paired with
 * itself, and every item `part_of` it through active links, at any depth, paired with it. The
 * one walk of what an item inherits from the items it is part of: priority and holds both
 * read it. For a `WITH RECURSIVE` clause. Links are operator data and may form a cycle;
 * `UNION` ends the recursion there, since the pairs are finite.
 */
export function partOfClosureCte(name: string, seed: string): string {
  return `${name}(item_id, source_id) AS (
  SELECT item_id, item_id FROM (${seed}) seed
  UNION
  SELECT l.from_item_id, p.source_id FROM remote_agent_item_links l
    JOIN ${name} p ON l.to_item_id = p.item_id
   WHERE l.kind = 'part_of' AND l.ended_at IS NULL)`;
}

/** `prio(item_id, source_id)`: every item with priority and each item whose own row gives it. */
export const PRIORITY_ITEMS_CTE = partOfClosureCte(
  'prio',
  'SELECT item_id FROM remote_agent_item_priorities'
);

/** A queued request's rank under `PRIORITY_ITEMS_CTE`: 0 on an item with priority, else 1. */
export function queueRankSql(alias: string): string {
  return `(CASE WHEN ${alias}.item_id IN (SELECT item_id FROM prio) THEN 0 ELSE 1 END)`;
}

/** The queue order of requests aliased `alias`: rank, then first in, first out. */
export function queueOrderSql(alias: string): string {
  return `${queueRankSql(alias)}, ${alias}.queue_position`;
}

/** Request `a` is ahead of request `b` in queue order. */
export function queuedAheadSql(a: string, b: string): string {
  return `(${queueRankSql(a)} < ${queueRankSql(b)} OR (${queueRankSql(a)} = ${queueRankSql(b)} AND ${a}.queue_position < ${b}.queue_position))`;
}

/** A queued request's place, as `queueRankSql` and `queue_position` read it. */
export interface QueuePlace {
  rank: number;
  position: number;
}

/** `queuedAheadSql` for two places already read. */
export function isQueuedAhead(a: QueuePlace, b: QueuePlace): boolean {
  return a.rank < b.rank || (a.rank === b.rank && a.position < b.position);
}

/** The items with priority, own or inherited. */
export async function readPriorityItems(query: TransactionQuery): Promise<Set<string>> {
  const rows = await query<{ item_id: string }>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE} SELECT DISTINCT item_id FROM prio`
  );
  return new Set(rows.rows.map(row => String(row.item_id)));
}

/**
 * The read behind `getItemPriority`, named so a test can explain it: `PRIORITY_ITEMS_CTE` for
 * one item. Its sources are the item and the items it is `part_of` through active links, at
 * any depth, that have a priority row: the same pairs walked from the item up rather than
 * from every priority down, so one item's read costs its ancestors, not every priority.
 */
export function itemPrioritySql(): string {
  // Without statistics SQLite seeks the from side by `idx_item_links_from_item_id`, which
  // holds ended links too.
  const active = getDatabaseType() === 'sqlite' ? ' INDEXED BY idx_item_links_active' : '';
  return `WITH RECURSIVE up(item_id) AS (
       SELECT id FROM remote_agent_items WHERE id = $1
       UNION
       SELECT l.to_item_id FROM remote_agent_item_links l${active}
         JOIN up u ON l.from_item_id = u.item_id
        WHERE l.kind = 'part_of' AND l.ended_at IS NULL)
     SELECT DISTINCT i.id, i.project_key, i.key, i.title FROM up
       JOIN remote_agent_item_priorities p ON p.item_id = up.item_id
       JOIN remote_agent_items i ON i.id = p.item_id
      ORDER BY i.key, i.id`;
}

async function readPriority(query: TransactionQuery, itemId: string): Promise<ItemPriority | null> {
  const rows = await query<{ id: string; project_key: string; key: string; title: string | null }>(
    itemPrioritySql(),
    [itemId]
  );
  if (rows.rows.length === 0) return null;
  const sources = rows.rows.map(row => ({
    id: String(row.id),
    projectKey: row.project_key,
    key: row.key,
    title: row.title,
  }));
  return {
    own: sources.some(source => source.id === itemId),
    inheritedFrom: sources.filter(source => source.id !== itemId),
  };
}

export function getItemPriority(itemId: string): Promise<ItemPriority | null> {
  return readPriority(pool.query, itemId);
}

/** Give the item its own priority, inside the caller's transaction; already given is no change. */
export async function giveItemPriority(query: TransactionQuery, itemId: string): Promise<void> {
  await query(
    'INSERT INTO remote_agent_item_priorities (item_id) VALUES ($1) ON CONFLICT (item_id) DO NOTHING',
    [itemId]
  );
}

/** A work order is given priority before its members have runs, so the item is written on first use. */
export async function setItemPriority(input: ItemPriorityTarget): Promise<ItemPriority> {
  return getDatabase().withTransaction(async query => {
    const itemId = await ensureItemInProject(query, input.projectKey, input.key);
    await giveItemPriority(query, itemId);
    const priority = await readPriority(query, itemId);
    if (priority === null)
      throw new Error(`The priority of item '${input.key}' was written but does not read back`);
    return priority;
  });
}

/**
 * Remove the item's own priority and return what it still has through the items it is
 * `part_of`. Null when the project has no item under the key; withdrawing never creates one.
 */
export async function withdrawItemPriority(
  input: ItemPriorityTarget
): Promise<{ priority: ItemPriority | null } | null> {
  return getDatabase().withTransaction(async query => {
    const item = (
      await query<{ id: string }>(
        'SELECT id FROM remote_agent_items WHERE project_key = $1 AND key = $2',
        [input.projectKey, input.key]
      )
    ).rows[0];
    if (!item) return null;
    const itemId = String(item.id);
    await query('DELETE FROM remote_agent_item_priorities WHERE item_id = $1', [itemId]);
    return { priority: await readPriority(query, itemId) };
  });
}
