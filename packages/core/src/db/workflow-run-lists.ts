/**
 * List and dashboard queries over workflow runs: the dashboard, the attention
 * queue's rows, filtered lists, the open-work inbox and the health check.
 * Re-exported from the `./workflows` entry.
 */
import {
  type AttentionRead,
  splitAttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import {
  readResourceStartOrigin,
  type RunStartOrigin,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import {
  isAttentionQueueRow,
  TERMINAL_WORKFLOW_STATUSES,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/workflow-run';
import type {
  DashboardRunsResult,
  DashboardWorkflowRun,
  ListDashboardRunsOptions,
} from '../schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { IDatabase } from './adapters/types';
import { getDatabaseType, getDialect, pool } from './connection';
import { storedStartCause } from './item-step';
import { listRunNodeActivity } from './workflow-events';
import { notOriginAnchor } from './workflow-origin-anchor';
import {
  normalizeWorkflowRun,
  readWorkflowRunOrigin,
  type WorkflowRunRow,
} from './workflow-run-normalization';
import { getLog, jsonIntExtract, validJson } from './workflow-run-shared';
import { WorkflowStatusReadError } from './workflow-run-status';

export async function getRunningWorkflows(): Promise<
  { id: string; conversation_id: string | null; workflow_name: string; started_at: string }[]
> {
  try {
    const result = await pool.query<{
      id: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      user_id: string | null;
      origin: unknown;
      workflow_name: string;
      started_at: string;
    }>(
      "SELECT id, conversation_id, parent_conversation_id, user_id, CAST(origin AS TEXT) AS origin, workflow_name, started_at FROM remote_agent_workflow_runs WHERE status = 'running' ORDER BY started_at ASC LIMIT 100",
      []
    );
    return result.rows.map(row => ({
      id: row.id,
      workflow_name: row.workflow_name,
      started_at: row.started_at,
      conversation_id: readWorkflowRunOrigin(row)?.conversationId ?? null,
    }));
  } catch (error) {
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_runs_get_running_failed');
    return []; // Non-critical: don't break health check
  }
}

function dashboardStatuses(
  status: NonNullable<ListDashboardRunsOptions['status']>
): WorkflowRunStatus[] {
  return [...new Set(Array.isArray(status) ? status : [status])];
}

/**
 * Build WHERE clauses shared between the list and count queries.
 * Returns the clauses array and values array (mutated in place).
 */
function buildDashboardWhereClauses(
  options: ListDashboardRunsOptions | undefined,
  values: unknown[]
): string[] {
  const whereClauses: string[] = [];

  if (options?.status) {
    const placeholders = dashboardStatuses(options.status).map(status => {
      values.push(status);
      return `$${String(values.length)}`;
    });
    whereClauses.push(`r.status IN (${placeholders.join(', ')})`);
  }
  if (options?.codebaseId) {
    values.push(options.codebaseId);
    whereClauses.push(`r.codebase_id = $${String(values.length)}`);
  }
  if (options?.parentRunIds !== undefined) {
    values.push(JSON.stringify(options.parentRunIds));
    const parameter = `$${String(values.length)}`;
    const parents =
      getDatabaseType() === 'postgresql'
        ? `SELECT value::uuid FROM json_array_elements_text(${parameter}::json) AS parents(value)`
        : `SELECT value FROM json_each(${parameter})`;
    whereClauses.push(`r.parent_run_id IN (${parents})`);
  }
  if (options?.excludeLeafStatuses?.length) {
    const placeholders = options.excludeLeafStatuses.map(status => {
      values.push(status);
      return `$${String(values.length)}`;
    });
    whereClauses.push(
      `(r.status NOT IN (${placeholders.join(', ')}) OR EXISTS (SELECT 1 FROM remote_agent_workflow_runs child WHERE child.parent_run_id = r.id))`
    );
  }
  if (options?.search) {
    const pattern = `%${options.search}%`;
    values.push(pattern, pattern);
    whereClauses.push(
      `(r.workflow_name LIKE $${String(values.length - 1)} OR r.user_message LIKE $${String(values.length)})`
    );
  }
  if (options?.after) {
    values.push(options.after);
    whereClauses.push(`r.started_at >= $${String(values.length)}`);
  }
  if (options?.before) {
    values.push(options.before);
    whereClauses.push(`r.started_at < $${String(values.length)}`);
  }

  return whereClauses;
}

type JoinedWorkflowRunRow = WorkflowRunRow &
  Pick<
    DashboardWorkflowRun,
    | 'codebase_name'
    | 'platform_type'
    | 'worker_platform_id'
    | 'parent_platform_id'
    | 'item_key'
    | 'item_title'
  >;

type DashboardRunRow = JoinedWorkflowRunRow & {
  // COUNT is BIGINT on PostgreSQL, which node-postgres returns as text.
  agents_completed: number | string | null;
  agents_failed: number | string | null;
  agents_total: number | string | null;
};

function toCount(value: number | string | null): number | null {
  return value === null ? null : Number(value);
}

/**
 * The dashboard's listing for one page: a codebase's runs newest first, with the page's agent
 * totals. Exported so a plan test asserts the SQL that ships instead of a copy of it.
 */
export function dashboardRunsListSql(
  whereClause: string,
  limitParam: string,
  offsetParam: string
): string {
  return `SELECT r.*, CAST(r.origin AS TEXT) AS origin,
                c.platform_type,
                c.platform_conversation_id AS worker_platform_id,
                pc.platform_conversation_id AS parent_platform_id,
                cb.name AS codebase_name,
                i.key AS item_key,
                i.title AS item_title,
                (SELECT COUNT(*) FROM remote_agent_workflow_events e
                 WHERE e.workflow_run_id = r.id AND e.event_type = 'parallel_agent_completed') AS agents_completed,
                (SELECT COUNT(*) FROM remote_agent_workflow_events e
                 WHERE e.workflow_run_id = r.id AND e.event_type = 'parallel_agent_failed') AS agents_failed,
                (SELECT ${jsonIntExtract('e.data', 'totalAgents')}
                 FROM remote_agent_workflow_events e
                 WHERE e.workflow_run_id = r.id AND e.event_type = 'parallel_agent_started'
                 ORDER BY COALESCE(e.event_order, 0) DESC, e.created_at DESC, e.id DESC LIMIT 1) AS agents_total
         FROM remote_agent_workflow_runs r
         LEFT JOIN remote_agent_conversations c ON r.conversation_id = c.id AND ${notOriginAnchor('c.id')}
         LEFT JOIN remote_agent_conversations pc ON r.parent_conversation_id = pc.id
         LEFT JOIN remote_agent_codebases cb ON r.codebase_id = cb.id
         LEFT JOIN remote_agent_items i ON i.id = r.item_id
         ${whereClause}
         ORDER BY r.started_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`;
}

/**
 * The per-status counts for the same filter, with the status filter dropped on purpose so the
 * filter bar can show what is not currently selected. No id in the select: grouping by status
 * names no run, so the counts read (codebase_id, status) alone.
 */
export function dashboardRunsCountsSql(countWhereClause: string): string {
  return `SELECT r.status, COUNT(*) AS cnt
         FROM remote_agent_workflow_runs r
         ${countWhereClause}
         GROUP BY r.status`;
}

/**
 * The id of one run the counts grouped under a status this build does not know. The counts
 * read no row, so this runs only on the rejection path, and null when none is left to name.
 */
async function runIdWithUnknownStatus(
  whereClauses: string[],
  values: unknown[],
  storedStatus: string
): Promise<string | null> {
  try {
    const result = await pool.query<{ id: string }>(
      `SELECT CAST(r.id AS TEXT) AS id
       FROM remote_agent_workflow_runs r
       WHERE ${[...whereClauses, `r.status = $${String(values.length + 1)}`].join(' AND ')}
       LIMIT 1`,
      [...values, storedStatus]
    );
    return result.rows[0]?.id ?? null;
  } catch (error) {
    // The report must not be replaced by a failure to enrich it.
    getLog().warn({ err: error as Error }, 'workflow_runs_unknown_status_lookup_failed');
    return null;
  }
}

/**
 * Each listed run with its `start_origin`: the binding its `resource_start` metadata names and
 * the cause its start receipt records, read in one query per page. Null for a run no binding
 * started; a binding whose receipt row is gone still names the binding, with no cause.
 */
async function withStartOrigins<R extends Pick<WorkflowRun, 'id' | 'metadata'>>(
  query: IDatabase['query'],
  runs: readonly R[]
): Promise<(R & { start_origin: RunStartOrigin | null })[]> {
  const origins = runs.map(run => readResourceStartOrigin(run.metadata));
  const receiptIds = [
    ...new Set(origins.flatMap(origin => (origin === undefined ? [] : [origin.receiptId]))),
  ];
  const receipts = new Map<string, { source_instance_id: string; source_actor: unknown }>();
  if (receiptIds.length > 0) {
    const result = await query<{ id: string; source_instance_id: string; source_actor: unknown }>(
      `SELECT CAST(id AS TEXT) AS id, source_instance_id, source_actor
         FROM remote_agent_start_receipts
        WHERE id IN (${receiptIds.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
      receiptIds
    );
    for (const row of result.rows) receipts.set(row.id, row);
  }
  return runs.map((run, index) => {
    const origin = origins[index];
    if (origin === undefined) return { ...run, start_origin: null };
    const receipt = receipts.get(origin.receiptId);
    return {
      ...run,
      start_origin: {
        bindingId: origin.bindingId,
        cause:
          receipt === undefined
            ? null
            : storedStartCause({
                id: origin.receiptId,
                sourceInstanceId: receipt.source_instance_id,
                sourceActor: receipt.source_actor,
              }),
      },
    };
  });
}

/**
 * List workflow runs with enriched JOINs for the dashboard Command Center.
 * Supports server-side search, status/date filtering, and offset-based pagination.
 * Returns runs, total matching count, and per-status counts for the filter bar.
 * An unsupported status in the page or its unpaginated counts rejects the whole result.
 */
export async function listDashboardRuns(
  options?: ListDashboardRunsOptions
): Promise<DashboardRunsResult> {
  // Build shared WHERE for both queries
  const listValues: unknown[] = [];
  const whereClauses = buildDashboardWhereClauses(options, listValues);

  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;
  listValues.push(limit);
  const limitParam = `$${String(listValues.length)}`;
  listValues.push(offset);
  const offsetParam = `$${String(listValues.length)}`;

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  // Build count query with the same base filters MINUS the status filter.
  // This lets us compute per-status counts across the full filtered set.
  const countValues: unknown[] = [];
  const countWhereClauses = buildDashboardWhereClauses(
    options ? { ...options, status: undefined } : undefined,
    countValues
  );
  const countWhereStr =
    countWhereClauses.length > 0 ? `WHERE ${countWhereClauses.join(' AND ')}` : '';

  try {
    const [listResult, countResult] = await Promise.all([
      pool.query<DashboardRunRow>(
        dashboardRunsListSql(whereStr, limitParam, offsetParam),
        listValues
      ),
      pool.query<{ status: string; cnt: string }>(
        dashboardRunsCountsSql(countWhereStr),
        countValues
      ),
    ]);

    const counts = {
      all: 0,
      ...(Object.fromEntries(workflowRunStatusSchema.options.map(status => [status, 0])) as Record<
        WorkflowRunStatus,
        number
      >),
    };
    for (const row of countResult.rows) {
      const status = workflowRunStatusSchema.safeParse(row.status);
      // A status this build does not know still names a run, and only then is one read.
      if (!status.success)
        throw new WorkflowStatusReadError(
          await runIdWithUnknownStatus(countWhereClauses, countValues, row.status),
          row.status
        );
      const n = Number(row.cnt);
      counts.all += n;
      counts[status.data] = n;
    }

    // Total for the current filter (with status applied)
    const total = options?.status
      ? dashboardStatuses(options.status).reduce((sum, status) => sum + counts[status], 0)
      : counts.all;

    const activityByRun = await listRunNodeActivity(listResult.rows.map(run => run.id));
    const normalized = listResult.rows.map(run => {
      const activeNodes = activityByRun.get(run.id)?.active ?? [];
      const hasSingleActiveNode = activeNodes.length === 1;
      return normalizeWorkflowRun({
        ...run,
        agents_completed: toCount(run.agents_completed),
        agents_failed: toCount(run.agents_failed),
        agents_total: toCount(run.agents_total),
        active_nodes: activeNodes,
        queued_nodes: activityByRun.get(run.id)?.queued ?? [],
        current_step_name: hasSingleActiveNode ? (activeNodes[0] ?? null) : null,
        current_step_status: hasSingleActiveNode ? ('running' as const) : null,
        total_steps: null,
      });
    });
    const runs = await withStartOrigins(pool.query, normalized);

    return { runs, total, counts };
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err }, 'list_dashboard_runs_failed');
    throw new Error(`Failed to list dashboard runs: ${err.message}`);
  }
}

/** The rows the attention queue reads (see `IWorkflowStore.listAttentionQueueRows`). */
export function listAttentionQueueRows(
  query: IDatabase['query'] = pool.query
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  const stall = validJson(
    'r.metadata',
    getDialect().jsonText('r.metadata', TOOL_CALL_ATTENTION_METADATA_KEY)
  );
  return readAttentionRows(
    query,
    `(r.status = 'paused' OR (r.status = 'running' AND ${stall} IS NOT NULL))`,
    isAttentionQueueRow
  );
}

async function readAttentionRows(
  query: IDatabase['query'],
  where: string,
  keep: (run: Omit<DashboardWorkflowRun, 'start_origin'>) => boolean
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  const result = await query<JoinedWorkflowRunRow>(
    `SELECT r.*, CAST(r.origin AS TEXT) AS origin,
            c.platform_type,
            c.platform_conversation_id AS worker_platform_id,
            pc.platform_conversation_id AS parent_platform_id,
            cb.name AS codebase_name,
            i.key AS item_key,
            i.title AS item_title
     FROM remote_agent_workflow_runs r
     LEFT JOIN remote_agent_conversations c ON r.conversation_id = c.id AND ${notOriginAnchor('c.id')}
     LEFT JOIN remote_agent_conversations pc ON r.parent_conversation_id = pc.id
     LEFT JOIN remote_agent_codebases cb ON r.codebase_id = cb.id
     LEFT JOIN remote_agent_items i ON i.id = r.item_id
     WHERE ${where}
     ORDER BY r.started_at DESC`
  );
  const read: AttentionRead<Omit<DashboardWorkflowRun, 'start_origin'>>[] = [];
  for (const row of result.rows) {
    let run: Omit<DashboardWorkflowRun, 'start_origin'>;
    try {
      run = normalizeWorkflowRun({
        ...row,
        agents_completed: null,
        agents_failed: null,
        agents_total: null,
        active_nodes: [],
        queued_nodes: [],
        current_step_name: null,
        current_step_status: null,
        total_steps: null,
      });
    } catch {
      // Parser errors can quote stored data, including message text.
      getLog().error({ workflowRunId: row.id }, 'attention_run_normalization_failed');
      read.push({ type: 'degraded', reason: 'run_unreadable', runId: row.id });
      continue;
    }
    if (keep(run)) read.push(run);
  }
  const { values, degraded } = splitAttentionRead(read);
  return [...(await withStartOrigins(query, values)), ...degraded];
}

/**
 * List workflow runs with optional filters. Unsupported statuses reject the whole list,
 * as with dashboard and adopting-run lists; no partial result is returned.
 */
export async function listWorkflowRuns(options?: {
  conversationId?: string;
  status?: WorkflowRunStatus | WorkflowRunStatus[];
  limit?: number;
  codebaseId?: string;
  /**
   * Non-enforcing "mine" filter: when set, restrict to runs attributed to this
   * user (`user_id = $N`). Absent → all runs (default visibility stays open).
   */
  userId?: string;
}): Promise<WorkflowRun[]> {
  const whereClauses: string[] = [];
  const values: unknown[] = [];

  if (options?.conversationId) {
    values.push(options.conversationId);
    whereClauses.push(`conversation_id = $${String(values.length)}`);
  }
  if (options?.userId) {
    values.push(options.userId);
    whereClauses.push(`user_id = $${String(values.length)}`);
  }
  if (options?.status !== undefined) {
    const statuses = Array.isArray(options.status) ? options.status : [options.status];
    if (statuses.length > 0) {
      const startIdx = values.length + 1;
      values.push(...statuses);
      const placeholders = statuses.map((_, i) => `$${String(startIdx + i)}`).join(', ');
      whereClauses.push(`status IN (${placeholders})`);
    }
  }
  if (options?.codebaseId) {
    values.push(options.codebaseId);
    whereClauses.push(`remote_agent_workflow_runs.codebase_id = $${String(values.length)}`);
  }

  const limit = options?.limit ?? 50;
  values.push(limit);
  const limitParam = `$${String(values.length)}`;

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  try {
    const result = await pool.query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs ${whereStr} ORDER BY started_at DESC LIMIT ${limitParam}`,
      values
    );
    return result.rows.map(normalizeWorkflowRun);
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_run_list_failed');
    throw new Error(`Failed to list workflow runs: ${err.message}`);
  }
}

/**
 * Open-work candidates (#2747): terminal AND failed AND no run has adopted or superseded
 * the run (the NOT EXISTS closes the row behaviorally when a successor claims it). The shared
 * inbox read applies item ends before its limit. Paused/waiting/cancelled runs are excluded
 * by design: they are live or already judged.
 */
export async function findOpenWorkRuns(
  options?: Parameters<IWorkflowStore['findOpenWorkRuns']>[0]
): Promise<WorkflowRun[]> {
  const values: unknown[] = [];
  let codebaseClause = '';
  if (options?.codebaseId) {
    values.push(options.codebaseId);
    codebaseClause = `AND codebase_id = $${String(values.length)}`;
  }
  const limit = options?.limit === null ? null : (options?.limit ?? 50);
  let limitClause = '';
  if (limit !== null) {
    values.push(limit);
    limitClause = `LIMIT $${String(values.length)}`;
  }

  try {
    const result = await pool.query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs r
       WHERE r.status = 'failed'
         ${codebaseClause}
         AND NOT EXISTS (
           SELECT 1 FROM remote_agent_workflow_runs a
           WHERE a.adopted_from_run_id = r.id
         )
       ORDER BY r.started_at DESC
       ${limitClause}`,
      values
    );
    const runs: WorkflowRun[] = [];
    for (const row of result.rows) {
      try {
        const run = normalizeWorkflowRun(row);
        if (!Number.isFinite(run.started_at.getTime())) throw new Error('Invalid run start time');
        runs.push(run);
      } catch {
        // This inbox returns readable runs only. Omit unreadable candidates; parser errors
        // can quote private stored contents, so log only the run id and failure reason.
        getLog().error({ workflowRunId: row.id }, 'open_work_run_normalization_failed');
      }
    }
    return runs;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_open_work_list_failed');
    throw new Error(`Failed to list open workflow runs: ${err.message}`);
  }
}

/**
 * Runs that adopted or superseded `runId` (#2747) — the reverse direction of
 * `adopted_from_run_id`, same column, no second column. Newest first.
 */
export async function findAdoptingRuns(runId: string): Promise<WorkflowRun[]> {
  try {
    const result = await pool.query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE adopted_from_run_id = $1 ORDER BY started_at DESC',
      [runId]
    );
    return result.rows.map(normalizeWorkflowRun);
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err, runId }, 'db.workflow_run_adopters_lookup_failed');
    throw new Error(`Failed to find adopting runs: ${err.message}`);
  }
}

/** Finished runs some destination was told had paused and is still owed the finish notice for. */
export async function listNotifiedTerminalRuns(): Promise<WorkflowRun[]> {
  const field = (alias: string, key: string): string => getDialect().jsonText(`${alias}.data`, key);
  const baseline = field('e', 'baseline');
  const nonBaseline =
    getDatabaseType() === 'postgresql'
      ? `COALESCE(${baseline}, 'false') <> 'true'`
      : `COALESCE(${baseline}, 0) = 0`;
  const result = await pool.query<WorkflowRunRow>(
    `
    SELECT r.*, CAST(r.origin AS TEXT) AS origin FROM remote_agent_workflow_runs r
    WHERE r.status IN (${TERMINAL_WORKFLOW_STATUSES.map((_, i) => `$${String(i + 1)}`).join(', ')})
      AND EXISTS (SELECT 1 FROM remote_agent_workflow_events e
        WHERE e.workflow_run_id = r.id AND e.event_type = 'attention_notice_sent'
          AND ${nonBaseline} AND ${field('e', 'key')} <> 'terminal'
          AND NOT EXISTS (SELECT 1 FROM remote_agent_workflow_events t
            WHERE t.workflow_run_id = r.id AND t.event_type = 'attention_notice_sent'
              AND ${field('t', 'key')} = 'terminal'
              AND ${field('t', 'destination')} = ${field('e', 'destination')}))`,
    [...TERMINAL_WORKFLOW_STATUSES]
  );
  return result.rows.map(normalizeWorkflowRun);
}
