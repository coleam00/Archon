/**
 * The events of deleted runs. A trigger on the events table copies each deleted event into the
 * archive, and older binaries sharing the database rely on it, so `deleteOldWorkflowRuns` leaves
 * copies that the sweep here removes.
 */
import type { RunEventRetention, RunEventRetentionBatch } from '@archon/workflows/store';
import { pool } from './connection';
import {
  assertBatchLimit,
  assertWindowDays,
  oldRuns,
  windowEnd,
  type EventTable,
} from './workflow-run-writes';
import { storeFailure } from './workflow-run-shared';

/**
 * True for every row of `table` but the store's newest event. The schema rebuilds a lost event
 * sequence from the highest `event_order` the two tables hold, so deleting that row could give
 * its position to a later event. The subquery reads no outer row, so a statement computes it
 * once, from the two `event_order` indexes. Rows from before event order was recorded have none.
 */
function notNewestEvent(table: EventTable): string {
  return `(${table}.event_order IS NULL OR ${table}.event_order < (
     SELECT MAX(newest) FROM (
       SELECT MAX(event_order) AS newest FROM remote_agent_workflow_events
       UNION ALL
       SELECT MAX(event_order) AS newest FROM remote_agent_workflow_event_archive) heads))`;
}

/**
 * The one rule for which archive rows are copies of deleted runs' events and may go: their run
 * has no row, and they are not the store's newest event. Whether a cleanup deleted the run just
 * now or long ago makes no difference.
 */
export function deletedRunCopies(): string {
  return `NOT EXISTS (
     SELECT 1 FROM remote_agent_workflow_runs
      WHERE remote_agent_workflow_runs.id = remote_agent_workflow_event_archive.workflow_run_id)
   AND ${notNewestEvent('remote_agent_workflow_event_archive')}`;
}

export async function countDeletedRunEvents(olderThanDays: number): Promise<RunEventRetention> {
  assertWindowDays(olderThanDays);
  const ofOldRuns = (table: EventTable) =>
    `(SELECT COUNT(*) FROM ${table}
       WHERE workflow_run_id IN (SELECT id FROM old) AND ${notNewestEvent(table)})`;
  try {
    const result = await pool.query<{ events: number | string }>(
      `WITH old AS (${oldRuns('id')})
       SELECT ${ofOldRuns('remote_agent_workflow_events')}
            + ${ofOldRuns('remote_agent_workflow_event_archive')}
            + (SELECT COUNT(*) FROM remote_agent_workflow_event_archive
                WHERE ${deletedRunCopies()}) AS events`,
      [olderThanDays]
    );
    return { kind: 'events', events: Number(result.rows[0]?.events ?? 0) };
  } catch (error) {
    throw storeFailure(
      error,
      'db.deleted_run_events_count_failed',
      'Failed to count the events of deleted runs',
      { olderThanDays }
    );
  }
}

/** The sweep's position: rows with no `event_order` first, then the last order examined. */
const SWEEP_POSITION = /^(?:unordered|after:(0|[1-9][0-9]*))$/;

/**
 * One batch of the sweep: up to `limit` rows with no `event_order`, until none match, and then
 * the next `limit` rows by `event_order`, of which it deletes those `deletedRunCopies` matches.
 * One statement deletes, so it is the whole transaction.
 */
export async function sweepDeletedRunEvents({
  after,
  limit,
}: {
  after: string | null;
  limit: number;
}): Promise<RunEventRetentionBatch> {
  assertBatchLimit(limit);
  const position = SWEEP_POSITION.exec(after ?? 'unordered');
  if (!position) throw new Error(`Invalid sweep position: ${String(after)}`);
  const from = position[1];
  const archive = 'remote_agent_workflow_event_archive';
  try {
    if (from === undefined) {
      const { rowCount } = await pool.query(
        `DELETE FROM ${archive} WHERE event_order IS NULL AND id IN (
           SELECT id FROM ${archive} WHERE event_order IS NULL AND ${deletedRunCopies()} LIMIT $1)`,
        [limit]
      );
      return {
        kind: 'events',
        events: rowCount,
        next: rowCount < limit ? 'after:0' : 'unordered',
      };
    }
    const last = await windowEnd(pool.query, archive, from, limit);
    if (last === null) return { kind: 'events', events: 0, next: null };
    const { rowCount } = await pool.query(
      `DELETE FROM ${archive} WHERE event_order > $1 AND event_order <= $2 AND ${deletedRunCopies()}`,
      [from, last]
    );
    return { kind: 'events', events: rowCount, next: `after:${last}` };
  } catch (error) {
    throw storeFailure(
      error,
      'db.deleted_run_events_sweep_failed',
      'Failed to remove the events of deleted runs'
    );
  }
}
