/**
 * Item priority (`remote_agent_item_priorities`): a row means the item has its own priority,
 * and every item `part_of` it through active links, at any depth, has it too. This module owns
 * that rule.
 *
 * It also owns the order of the start queue: starts on an item with priority, then starts on an
 * item already underway on the resource (`underwayOn`), then the rest, each group oldest first.
 * Every query that orders or compares start requests ranks them through `queueRankSql`, and
 * admission compares the ranks it gives, so the drain, a new start's place and every report of
 * what is ahead agree. `queue_position` on the requests is never rewritten, so an older binary
 * sharing the database still admits in its own order.
 */
import type { ItemPriority, ItemPriorityTarget } from '@archon/workflows/schemas/item-priority';
import { queueRankNumber } from '@archon/workflows/schemas/resource-slot';
import { getDatabase, getDatabaseType, pool } from './connection';
import { underwayOn } from './item-underway';
import { ensureItemInProject, ITEM_COLUMNS, itemOf, type ItemRow } from './items';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';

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

/**
 * Each item and resource a start is queued on. Read through the resources' slots, because SQLite
 * would otherwise look for the queued requests among every request on an item there ever was;
 * `CROSS JOIN` keeps it to that order.
 */
const QUEUED_PAIRS = `SELECT DISTINCT queued.item_id, queued.resource_key
    FROM remote_agent_resource_slots sl CROSS JOIN remote_agent_resource_start_requests queued
   WHERE queued.resource_key = sl.resource_key AND queued.status = 'queued'
     AND queued.item_id IS NOT NULL`;

/**
 * What `queueRankSql` reads, for a `WITH RECURSIVE` clause. `prio(item_id, source_id)`: every item
 * with priority and each item whose own row gives it. `underway(item_id, resource_key)`: each pair
 * `pairs` selects whose item is underway on the resource, materialized because a statement reads
 * the rank several times per request.
 */
export function queueRankCtes(pairs = QUEUED_PAIRS): string {
  return `${partOfClosureCte('prio', 'SELECT item_id FROM remote_agent_item_priorities')},
  underway(item_id, resource_key) AS MATERIALIZED (
  SELECT q.item_id, q.resource_key FROM (${pairs}) q
   WHERE ${underwayOn('q.item_id', 'q.resource_key')})`;
}

/**
 * The rank (`queueRankNumber`) of the row `alias`, by its `item_id` and `resource_key`, under
 * `queueRankCtes`. A start on no item is new.
 */
export function queueRankSql(alias: string): string {
  return `(CASE WHEN ${alias}.item_id IN (SELECT item_id FROM prio) THEN ${String(queueRankNumber('priority'))}
    WHEN (${alias}.item_id, ${alias}.resource_key) IN (SELECT item_id, resource_key FROM underway)
    THEN ${String(queueRankNumber('underway'))} ELSE ${String(queueRankNumber('new'))} END)`;
}

/** The rank a start on `itemId` has on `resource` while it is not queued there yet. */
export async function readStartRank(
  query: TransactionQuery,
  itemId: string | null,
  resource: string
): Promise<number> {
  if (itemId === null) return queueRankNumber('new');
  const pair = `SELECT i.id AS item_id, sl.resource_key
    FROM remote_agent_items i CROSS JOIN remote_agent_resource_slots sl
   WHERE i.id = $1 AND sl.resource_key = $2`;
  const row = (
    await query<{ queue_rank: number | string }>(
      `WITH RECURSIVE ${queueRankCtes(pair)}
       SELECT ${queueRankSql('p')} AS queue_rank FROM (${pair}) p`,
      [itemId, resource]
    )
  ).rows[0];
  if (row === undefined)
    throw new Error(`No item '${itemId}' or no slot '${resource}' to rank a start on`);
  return Number(row.queue_rank);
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

/**
 * The read behind every priority of named items, exported so a test can explain it: the `prio`
 * pairs of the items `idList` (the placeholders of an `IN`) names, `for_item_id` with each item
 * whose own row gives it priority. They are walked from the named items up rather than from
 * every priority down, so a read costs those items' ancestors, not every priority.
 */
export function itemPrioritiesSql(idList: string): string {
  // Without statistics SQLite seeks the from side by `idx_item_links_from_item_id`, which
  // holds ended links too.
  const active = getDatabaseType() === 'sqlite' ? ' INDEXED BY idx_item_links_active' : '';
  return `WITH RECURSIVE up(item_id, source_id) AS (
       SELECT id, id FROM remote_agent_items WHERE id IN (${idList})
       UNION
       SELECT u.item_id, l.to_item_id FROM remote_agent_item_links l${active}
         JOIN up u ON l.from_item_id = u.source_id
        WHERE l.kind = 'part_of' AND l.ended_at IS NULL)
     SELECT up.item_id AS for_item_id, ${ITEM_COLUMNS} FROM up
       JOIN remote_agent_item_priorities p ON p.item_id = up.source_id
       JOIN remote_agent_items i ON i.id = p.item_id
      ORDER BY i.key, i.id`;
}

/** The priority of each of `itemIds` that has one, by item id, in one query. */
async function readPriorities(
  query: TransactionQuery,
  itemIds: readonly string[]
): Promise<ReadonlyMap<string, ItemPriority>> {
  const priorities = new Map<string, ItemPriority>();
  if (itemIds.length === 0) return priorities;
  const params: unknown[] = [];
  const { rows } = await query<ItemRow & { for_item_id: string }>(
    itemPrioritiesSql(sqlInList(params, itemIds)),
    params
  );
  for (const row of rows) {
    const priority = priorities.get(row.for_item_id) ?? { own: false, inheritedFrom: [] };
    if (row.id === row.for_item_id) priority.own = true;
    else priority.inheritedFrom.push(itemOf(row));
    priorities.set(row.for_item_id, priority);
  }
  return priorities;
}

async function readPriority(query: TransactionQuery, itemId: string): Promise<ItemPriority | null> {
  return (await readPriorities(query, [itemId])).get(itemId) ?? null;
}

export function getItemPriority(itemId: string): Promise<ItemPriority | null> {
  return readPriority(pool.query, itemId);
}

export function listItemPriorities(
  itemIds: readonly string[]
): Promise<ReadonlyMap<string, ItemPriority>> {
  return readPriorities(pool.query, itemIds);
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
