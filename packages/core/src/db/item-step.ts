/**
 * The one place the stores read whether stored work is a step of its item.
 *
 * The role is one recorded fact: `observes_item` in the run metadata preparation writes
 * (`observesItemMetadata`). A run reads it from its row (`stepRun`). A queued request reads it
 * from its prepared launch (`launchRunsStep`). An unprepared binding has no record yet, so its
 * role is `unprepared` (`ItemStart`); nothing reads its target's definition to guess it. The
 * consumers decide from the role:
 * - End: only a step opens an end or refuses `item end`. An unprepared start opens it once
 *   it is prepared and queued as a step, or once its run exists.
 * - Stop: a queued start on the item holds the stop back while it is a step, whoever caused
 *   it; an observer holds nothing. An unprepared start on the item holds the stop back too.
 *   The item is waiting for that start, not for a decision. Once its run exists, `stepRun`
 *   decides.
 */
import type { ItemStart, QueuedItemRole } from '@archon/workflows/schemas/item-role';
import {
  OBSERVES_ITEM_METADATA_KEY,
  observesItemRecorded,
} from '@archon/workflows/schemas/item-role';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import {
  sourceReceiptInputSchema,
  startCause,
  type StartCause,
} from '@archon/workflows/schemas/resource-start';
import { getDatabaseType, getDialect } from './connection';
import type { TransactionQuery } from './resource-slots';
import { storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { liveRunCondition } from './workflow-run-reads';

/**
 * SQL true when run `alias` is a step of its item, not a run that observes it. On SQLite the
 * metadata is text that may not parse: such a run reads as a step, as it does to a binary
 * that knows no `observes_item`, instead of failing the read. `idx_workflow_runs_item_steps`
 * has this term as its predicate (`sqlite-migrations.ts`, `000_combined.sql`), so a read that
 * states it seeks an item's steps by that index.
 */
export function stepRun(alias: string): string {
  return `${recordedText(`${alias}.metadata`, OBSERVES_ITEM_METADATA_KEY)} IS NULL`;
}

/**
 * SQL true when the item `itemIdSql` names has a live step: a step of it (`stepRun`) that is
 * pending, running or paused. Such a run can still move the item on, and the items that
 * depend on it, so it holds back the stops of both (`stoppedItemRunsSql`, `dependencyHold`).
 */
export function liveStepOn(itemIdSql: string): string {
  return `EXISTS (SELECT 1 FROM remote_agent_workflow_runs p
                   WHERE p.item_id = ${itemIdSql} AND ${stepRun('p')}
                     AND ${liveRunCondition('p')})`;
}

/** SQL true when start request `alias` is queued on the item `itemIdSql` names, whatever its role. */
export function queuedOnItem(alias: string, itemIdSql: string): string {
  return `${alias}.item_id = ${itemIdSql} AND ${alias}.status = 'queued'`;
}

/** SQL for a metadata key's value as text, or NULL when the metadata does not parse (SQLite). */
export function recordedText(column: string, key: string): string {
  const value = getDialect().jsonText(column, key);
  return getDatabaseType() === 'sqlite'
    ? `CASE WHEN json_valid(${column}) THEN ${value} END`
    : value;
}

/**
 * SQL true when run `alias` was claimed for execution at least once: the claim records an
 * execution owner in the update that makes the run running, and nothing removes it. A run
 * admitted to a resource and ended while still pending has none.
 */
export function claimedRun(alias: string): string {
  return `${recordedText(`${alias}.metadata`, EXECUTION_OWNER_METADATA_KEY)} IS NOT NULL`;
}

/**
 * The role a prepared launch records, as a start request stores it. The launch is stored as
 * text, so it is read here rather than in SQL. A launch that does not read is a step, as every
 * start did before.
 */
export function launchRunsStep(launch: unknown): QueuedItemRole {
  try {
    const parsed: unknown = typeof launch === 'string' ? JSON.parse(launch) : launch;
    const run = (parsed as { run?: { metadata?: unknown } } | null)?.run;
    return observesItemRecorded(run?.metadata) ? 'observer' : 'step';
  } catch {
    return 'step';
  }
}

/**
 * What caused a start, from its stored receipt (`startCause`), or null when the start has no
 * receipt or the receipt's source actor does not read: such a start names no run.
 */
export function storedStartCause(receipt: {
  id: string | null;
  sourceInstanceId: string | null;
  sourceActor: unknown;
}): StartCause | null {
  if (receipt.id === null || receipt.sourceInstanceId === null) return null;
  let stored: unknown;
  try {
    stored =
      typeof receipt.sourceActor === 'string'
        ? JSON.parse(receipt.sourceActor)
        : (receipt.sourceActor ?? null);
  } catch {
    return null;
  }
  const actor = sourceReceiptInputSchema.shape.sourceActor.safeParse(stored);
  if (!actor.success) return null;
  return startCause({
    id: receipt.id,
    sourceInstanceId: receipt.sourceInstanceId,
    sourceActor: actor.data,
  });
}

/**
 * The queued requests on item `itemId`, oldest first, each with its cause and the role its
 * prepared launch records. Takes the caller's query, so the end command reads them inside the
 * transaction that writes the end.
 */
export async function queuedItemStarts(
  query: TransactionQuery,
  itemId: string
): Promise<Extract<ItemStart, { phase: 'queued' }>[]> {
  const queued = await query<{
    id: string;
    launch: unknown;
    receipt_id: string | null;
    received_at: string | Date | null;
    source_instance_id: string | null;
    source_actor: unknown;
  }>(
    `SELECT CAST(q.id AS TEXT) AS id, q.launch, CAST(r.id AS TEXT) AS receipt_id,
            r.received_at, r.source_instance_id, r.source_actor
       FROM remote_agent_resource_start_requests q
       LEFT JOIN remote_agent_start_receipts r ON r.id = q.receipt_id
      WHERE ${queuedOnItem('q', '$1')}
      ORDER BY q.created_at`,
    [itemId]
  );
  return queued.rows.map(row => ({
    phase: 'queued',
    requestId: row.id,
    workflow: storedWorkflowName(row.launch),
    receivedAt: row.received_at === null ? null : toIsoTimestamp(row.received_at),
    cause: storedStartCause({
      id: row.receipt_id,
      sourceInstanceId: row.source_instance_id,
      sourceActor: row.source_actor,
    }),
    role: launchRunsStep(row.launch),
  }));
}
