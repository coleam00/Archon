/**
 * Bounded-batch cleanup of `remote_agent_workflow_event_archive` rows whose owning run no
 * longer exists in `remote_agent_workflow_runs` (deleted by the current cleanup or left
 * behind by an earlier one). Keeps the archive trigger intact and preserves the event-order
 * high-water mark before removing any archive row.
 */
import type { RunEventRetentionBatch } from '@archon/workflows/store';
import { takeAdvisoryXactLock } from './adapters/transaction-notes';
import { getDatabase, getDatabaseType } from './connection';
import type { TransactionQuery as Query } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { storeFailure } from './workflow-run-shared';

/** Chunk size for SQL `IN (...)` deletes across run-cleanup and event-retention paths. */
export const DELETE_CHUNK = 500;
export const ORPHAN_ARCHIVE_BATCH = 2000;
const ORPHAN_ARCHIVE_POSITION = /^(archive|unordered):(0|[1-9][0-9]*)$/;
const PG_SEQ_BEHIND = '$1 > s.last_value OR ($1 = s.last_value AND NOT s.is_called)';

type EventOrderTable = 'remote_agent_workflow_events' | 'remote_agent_workflow_event_archive';

/** Upper `event_order` bound of the next `limit` rows strictly after `from`, or null when done. */
export async function nextEventOrderWindow(
  query: Query,
  table: EventOrderTable,
  from: string,
  limit: number
): Promise<string | null> {
  const window = await query<{ last: string | number | null }>(
    `SELECT MAX(event_order) AS last FROM (
       SELECT event_order FROM ${table}
        WHERE event_order > $1
        ORDER BY event_order LIMIT $2) examined`,
    [from, limit]
  );
  const last = window.rows[0]?.last;
  return last === null || last === undefined ? null : String(last);
}

/** Delete archived rows by `event_order` in chunks of `DELETE_CHUNK` and return rows deleted. */
export async function deleteArchivedEventOrders(
  query: Query,
  orders: readonly string[]
): Promise<number> {
  let deleted = 0;
  for (let start = 0; start < orders.length; start += DELETE_CHUNK) {
    const chunk = orders.slice(start, start + DELETE_CHUNK);
    const params: unknown[] = [];
    deleted += (
      await query(
        `DELETE FROM remote_agent_workflow_event_archive
          WHERE event_order IN (${sqlInList(params, chunk)})`,
        params
      )
    ).rowCount;
  }
  return deleted;
}

/**
 * Keep the event-order high-water mark at least `maxOrder` before removing archive rows:
 * an older or recovered database may hold its highest `event_order` only in the archive, so
 * deleting those rows without advancing the sequence would let `getWorkflowEventHead()` move
 * backward or reuse an already-issued order.
 */
async function preserveEventOrderHighWater(query: Query, maxOrder: string | null): Promise<void> {
  if (maxOrder === null) return;
  if (getDatabaseType() === 'postgresql') {
    const check = await query<{ needs_repair: boolean }>(
      `SELECT (h.value < $1 OR ${PG_SEQ_BEHIND}) AS needs_repair
         FROM remote_agent_workflow_event_sequence h,
              remote_agent_workflow_events_event_order_seq s
        WHERE h.id = 1`,
      [maxOrder]
    );
    if (!check.rows[0]?.needs_repair) return;
    await takeAdvisoryXactLock(query, 3334, 'exclusive');
    await query(
      `UPDATE remote_agent_workflow_event_sequence
          SET value = $1
        WHERE id = 1 AND value < $1`,
      [maxOrder]
    );
    await query(
      `SELECT setval('remote_agent_workflow_events_event_order_seq', $1)
         FROM remote_agent_workflow_events_event_order_seq s
        WHERE ${PG_SEQ_BEHIND}`,
      [maxOrder]
    );
    return;
  }
  await query(
    `UPDATE remote_agent_workflow_event_sequence
        SET value = $1
      WHERE id = 1 AND value < $1`,
    [maxOrder]
  );
}

/**
 * One bounded batch removing archived event copies whose run no longer exists in
 * `remote_agent_workflow_runs`. Examines at most `limit` ordered rows (or selects at most
 * `limit` legacy NULL-order rows) per short transaction so concurrent writers do not wait
 * long, leaves the archive trigger intact, and advances the event-order sequence before
 * removing any row whose order exceeds it.
 */
export async function deleteOrphanedArchivedEvents({
  after,
  limit,
}: {
  after: string | null;
  limit: number;
}): Promise<RunEventRetentionBatch> {
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error(`Invalid limit: ${String(limit)} (must be a positive integer)`);
  const position = ORPHAN_ARCHIVE_POSITION.exec(after ?? 'archive:0');
  if (!position) throw new Error(`Invalid archive purge position: ${String(after)}`);
  const phase = position[1];
  const from = position[2] ?? '0';
  try {
    return await getDatabase().withTransaction(async query => {
      if (phase === 'unordered') {
        const rows = await query<{ id: unknown }>(
          `SELECT a.id
             FROM remote_agent_workflow_event_archive a
            WHERE a.event_order IS NULL
              AND NOT EXISTS (
                    SELECT 1 FROM remote_agent_workflow_runs r
                     WHERE r.id = a.workflow_run_id
                  )
            LIMIT $1`,
          [limit]
        );
        const ids = rows.rows.map(row => String(row.id));
        if (ids.length === 0) return { kind: 'events', events: 0, next: null };
        let deleted = 0;
        for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
          const chunk = ids.slice(start, start + DELETE_CHUNK);
          const params: unknown[] = [];
          deleted += (
            await query(
              `DELETE FROM remote_agent_workflow_event_archive
                WHERE event_order IS NULL AND CAST(id AS TEXT) IN (${sqlInList(params, chunk)})`,
              params
            )
          ).rowCount;
        }
        return {
          kind: 'events',
          events: deleted,
          next: ids.length === limit ? 'unordered:0' : null,
        };
      }

      const last = await nextEventOrderWindow(
        query,
        'remote_agent_workflow_event_archive',
        from,
        limit
      );
      if (last === null) return { kind: 'events', events: 0, next: 'unordered:0' };

      const rows = await query<{ event_order: string | number }>(
        `SELECT a.event_order
           FROM remote_agent_workflow_event_archive a
          WHERE a.event_order > $1 AND a.event_order <= $2
            AND NOT EXISTS (
                  SELECT 1 FROM remote_agent_workflow_runs r
                   WHERE r.id = a.workflow_run_id
                )
          ORDER BY a.event_order`,
        [from, last]
      );
      const orders = rows.rows.map(row => String(row.event_order));
      const maxOrder = orders.at(-1) ?? null;
      await preserveEventOrderHighWater(query, maxOrder);

      const deleted = await deleteArchivedEventOrders(query, orders);
      return { kind: 'events', events: deleted, next: `archive:${last}` };
    });
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_event_archive_cleanup_failed',
      'Failed to clean up archived events of deleted workflow runs'
    );
  }
}

/** Purge every orphaned archive row across bounded short transactions and return the total removed. */
export async function purgeOrphanedArchivedEvents(): Promise<number> {
  let removedEvents = 0;
  let after: string | null = null;
  do {
    const purged = await deleteOrphanedArchivedEvents({ after, limit: ORPHAN_ARCHIVE_BATCH });
    if (purged.kind !== 'events') break;
    removedEvents += purged.events;
    after = purged.next;
  } while (after !== null);
  return removedEvents;
}
