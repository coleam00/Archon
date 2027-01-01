/**
 * The runs that may need an owner to move, read for the attention queue's `owner_lost`
 * items (see `IWorkflowStore.listUnfinishedRuns`).
 */
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { pool } from './connection';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { liveRunCondition, runsById, scopedRuns } from './workflow-run-reads';
import { getLog } from './workflow-run-shared';

/** The read behind `listUnfinishedRuns`, named so a test can explain it. */
export function unfinishedRunsSql(params: unknown[], runIds?: readonly string[]): string {
  const from =
    runIds === undefined
      ? 'remote_agent_workflow_runs r WHERE'
      : `${scopedRuns([runsById(params, runIds)])} WHERE r.id = scoped.scoped_id AND`;
  return `SELECT r.*, CAST(r.origin AS TEXT) AS origin
     FROM ${from} ${liveRunCondition('r')}
     ORDER BY r.started_at, r.id`;
}

/**
 * Live runs (`LIVE_WORKFLOW_STATUSES`), sub-runs included, on any item or none, oldest first;
 * with `runIds`, those it names.
 */
export async function listUnfinishedRuns(
  runIds?: readonly string[]
): Promise<AttentionRead<WorkflowRun>[]> {
  if (runIds?.length === 0) return [];
  const params: unknown[] = [];
  const result = await pool.query<WorkflowRunRow>(unfinishedRunsSql(params, runIds), params);
  const runs: AttentionRead<WorkflowRun>[] = [];
  for (const row of result.rows) {
    try {
      runs.push(normalizeWorkflowRun(row));
    } catch {
      // Parser errors can quote stored data, including message text.
      getLog().error({ workflowRunId: row.id }, 'attention_run_normalization_failed');
      runs.push({ type: 'degraded', reason: 'run_unreadable', runId: String(row.id) });
    }
  }
  return runs;
}
