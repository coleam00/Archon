/**
 * Ends of an item (`remote_agent_item_ends`) and the runs each saw
 * (`remote_agent_item_end_runs`, the item's steps and every run below them): append-only
 * facts, never updated or deleted. An end is an operator's act (`archon item end`) or a
 * finishing outcome a workflow declares (`returns.ends`), which the engine records in the
 * write that completes the run. An end holds until work starts on the item again
 * (`schemas/item-end.ts`), by the runs-seen model refused starts share (`item-runs-seen.ts`):
 * a step in the item's tree the end did not see, a run resumed since, a live run, or a queued
 * start of a step. `holdingItemEnd` is the one reader of that rule. A run that observes the
 * item (`stepRun`) neither opens an end nor keeps one from holding; nor does a queued start of
 * one, nor a start not yet prepared, which has no role. A run row id reused after cleanup still
 * opens the item, and deleting the run that opened it makes the end hold again, as the
 * operator left it.
 */
import {
  itemEndBlockerSchema,
  itemEndSchema,
  ItemEndRefusedError,
  type ItemEnd,
  type ItemEndBlocker,
  type ItemEndDegraded,
} from '@archon/workflows/schemas/item-end';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import { ENGINE_RECORD_SURFACE } from '@archon/workflows/schemas/record-surface';
import { getDatabase, pool } from './connection';
import { ACT_COLUMNS, actColumns, actRead, type ActColumns } from './item-act';
import { endFailuresOnClosedItem } from './item-failures';
import { copySeenRunsSql, runTree, unseenRuns } from './item-runs-seen';
import { launchRunsStep, queuedItemStarts, queuedOnItem } from './item-step';
import type { TransactionQuery } from './resource-slots';
import { takeItemTurn } from './take-turn';
import { liveRunCondition } from './workflow-run-reads';
import { getLog } from './workflow-run-shared';

interface EndRow extends ActColumns {
  id: string;
  reason: string;
}

function endRead(row: EndRow): ItemEnd | ItemEndDegraded {
  const parsed = itemEndSchema.safeParse({
    kind: 'ended',
    id: row.id,
    reason: row.reason,
    ...actRead(row),
  });
  if (parsed.success) return parsed.data;
  // The parse error can quote the stored reason.
  getLog().error({ endId: row.id }, 'item_end_unreadable');
  return { type: 'degraded', reason: 'end_unreadable', endId: row.id };
}

/**
 * SQL true while a run in the tree of end `e`'s item is one the end did not see, or was
 * resumed since.
 */
function opened(): string {
  return `EXISTS (${unseenRuns(
    { table: 'remote_agent_item_end_runs', of: 'k.end_id = e.id' },
    runTree('e.item_id')
  )})`;
}

/**
 * SQL true while no step in the tree of end `e`'s item opened it and none is live: the runs
 * half of `holdingItemEnd`, which adds the queued starts.
 */
function holdsOverRuns(): string {
  return `NOT ${opened()}
    AND NOT EXISTS (
      ${runTree('e.item_id')}
      SELECT 1 FROM remote_agent_workflow_runs n JOIN tree t ON t.id = n.id
      WHERE ${liveRunCondition('n')}
    )`;
}

/**
 * The first work on item `itemId` that is still active or waiting: a live step on it or below
 * one of its steps, a queued start of a step (`queuedItemStarts`), an open ask, an open wait.
 * Null when there is none. A binding not yet prepared has no role, so it blocks nothing.
 */
export async function blockerOf(
  query: TransactionQuery,
  itemId: string
): Promise<ItemEndBlocker | null> {
  const run = await query<{ id: string; status: string }>(
    `${runTree('$1')}
     SELECT CAST(r.id AS TEXT) AS id, r.status FROM remote_agent_workflow_runs r
     JOIN tree t ON t.id = r.id WHERE ${liveRunCondition('r')} ORDER BY r.started_at LIMIT 1`,
    [itemId]
  );
  const live = run.rows[0];
  if (live) return itemEndBlockerSchema.parse({ kind: 'run', runId: live.id, status: live.status });
  const queued = (await queuedItemStarts(query, itemId)).find(start => start.role === 'step');
  if (queued !== undefined) return { kind: 'queued_start', requestId: queued.requestId };
  const ask = await query<{ id: string }>(
    'SELECT id FROM remote_agent_item_asks WHERE item_id = $1 AND closed_as IS NULL LIMIT 1',
    [itemId]
  );
  if (ask.rows[0]) return { kind: 'open_ask', ref: askItemRef(ask.rows[0].id) };
  const wait = await query<{ run_id: string }>(
    'SELECT run_id FROM remote_agent_item_waits WHERE item_id = $1 AND closed_as IS NULL LIMIT 1',
    [itemId]
  );
  if (wait.rows[0]) return { kind: 'open_wait', runId: wait.rows[0].run_id };
  return null;
}

