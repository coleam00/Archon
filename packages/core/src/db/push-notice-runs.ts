/**
 * The finished runs push notices owe a finish notice for, read from the `attention_notice_sent`
 * ledger, and the mark on those they are finished with (`settled-ends.ts`).
 */
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { getDatabaseType, getDialect, pool } from './connection';
import { isItemTrackerDestination } from './item-tracker';
import { endedLongAgo, endedRun, settleEndsSql, SETTLE_LIMIT, unsettledEnd } from './settled-ends';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { seekEach } from './workflow-run-reads';

/** SQL true when a push destination was told finished run `r` had paused and not that it finished. */
function finishNoticeOwed(): string {
  const field = (alias: string, key: string): string => getDialect().jsonText(`${alias}.data`, key);
  const baseline = field('e', 'baseline');
  const nonBaseline =
    getDatabaseType() === 'postgresql'
      ? `COALESCE(${baseline}, 'false') <> 'true'`
      : `COALESCE(${baseline}, 0) = 0`;
  // An item tracker keeps its rows in the same ledger and is never owed this notice.
  // `seekEach` after one row keeps PostgreSQL from reading every event to answer it for a few runs.
  const rowsOfRun = seekEach(
    'remote_agent_workflow_events',
    'e',
    "e.workflow_run_id = r.id AND e.event_type = 'attention_notice_sent'"
  );
  return `EXISTS (SELECT 1 FROM (SELECT 1) one ${rowsOfRun}
        WHERE ${nonBaseline} AND ${field('e', 'key')} <> 'terminal'
          AND NOT (${isItemTrackerDestination(field('e', 'destination'))})
          AND NOT EXISTS (SELECT 1 FROM remote_agent_workflow_events t
            WHERE t.workflow_run_id = r.id AND t.event_type = 'attention_notice_sent'
              AND ${field('t', 'key')} = 'terminal'
              AND ${field('t', 'destination')} = ${field('e', 'destination')}))`;
}

/** The runs push notices are not finished with, as `r`, from the index that holds only those. */
const runsUnsettledForPush = (): string =>
  `remote_agent_workflow_runs r${getDialect().indexedBy('idx_workflow_runs_push_unsettled')}
      WHERE ${unsettledEnd('r', 'push_settled_end')}`;

/** Finished runs some destination was told had paused and is still owed the finish notice for. */
export async function listNotifiedTerminalRuns(): Promise<WorkflowRun[]> {
  const params: unknown[] = [];
  const result = await pool.query<WorkflowRunRow>(
    `SELECT r.*, CAST(r.origin AS TEXT) AS origin FROM ${runsUnsettledForPush()}
        AND ${endedRun(params, 'r')} AND ${finishNoticeOwed()}
      ORDER BY r.completed_at`,
    params
  );
  return result.rows.map(normalizeWorkflowRun);
}

/**
 * Mark finished runs that owe no destination a finish notice, so no later scan reads them. One owed
 * to a destination that is down or no longer configured stays owed. Call it after the scan's own
 * deliveries are recorded, since each can be what makes a finish owed.
 */
export async function settleNotifiedRuns(): Promise<void> {
  const owesNothing = `NOT ${finishNoticeOwed()}`;
  const readParams: unknown[] = [];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT r.id FROM ${runsUnsettledForPush()}
        AND ${endedLongAgo(readParams, 'r')} AND ${owesNothing}
      ORDER BY r.completed_at LIMIT ${String(SETTLE_LIMIT)}`,
    readParams
  );
  if (rows.length === 0) return;
  const params: unknown[] = [];
  const ids = rows.map(row => row.id);
  await pool.query(settleEndsSql(params, 'push_settled_end', ids, owesNothing), params);
}
