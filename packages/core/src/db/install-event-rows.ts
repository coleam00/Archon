/**
 * The event rows read across the whole install: the `wait_started` rows of one kind of wait
 * and the `workflow_notice` rows. Rows are returned raw; `countAttentionWaitStarts`,
 * `readLimitWaits` and `listWorkflowNotices` in `@archon/workflows` own which of them count.
 */
import type { WaitStart, WaitStartsQuery, WorkflowNoticeRow } from '@archon/workflows/store';
import { getDialect, pool } from './connection';
import { toIsoTimestamp } from './timestamps';
import { parseJsonObject } from './workflow-run-normalization';

interface EventRow {
  runId: string;
  workflowName: string;
  codebaseId: string | null;
  at: string;
  data: Record<string, unknown>;
}

/**
 * Rows of one event type, oldest first, for runs that still exist. `filter` is trusted
 * SQL over `e` and `r`, whose values are `params`, from $2. Timestamps can tie, so the feed's append order settles rows of one moment.
 */
async function listEventRows(
  eventType: string,
  filter = '',
  params: readonly unknown[] = []
): Promise<EventRow[]> {
  const result = await pool.query<{
    workflow_run_id: string;
    workflow_name: string;
    codebase_id: string | null;
    created_at: string | Date;
    data: string | Record<string, unknown>;
  }>(
    `SELECT e.workflow_run_id, r.workflow_name, r.codebase_id, e.created_at, e.data
     FROM remote_agent_workflow_events e
     JOIN remote_agent_workflow_runs r ON r.id = e.workflow_run_id
     WHERE e.event_type = $1${filter}
     ORDER BY e.created_at ASC, COALESCE(e.event_order, 0) ASC, e.id ASC`,
    [eventType, ...params]
  );
  return result.rows.map(row => ({
    runId: row.workflow_run_id,
    workflowName: row.workflow_name,
    codebaseId: row.codebase_id,
    at: toIsoTimestamp(row.created_at),
    data: parseJsonObject(row.data) ?? {},
  }));
}

/** The `wait_started` rows of one kind of wait (see `IWorkflowStore.listWaitStarts`). */
export async function listWaitStarts({ kind, codebaseId }: WaitStartsQuery): Promise<WaitStart[]> {
  const params = [kind, ...(codebaseId === undefined ? [] : [codebaseId])];
  const rows = await listEventRows(
    'wait_started',
    ` AND ${getDialect().jsonText('e.data', 'kind')} = $2` +
      (codebaseId === undefined ? '' : ' AND r.codebase_id = $3'),
    params
  );
  return rows.map(({ at, ...row }) => ({ ...row, startedAt: at }));
}

/** Every `workflow_notice` row (see `IWorkflowStore.listWorkflowNoticeRows`). */
export async function listWorkflowNoticeRows(): Promise<WorkflowNoticeRow[]> {
  const rows = await listEventRows('workflow_notice');
  return rows.map(({ runId, at, data }) => ({ runId, at, data }));
}