/**
 * Write an end on item `itemId` and copy the runs it sees on the item and below its steps,
 * inside the caller's transaction. Refuses nothing: the operator's end checks the item after
 * it, and the engine's needs no check.
 */
async function insertItemEnd(
  query: TransactionQuery,
  input: { itemId: string; reason: string } & ItemAct,
  /** The run the end is the outcome of: steps started after it stay unseen, so they open it. */
  through?: string
): Promise<EndRow> {
  const result = await query<EndRow>(
    `INSERT INTO remote_agent_item_ends (item_id, reason, ${ACT_COLUMNS})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [input.itemId, input.reason, ...actColumns(input)]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('The end was not written');
  await query(
    copySeenRunsSql(
      'remote_agent_item_end_runs',
      runTree('$2', through === undefined ? {} : { through: '$3' })
    ),
    through === undefined ? [row.id, input.itemId] : [row.id, input.itemId, through]
  );
  return row;
}

/**
 * The end a run's finishing outcome records on its item (`returns.ends`), inside the
 * transaction that completes the run and only when that write won. It is the end
 * `archon item end` writes, from the engine, and no blocker refuses it. It sees the steps
 * up to the finishing run only: a step started after it is newer work, which opens the end,
 * as does a step still live or one queued on the item. Asks and waits stay as they are; the
 * attention queue leaves them out while the end holds.
 */
export async function recordCompletedRunEnd(
  query: TransactionQuery,
  runId: string,
  end: { readonly reason: string; readonly node: string }
): Promise<void> {
  const found = await query<{ item_id: string | null }>(
    'SELECT item_id FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  const itemId = found.rows[0]?.item_id ?? null;
  if (itemId === null)
    throw new Error(`Run '${runId}' ended its item but has no item; an end belongs to an item`);
  await insertItemEnd(
    query,
    {
      itemId,
      reason: end.reason,
      via: ENGINE_RECORD_SURFACE,
      by: null,
      byProof: null,
      fromRun: { runId, nodePath: end.node },
    },
    runId
  );
}

/**
 * Record an end on item `itemId` and copy the runs it sees on the item and below its runs.
 * The item is checked after the write, in the same transaction: on SQLite the write
 * holds the database, so no run or start slips in between; on PostgreSQL a run committed
 * before the check is seen, and one committed after it is not among the runs the end saw,
 * so it opens the item. While anything on the item is active or waiting, throws
 * `ItemEndRefusedError` and writes nothing. The end closes the item's failures for good
 * (`endFailuresOnClosedItem`); everything else it only hides while it holds. An end the engine
 * records needs no such write: the run that finished the item ended them as it completed.
 */
export async function recordItemEnd(
  input: { itemId: string; key: string; reason: string } & ItemAct
): Promise<ItemEnd> {
  if (input.reason.trim() === '') throw new Error('An end needs a reason.');
  return getDatabase().withTransaction(async query => {
    await takeItemTurn(query, input.itemId);
    const row = await insertItemEnd(query, input);
    const blocker = await blockerOf(query, input.itemId);
    if (blocker !== null) throw new ItemEndRefusedError(input.key, blocker);
    await endFailuresOnClosedItem(query, input.itemId);
    const read = endRead(row);
    if ('type' in read) throw new Error(`End '${row.id}' was written but does not read back`);
    return read;
  });
}

/** `holdingItemEnd` outside a transaction. */
export async function getHoldingItemEnd(itemId: string): Promise<ItemEnd | ItemEndDegraded | null> {
  return holdingItemEnd(pool.query, itemId);
}

/**
 * The newest end on item `itemId` while it holds, or null: no step opened it, none is live and
 * none is queued. One statement, because a queued start becomes a run in one transaction: two
 * reads could miss it in both places.
 */
export async function holdingItemEnd(
  query: TransactionQuery,
  itemId: string
): Promise<ItemEnd | ItemEndDegraded | null> {
  const { rows } = await query<EndRow & { queued_id: string | null; queued_launch: unknown }>(
    `SELECT e.*, CAST(q.id AS TEXT) AS queued_id, q.launch AS queued_launch
       FROM (SELECT e.* FROM remote_agent_item_ends e
              WHERE e.item_id = $1 AND ${holdsOverRuns()}
              ORDER BY e.seq DESC LIMIT 1) e
       LEFT JOIN remote_agent_resource_start_requests q ON ${queuedOnItem('q', 'e.item_id')}`,
    [itemId]
  );
  const [row] = rows;
  if (row === undefined) return null;
  // The id says a start is queued; a launch that does not read is a step.
  if (rows.some(r => r.queued_id !== null && launchRunsStep(r.queued_launch) === 'step'))
    return null;
  return endRead(row);
}
