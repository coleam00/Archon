/**
 * Item priority (`remote_agent_item_priorities`): a row means the item has its own priority,
 * and every item `part_of` it through active links, at any depth, has it too. The rows are one
 * list for the install, as projects share its resources; an item stands at the earliest place among
 * its own and those of the items it is `part_of` (`priorityPlaceCtes`). This module owns these rules.
 *
 * It also owns the order of the start queue: starts on an item with priority in the order of the
 * list, then starts on an item already underway on the resource (`underwayOn`), then the rest;
 * starts of equal rank go oldest first. Every query that orders or compares start requests ranks
 * them through `queueRankSql`, and admission compares the ranks it gives, so the drain, a new
 * start's place and every report of what is ahead agree. `queue_position` on the requests is never
 * rewritten, so an older binary sharing the database still admits in its own order.
 */
import type {
  ItemPriority,
  ItemPriorityPlacement,
  ItemPriorityTarget,
} from '@archon/workflows/schemas/item-priority';
import { queueRankNumber } from '@archon/workflows/schemas/resource-slot';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { ItemPriorityRefusedError } from '@archon/workflows/store';
import { takeAdvisoryXactLock } from './adapters/transaction-notes';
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
 * The order of the rows by their own place, over `remote_agent_item_priorities p` and
 * `remote_agent_items i`: by place, then the rows without one, the oldest item first.
 */
const LIST_ORDER = `CASE WHEN p.place IS NULL THEN 1 ELSE 0 END, p.place, i.created_at, i.id`;
const LIST_ROWS = 'remote_agent_item_priorities p JOIN remote_agent_items i ON i.id = p.item_id';

/**
 * The queued requests, as `queued`. Read through the resources' slots, because SQLite would
 * otherwise look for them among every request there ever was; `CROSS JOIN` keeps it to that order.
 */
const QUEUED_REQUESTS = `remote_agent_resource_slots sl
    CROSS JOIN remote_agent_resource_start_requests queued
   WHERE queued.resource_key = sl.resource_key AND queued.status = 'queued'`;

/** Each item and resource a start is queued on. */
const QUEUED_PAIRS = `SELECT DISTINCT queued.item_id, queued.resource_key
    FROM ${QUEUED_REQUESTS} AND queued.item_id IS NOT NULL`;

/**
 * The place every item with priority takes, for a `WITH RECURSIVE` clause: the one order the list
 * shows and the queue goes by. `prio(item_id, source_id)`: every item with priority and each item
 * whose own row gives it. `listed(item_id, position)`: each own row's position among the rows, from
 * 1. `placed(item_id, position)`: the earliest of those an item has.
 */
function priorityPlaceCtes(): string {
  return `${partOfClosureCte('prio', 'SELECT item_id FROM remote_agent_item_priorities')},
  listed(item_id, position) AS (
  SELECT p.item_id, ROW_NUMBER() OVER (ORDER BY ${LIST_ORDER}) FROM ${LIST_ROWS}),
  placed(item_id, position) AS (
  SELECT prio.item_id, MIN(listed.position) FROM prio
    JOIN listed ON listed.item_id = prio.source_id GROUP BY prio.item_id)`;
}

/**
 * What `queueRankSql` reads, for a `WITH RECURSIVE` clause: `priorityPlaceCtes`, and
 * `ranked(item_id, resource_key, queue_rank)`, the rank of each pair `pairs` selects, materialized
 * because a statement reads it several times per request.
 */
export function queueRankCtes(pairs = QUEUED_PAIRS): string {
  return `${priorityPlaceCtes()},
  ranked(item_id, resource_key, queue_rank) AS MATERIALIZED (
  SELECT q.item_id, q.resource_key, COALESCE(placed.position,
         CASE WHEN ${underwayOn('q.item_id', 'q.resource_key')}
           THEN ${String(queueRankNumber('underway'))} ELSE ${String(queueRankNumber('new'))} END)
    FROM (${pairs}) q LEFT JOIN placed ON placed.item_id = q.item_id)`;
}

