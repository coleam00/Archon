/**
 * List and dashboard queries over workflow runs: the dashboard, the attention
 * queue's rows, filtered lists, the open-work inbox and the health check.
 * Re-exported from the `./workflows` entry.
 */
import type { EndedRuns, EndedRunsQuery } from '@archon/workflows/run-ended-list';
import {
  isAttentionDegraded,
  type AttentionRead,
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
import { getLog, runEndedAt, validJson } from './workflow-run-shared';
import { WorkflowStatusReadError } from './workflow-run-status';
import { sqlInList } from './sql-in-list';

export async function getRunningWorkflows(): Promise<
  { id: string; conversation_id: string | null; workflow_name: string }[]
> {
  try {
    const result = await pool.query<{
      id: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      user_id: string | null;
      origin: unknown;
      workflow_name: string;
    }>(
      "SELECT id, conversation_id, parent_conversation_id, user_id, CAST(origin AS TEXT) AS origin, workflow_name FROM remote_agent_workflow_runs WHERE status = 'running' ORDER BY started_at ASC LIMIT 100",
      []
    );
    return result.rows.map(row => ({
      id: row.id,
      workflow_name: row.workflow_name,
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

/** Whether run `r` ended at or after the time in parameter `$n`. */
function endedSince(n: number): string {
  // `datetime()` reads the parameter in the whole seconds SQLite stores an end in, so a run
  // that ended in the second the window opens is in it.
  const from =
    getDatabaseType() === 'postgresql' ? `$${String(n)}::timestamptz` : `datetime($${String(n)})`;
  return `${runEndedAt('r')} >= ${from}`;
}

/**
 * Build WHERE clauses shared between the list and count queries.
 * Returns the clauses array and values array (mutated in place).
 */
function buildDashboardWhereClauses(
  options: ListDashboardRunsOptions,
  values: unknown[]
): string[] {
  const whereClauses: string[] = [];

  if (options.status) {
    whereClauses.push(`r.status IN (${sqlInList(values, dashboardStatuses(options.status))})`);
  }
  if (options.codebaseId) {
    values.push(options.codebaseId);
    whereClauses.push(`r.codebase_id = $${String(values.length)}`);
  }
  if (options.parentRunIds !== undefined) {
    values.push(JSON.stringify(options.parentRunIds));
    const parameter = `$${String(values.length)}`;
    const parents =
      getDatabaseType() === 'postgresql'
        ? `SELECT value::uuid FROM json_array_elements_text(${parameter}::json) AS parents(value)`
        : `SELECT value FROM json_each(${parameter})`;
    whereClauses.push(`r.parent_run_id IN (${parents})`);
  }
  if (options.excludeLeafStatuses?.length) {
    whereClauses.push(
      `(r.status NOT IN (${sqlInList(values, options.excludeLeafStatuses)}) OR EXISTS (SELECT 1 FROM remote_agent_workflow_runs child WHERE child.parent_run_id = r.id))`
    );
  }
  if (options.search) {
    values.push(options.search);
    const text = `$${String(values.length)}`;
    // A substring function, not LIKE, so `%` and `_` are literal. SQLite's lower() folds ASCII
    // only; the "C" collation makes PostgreSQL's do the same, whatever the database's locale.
    const position = (column: string): string =>
      getDatabaseType() === 'postgresql'
        ? `strpos(lower(${column} COLLATE "C"), lower(${text}::text COLLATE "C"))`
        : `instr(lower(${column}), lower(${text}))`;
    // Subqueries, not joins: the counts read this clause too, and they join nothing.
    whereClauses.push(`(${position('r.workflow_name')} > 0
           OR ${position('r.user_message')} > 0
           OR ${position('CAST(r.id AS TEXT)')} = 1
           OR r.codebase_id IN (SELECT id FROM remote_agent_codebases WHERE ${position('name')} > 0)
           OR r.item_id IN (SELECT id FROM remote_agent_items WHERE ${position('key')} > 0 OR ${position('title')} > 0))`);
  }
  if (options.after) {
    values.push(options.after.toISOString());
    whereClauses.push(
      `${getDialect().instant('r.started_at')} >= ${getDialect().instant(`$${String(values.length)}`)}`
    );
  }
  if (options.before) {
    values.push(options.before.toISOString());
    whereClauses.push(
      `${getDialect().instant('r.started_at')} < ${getDialect().instant(`$${String(values.length)}`)}`
    );
  }
  if (options.endedAfter) {
    whereClauses.push(`r.status IN (${sqlInList(values, TERMINAL_WORKFLOW_STATUSES)})`);
    whereClauses.push(endedSince(values.push(options.endedAfter.toISOString())));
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

/**
 * A run (`r`) with the names a list shows beside it: its conversations, project and item.
 * `indexed` is the run table's `indexedBy` clause, when the read forces an index.
 */
const joinedRunSelect = (indexed = ''): string => `SELECT r.*, CAST(r.origin AS TEXT) AS origin,
                c.platform_type,
                c.platform_conversation_id AS worker_platform_id,
                pc.platform_conversation_id AS parent_platform_id,
                cb.name AS codebase_name,
                i.key AS item_key,
                i.title AS item_title
         FROM remote_agent_workflow_runs r${indexed}
         LEFT JOIN remote_agent_conversations c ON r.conversation_id = c.id AND ${notOriginAnchor('c.id')}
         LEFT JOIN remote_agent_conversations pc ON r.parent_conversation_id = pc.id
         LEFT JOIN remote_agent_codebases cb ON r.codebase_id = cb.id
         LEFT JOIN remote_agent_items i ON i.id = r.item_id`;

/**
 * The indexes the reads of `dashboardRunsSql` name. Without statistics SQLite walks the
 * start-time index for a filtered page, past every newer run that does not match, so a filter
 * that has an index of its own forces it (`indexedBy`).
 */
function dashboardIndexes(options: ListDashboardRunsOptions): { list: string; counts: string } {
  if (options.endedAfter) {
    const ended = getDialect().indexedBy('idx_workflow_runs_ended');
    return { list: ended, counts: ended };
  }
  const byStatus = options.codebaseId && options.status;
  return {
    list: byStatus ? getDialect().indexedBy('idx_workflow_runs_codebase_status_started') : '',
    counts: '',
  };
}

/**
 * The two reads of `listDashboardRuns`. `list` is one page of the matching runs, newest first;
 * runs that started together keep one fixed order, so no page repeats or skips one. `counts` is
 * how many match in each status, with the status filter dropped on purpose so the filter bar can
 * show what is not currently selected. It selects no id: grouping by status names no run, so an
 * unfiltered count reads one index alone. Exported so a plan test asserts the SQL that ships
 * instead of a copy of it.
 */
export function dashboardRunsSql(options: ListDashboardRunsOptions = {}): {
  list: { sql: string; params: unknown[] };
  counts: { sql: string; params: unknown[]; whereClauses: string[] };
} {
  const where = (clauses: string[]): string =>
    clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const indexed = dashboardIndexes(options);
  const listParams: unknown[] = [];
  const listWhere = where(buildDashboardWhereClauses(options, listParams));
  const limit = listParams.push(options.limit ?? 50);
  const offset = listParams.push(options.offset ?? 0);
  const countParams: unknown[] = [];
  const whereClauses = buildDashboardWhereClauses({ ...options, status: undefined }, countParams);
  return {
    list: {
      sql: `${joinedRunSelect(indexed.list)}
         ${listWhere}
         ORDER BY r.started_at DESC, r.${getDialect().rowOrderTieBreaker} DESC
         LIMIT $${String(limit)} OFFSET $${String(offset)}`,
      params: listParams,
    },
    counts: {
      sql: `SELECT r.status, COUNT(*) AS cnt
         FROM remote_agent_workflow_runs r${indexed.counts}
         ${where(whereClauses)}
         GROUP BY r.status`,
      params: countParams,
      whereClauses,
    },
  };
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
  runs: readonly R[]
): Promise<(R & { start_origin: RunStartOrigin | null })[]> {
  const origins = runs.map(run => readResourceStartOrigin(run.metadata));
  const receiptIds = [
    ...new Set(origins.flatMap(origin => (origin === undefined ? [] : [origin.receiptId]))),
  ];
  const receipts = new Map<string, { source_instance_id: string; source_actor: unknown }>();
  if (receiptIds.length > 0) {
    const params: unknown[] = [];
    const result = await pool.query<{
      id: string;
      source_instance_id: string;
      source_actor: unknown;
    }>(
      `SELECT CAST(id AS TEXT) AS id, source_instance_id, source_actor
         FROM remote_agent_start_receipts
        WHERE id IN (${sqlInList(params, receiptIds)})`,
      params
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
  const { list, counts: counting } = dashboardRunsSql(options);

  try {
    const [listResult, countResult] = await Promise.all([
      pool.query<JoinedWorkflowRunRow>(list.sql, list.params),
      pool.query<{ status: string; cnt: string }>(counting.sql, counting.params),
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
          await runIdWithUnknownStatus(counting.whereClauses, counting.params, row.status),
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
    const normalized = listResult.rows.map(run =>
      normalizeWorkflowRun({
        ...run,
        active_nodes: activityByRun.get(run.id)?.active ?? [],
        queued_nodes: activityByRun.get(run.id)?.queued ?? [],
      })
    );
    const runs = await withStartOrigins(normalized);

    return { runs, total, counts };
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err }, 'list_dashboard_runs_failed');
    throw new Error(`Failed to list dashboard runs: ${err.message}`);
  }
}

/** The rows the attention queue reads (see `IWorkflowStore.listAttentionQueueRows`). */
export async function listAttentionQueueRows(
  query: IDatabase['query'] = pool.query
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  const stall = validJson(
    'r.metadata',
    getDialect().jsonText('r.metadata', TOOL_CALL_ATTENTION_METADATA_KEY)
  );
  const rows = await readJoinedRuns(
    query,
    `${joinedRunSelect()}
     WHERE (r.status = 'paused' OR (r.status = 'running' AND ${stall} IS NOT NULL))
     ORDER BY r.started_at DESC`
  );
  return rows.filter(row => isAttentionDegraded(row) || isAttentionQueueRow(row));
}

/** The runs a `joinedRunSelect` statement reads, each row that does not normalize reported in its place. */
async function readJoinedRuns(
  query: IDatabase['query'],
  sql: string,
  params: unknown[] = []
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  const result = await query<JoinedWorkflowRunRow>(sql, params);
  return result.rows.map(row => {
    try {
      return normalizeWorkflowRun({ ...row, active_nodes: [], queued_nodes: [] });
    } catch {
      // Parser errors can quote stored data, including message text.
      getLog().error({ workflowRunId: row.id }, 'attention_run_normalization_failed');
      return { type: 'degraded', reason: 'run_unreadable', runId: row.id };
    }
  });
}

/**
 * How a run ended, as SQL: `failed` is `runSaysFailed` and `named` is `namedOutcomeOf` having
 * one (`@archon/workflows/run-ended-list`); the store conformance suite holds the pairs
 * together. Literals, not parameters: each is the predicate of its partial `index`, which both
 * databases use only for a query that states it. Without statistics SQLite prefers the status
 * index, which reads every completed run, so the reads force theirs (`indexedBy`): SQLite then
 * fails the query outright if the predicate and the index ever disagree.
 */
const ENDED_AS = {
  failed: {
    predicate: "(r.status = 'failed' OR (r.status = 'completed' AND r.outcome = 'failed'))",
    index: 'idx_workflow_runs_ended_failed',
  },
  named: {
    predicate: "r.status = 'completed' AND r.outcome IS NULL AND r.completed_outcome IS NOT NULL",
    index: 'idx_workflow_runs_ended_named',
  },
} as const;

/**
 * The three reads of `listEndedRuns`: the page, how many match, and the count of each named
 * outcome. Exported so a plan test asserts the SQL that ships.
 */
export function endedRunsSql({ since, codebaseId, limit, ending }: EndedRunsQuery): {
  page: { sql: string; params: unknown[] };
  total: { sql: string; params: unknown[] };
  named: { sql: string; params: unknown[] };
} {
  const endedAt = runEndedAt('r');
  const params: unknown[] = [since.toISOString()];
  let inWindow = endedSince(params.length);
  if (codebaseId !== undefined)
    inWindow += ` AND r.codebase_id = $${String(params.push(codebaseId))}`;
  const matching = [...params];
  const { predicate, index } = ENDED_AS[ending.kind];
  const indexed = getDialect().indexedBy(index);
  let where = `${predicate} AND ${inWindow}`;
  if (ending.kind === 'named')
    where += ` AND r.completed_outcome = $${String(matching.push(ending.outcome))}`;
  return {
    page: {
      sql: `${joinedRunSelect(indexed)}
         WHERE ${where}
         ORDER BY ${endedAt} DESC, r.id
         LIMIT $${String(matching.length + 1)}`,
      params: [...matching, limit],
    },
    total: {
      sql: `SELECT COUNT(*) AS cnt FROM remote_agent_workflow_runs r${indexed} WHERE ${where}`,
      params: matching,
    },
    named: {
      sql: `SELECT r.completed_outcome AS outcome, COUNT(*) AS cnt
         FROM remote_agent_workflow_runs r${getDialect().indexedBy(ENDED_AS.named.index)}
         WHERE ${ENDED_AS.named.predicate} AND ${inWindow}
         GROUP BY r.completed_outcome
         ORDER BY COUNT(*) DESC, r.completed_outcome`,
      params,
    },
  };
}

/** The runs that ended since a time, one way (see `IEndedRunStore.listEndedRuns`). */
export async function listEndedRuns(query: EndedRunsQuery): Promise<EndedRuns> {
  const { page, total, named } = endedRunsSql(query);
  const [runs, counted, outcomes] = await Promise.all([
    readJoinedRuns(pool.query, page.sql, page.params),
    pool.query<{ cnt: string }>(total.sql, total.params),
    pool.query<{ outcome: string; cnt: string }>(named.sql, named.params),
  ]);
  return {
    runs,
    total: Number(counted.rows[0]?.cnt ?? 0),
    namedOutcomes: outcomes.rows.map(row => ({ outcome: row.outcome, runs: Number(row.cnt) })),
  };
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
    if (statuses.length > 0) whereClauses.push(`status IN (${sqlInList(values, statuses)})`);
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
  const params: unknown[] = [];
  const result = await pool.query<WorkflowRunRow>(
    `
    SELECT r.*, CAST(r.origin AS TEXT) AS origin FROM remote_agent_workflow_runs r
    WHERE r.status IN (${sqlInList(params, TERMINAL_WORKFLOW_STATUSES)})
      AND EXISTS (SELECT 1 FROM remote_agent_workflow_events e
        WHERE e.workflow_run_id = r.id AND e.event_type = 'attention_notice_sent'
          AND ${nonBaseline} AND ${field('e', 'key')} <> 'terminal'
          AND NOT EXISTS (SELECT 1 FROM remote_agent_workflow_events t
            WHERE t.workflow_run_id = r.id AND t.event_type = 'attention_notice_sent'
              AND ${field('t', 'key')} = 'terminal'
              AND ${field('t', 'destination')} = ${field('e', 'destination')}))`,
    params
  );
  return result.rows.map(normalizeWorkflowRun);
}