/**
 * The rank of the row `alias`, by its `item_id` and `resource_key`, under `queueRankCtes`, whose
 * pairs must include it: the position of its item in the priority list, or `queueRankNumber`'s.
 * A start on no item is new.
 */
export function queueRankSql(alias: string): string {
  return `COALESCE((SELECT ranked.queue_rank FROM ranked
    WHERE ranked.item_id = ${alias}.item_id AND ranked.resource_key = ${alias}.resource_key),
    ${String(queueRankNumber('new'))})`;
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
       SELECT queue_rank FROM ranked`,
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

/**
 * `queue_places(id, resource_key, host_id, queue_rank, queue_position)`: every queued request with
 * its place, for a statement that compares requests with each other. To follow `queueRankCtes()`.
 * Materialized, because PostgreSQL would otherwise look both ranks up again for every pair.
 */
export function queuePlacesCte(): string {
  return `queue_places(id, resource_key, host_id, queue_rank, queue_position) AS MATERIALIZED (
  SELECT queued.id, queued.resource_key, queued.host_id, ${queueRankSql('queued')}, queued.queue_position
    FROM ${QUEUED_REQUESTS})`;
}

/**
 * Row `a` of `queue_places` is ahead of row `b` in the queue of one host on one resource. The one
 * SQL form of `isQueuedAhead`.
 */
export function queuedAheadSql(a: string, b: string): string {
  return `(${a}.resource_key = ${b}.resource_key AND ${a}.host_id = ${b}.host_id
    AND (${a}.queue_rank, ${a}.queue_position) < (${b}.queue_rank, ${b}.queue_position))`;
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
/**
 * `up(item_id, source_id)`: `partOfClosureCte`'s pairs of the items `idList` (the placeholders of
 * an `IN`) names, walked from those items up, so the read costs their ancestors. For a
 * `WITH RECURSIVE` clause.
 */
function partOfUpCte(idList: string): string {
  // Without statistics SQLite seeks the from side by `idx_item_links_from_item_id`, which
  // holds ended links too.
  const active = getDatabaseType() === 'sqlite' ? ' INDEXED BY idx_item_links_active' : '';
  return `up(item_id, source_id) AS (
       SELECT id, id FROM remote_agent_items WHERE id IN (${idList})
       UNION
       SELECT u.item_id, l.to_item_id FROM remote_agent_item_links l${active}
         JOIN up u ON l.from_item_id = u.source_id
        WHERE l.kind = 'part_of' AND l.ended_at IS NULL)`;
}

/**
 * The read behind every priority of named items, exported so a test can explain it: the `prio`
 * pairs of the items `idList` names, `for_item_id` with each item whose own row gives it priority.
 */
export function itemPrioritiesSql(idList: string): string {
  return `WITH RECURSIVE ${partOfUpCte(idList)}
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

async function findItemId(
  query: TransactionQuery,
  { projectKey, key }: ItemPriorityTarget
): Promise<string | null> {
  const found = await query<{ id: string }>(
    'SELECT id FROM remote_agent_items WHERE project_key = $1 AND key = $2',
    [projectKey, key]
  );
  return found.rows[0]?.id ?? null;
}

export function getItemPriority(itemId: string): Promise<ItemPriority | null> {
  return readPriority(pool.query, itemId);
}

export function listItemPriorities(
  itemIds: readonly string[]
): Promise<ReadonlyMap<string, ItemPriority>> {
  return readPriorities(pool.query, itemIds);
}

/**
 * Every item with its own priority, in the order its starts go: by the place it takes (`placed`),
 * and by its own place among an order and the parts that take the order's.
 */
export async function listPriorityItems(): Promise<WorkflowItem[]> {
  const result = await pool.query<ItemRow>(
    `WITH RECURSIVE ${priorityPlaceCtes()}
     SELECT ${ITEM_COLUMNS} FROM listed
       JOIN placed ON placed.item_id = listed.item_id
       JOIN remote_agent_items i ON i.id = listed.item_id
      ORDER BY placed.position, listed.position`
  );
  return result.rows.map(itemOf);
}

/** The advisory lock that serializes writes of a place on PostgreSQL. */
const PRIORITY_LIST_LOCK_KEY = 9290;

/**
 * Hold the list for the rest of the transaction, every row with a place: the rows without one take
 * the places after the last, in the order they already stand. On SQLite the write lock from BEGIN
 * already orders the writes.
 */
async function lockPriorityList(query: TransactionQuery): Promise<void> {
  if (getDatabaseType() === 'postgresql')
    await takeAdvisoryXactLock(query, PRIORITY_LIST_LOCK_KEY, 'exclusive');
  await query(
    `UPDATE remote_agent_item_priorities SET place = numbered.place
       FROM (SELECT p.item_id, (SELECT COALESCE(MAX(place), 0) FROM remote_agent_item_priorities)
                    + ROW_NUMBER() OVER (ORDER BY ${LIST_ORDER}) AS place
               FROM ${LIST_ROWS} WHERE p.place IS NULL) numbered
      WHERE remote_agent_item_priorities.item_id = numbered.item_id`
  );
}

/**
 * Give the item its own priority at the end of the list, inside the caller's transaction; an item
 * that has it keeps its place.
 */
export async function giveItemPriority(query: TransactionQuery, itemId: string): Promise<void> {
  await lockPriorityList(query);
  await query(
    `INSERT INTO remote_agent_item_priorities (item_id, place)
     SELECT i.id, (SELECT COALESCE(MAX(place), 0) + 1 FROM remote_agent_item_priorities)
       FROM remote_agent_items i WHERE i.id = $1
     ON CONFLICT (item_id) DO NOTHING`,
    [itemId]
  );
}

/**
 * Put the item in front of `before` in the list: at the earliest place `before` has, its own or one
 * of an item it is `part_of`, with every row from there on moved one back.
 */
async function placeItemBefore(
  query: TransactionQuery,
  itemId: string,
  before: ItemPriorityTarget
): Promise<void> {
  await lockPriorityList(query);
  const beforeId = await findItemId(query, before);
  if (beforeId === null)
    throw new ItemPriorityRefusedError('unknown_item', `No item '${before.key}' to go before`);
  const sources = (
    await query<{ source_id: string; place: number | null }>(
      `WITH RECURSIVE ${partOfUpCte('$1')}
       SELECT up.source_id, p.place FROM up
         LEFT JOIN remote_agent_item_priorities p ON p.item_id = up.source_id`,
      [beforeId]
    )
  ).rows;
  if (sources.some(source => source.source_id === itemId))
    throw new ItemPriorityRefusedError(
      'shares_place',
      `Item '${before.key}' takes the place of the item to put before it`
    );
  const places = sources.flatMap(({ place }) => (place === null ? [] : [place]));
  if (places.length === 0)
    throw new ItemPriorityRefusedError('no_priority', `Item '${before.key}' has no priority`);
  const place = Math.min(...places);
  await query('UPDATE remote_agent_item_priorities SET place = place + 1 WHERE place >= $1', [
    place,
  ]);
  await query(
    `INSERT INTO remote_agent_item_priorities (item_id, place) VALUES ($1, $2)
     ON CONFLICT (item_id) DO UPDATE SET place = excluded.place`,
    [itemId, place]
  );
}

/**
 * A work order is given priority before its members have runs, so the item is written on first use.
 * A refusal is thrown, so that it rolls that write back too.
 */
export async function setItemPriority(input: ItemPriorityPlacement): Promise<ItemPriority> {
  return getDatabase().withTransaction(async query => {
    const itemId = await ensureItemInProject(query, input.projectKey, input.key);
    if (input.before === undefined) await giveItemPriority(query, itemId);
    else await placeItemBefore(query, itemId, input.before);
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
    const itemId = await findItemId(query, input);
    if (itemId === null) return null;
    await query('DELETE FROM remote_agent_item_priorities WHERE item_id = $1', [itemId]);
    return { priority: await readPriority(query, itemId) };
  });
}
