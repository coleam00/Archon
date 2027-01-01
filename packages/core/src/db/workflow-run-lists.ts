/**
 * List and dashboard queries over workflow runs: the dashboard, the attention
 * queue's rows, filtered lists, the run list and the health check.
 * Re-exported from the `./workflows` entry.
 */
import type { EndedRuns, EndedRunsQuery } from '@archon/workflows/run-ended-list';
import {
  RunListCursorError,
  type ListedRunRead,
  type OpenRunCandidate,
  type RunListQuery,
} from '@archon/workflows/run-list';
import type { ItemPullRequest } from '@archon/workflows/schemas/item-pull-request';
import { noRunCounts, type RunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import {
  isAttentionDegraded,
  splitAttentionRead,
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
import type { IDatabase } from './adapters/types';
import { getDatabaseType, getDialect, pool } from './connection';
import { listItemPullRequests } from './item-changes';
import { storedStartCause } from './item-step';
import { listRunNodeActivity } from './workflow-events';
import { notOriginAnchor } from './workflow-origin-anchor';
import {
  normalizeWorkflowRun,
  readWorkflowRunOrigin,
  type WorkflowRunRow,
} from './workflow-run-normalization';
import { runsById, scopedRuns } from './workflow-run-reads';
import { getLog, runEndedAt, storeFailure, validJson } from './workflow-run-shared';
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
 * `runs` is the text that reads the runs as `r`: the table, with its `indexedBy` clause when the
 * read forces an index, or `scopedRuns`. `columns` are what one read selects besides.
 */
const joinedRunSelect = (
  runs = 'remote_agent_workflow_runs r',
  columns: readonly string[] = []
): string => `SELECT r.*, CAST(r.origin AS TEXT) AS origin,
                ${columns.map(column => `${column},`).join(' ')}
                c.platform_type,
                c.platform_conversation_id AS worker_platform_id,
                pc.platform_conversation_id AS parent_platform_id,
                cb.name AS codebase_name,
                i.key AS item_key,
                i.title AS item_title
         FROM ${runs}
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
      sql: `${joinedRunSelect(`remote_agent_workflow_runs r${indexed.list}`)}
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

/** The pull request of each listed run's item, read in one query per page. */
async function pullRequestOfItem(
  runs: readonly AttentionRead<DashboardWorkflowRun>[]
): Promise<(run: DashboardWorkflowRun) => ItemPullRequest | null> {
  const itemIds = splitAttentionRead(runs).values.flatMap(run => run.item_id ?? []);
  const byItem = await listItemPullRequests([...new Set(itemIds)]);
  return run => (run.item_id == null ? null : (byItem.get(run.item_id) ?? null));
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

    const counts = noRunCounts();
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
    throw storeFailure(error, 'list_dashboard_runs_failed', 'Failed to list dashboard runs');
  }
}

/** The read behind `listAttentionQueueRows`, named so a test can explain it. */
export function attentionQueueRowsSql(params: unknown[], runIds?: readonly string[]): string {
  const stall = validJson(
    'r.metadata',
    getDialect().jsonText('r.metadata', TOOL_CALL_ATTENTION_METADATA_KEY)
  );
  const select =
    runIds === undefined
      ? `${joinedRunSelect()} WHERE`
      : `${joinedRunSelect(scopedRuns([runsById(params, runIds)]))} WHERE r.id = scoped.scoped_id AND`;
  return `${select} (r.status = 'paused' OR (r.status = 'running' AND ${stall} IS NOT NULL))
     ORDER BY r.started_at DESC, r.${getDialect().rowOrderTieBreaker} DESC`;
}

/**
 * The rows the attention queue reads (see `IWorkflowStore.listAttentionQueueRows`); with
 * `runIds`, those of the runs it names.
 */
export async function listAttentionQueueRows(
  query: IDatabase['query'] = pool.query,
  runIds?: readonly string[]
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  if (runIds?.length === 0) return [];
  const params: unknown[] = [];
  const rows = await readJoinedRuns(query, attentionQueueRowsSql(params, runIds), params);
  return rows.filter(row => isAttentionDegraded(row) || isAttentionQueueRow(row));
}

/** The runs a `joinedRunSelect` statement reads, each row that does not normalize reported in its place. */
async function readJoinedRuns(
  query: IDatabase['query'],
  sql: string,
  params: unknown[] = []
): Promise<AttentionRead<DashboardWorkflowRun>[]> {
  return (await query<JoinedWorkflowRunRow>(sql, params)).rows.map(readJoinedRun);
}

/** `row` as the run it stores, or, when it does not normalize, the report in its place. */
function readJoinedRun<R extends JoinedWorkflowRunRow>(
  row: R
): AttentionRead<ReturnType<typeof normalizeWorkflowRun<R & RunNodeColumns>>> {
  try {
    const run = normalizeWorkflowRun({ ...row, active_nodes: [], queued_nodes: [] });
    // Only a corrupt SQLite TEXT gives a time that is none; every reader formats these.
    for (const time of [run.started_at, run.completed_at, run.last_activity_at])
      if (time !== null && Number.isNaN(time.getTime())) throw new Error('Invalid run time');
    return run;
  } catch {
    // Parser errors can quote stored data, including message text.
    getLog().error({ workflowRunId: row.id }, 'attention_run_normalization_failed');
    return { type: 'degraded', reason: 'run_unreadable', runId: row.id };
  }
}

/** What a listed run shows of its nodes; a read that folds no node events leaves both empty. */
type RunNodeColumns = Pick<DashboardWorkflowRun, 'active_nodes' | 'queued_nodes'>;

/** A run's place in the run list, as `RunPosition` spells it. */
interface PositionColumns {
  id: string;
  position_started_at: string;
}

/**
 * The SQL of the run list's one order (`@archon/workflows/run-list`): newest start first, then
 * highest id. `position` is the start as the text a place carries, `before` the condition that a
 * row comes after the place in two parameters. SQLite's column is that text already; PostgreSQL
 * writes its microseconds, which a `Date` would drop.
 */
function runListOrder(): {
  by: string;
  position: string;
  before: (at: string, id: string) => string;
} {
  const postgres = getDatabaseType() === 'postgresql';
  return {
    by: 'r.started_at DESC, r.id DESC',
    position: `${
      postgres
        ? `to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
        : 'r.started_at'
    } AS position_started_at`,
    before: (at, id) =>
      `(r.started_at, r.id) < (${postgres ? `${at}::timestamptz, ${id}::uuid` : `${at}, ${id}`})`,
  };
}

/**
 * The run list's page. The ids are chosen first, from an index alone, and only their rows are
 * read whole: a sort of whole rows would carry each run's metadata through it. Each status is a
 * range of its index that is already in order, so the first `limit` of each hold the page,
 * however many runs have the status. Without statistics SQLite would walk every newer run
 * instead, so a status forces its index. Exported so a plan test asserts the SQL that ships.
 */
export function listRunsSql(query: RunListQuery): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const bind = (value: unknown): string => `$${String(params.push(value))}`;
  const order = runListOrder();
  let ids: string;
  if ('ids' in query) ids = sqlInList(params, query.ids);
  else {
    const { codebaseId, statuses, after } = query;
    const scope = [
      ...(codebaseId === undefined ? [] : [`r.codebase_id = ${bind(codebaseId)}`]),
      ...(after === undefined ? [] : [order.before(bind(after.startedAt), bind(after.id))]),
    ];
    const limit = bind(query.limit);
    const first = (terms: string[], indexed = ''): string =>
      `SELECT r.id, r.started_at FROM remote_agent_workflow_runs r${indexed}
        ${terms.length > 0 ? `WHERE ${terms.join(' AND ')}` : ''}
        ORDER BY ${order.by} LIMIT ${limit}`;
    const byStatus = getDialect().indexedBy(statusIndex(codebaseId));
    const ranges =
      statuses === undefined
        ? [first(scope)]
        : [...new Set(statuses)].map(status =>
            first([`r.status = ${bind(status)}`, ...scope], byStatus)
          );
    ids = `SELECT r.id FROM (${ranges
      .map((range, at) => `SELECT * FROM (${range}) range_${String(at)}`)
      .join(' UNION ALL ')}) r ORDER BY ${order.by} LIMIT ${limit}`;
  }
  return {
    sql: `${joinedRunSelect(undefined, ['i.project_key AS item_project_key', order.position])}
         WHERE r.id IN (${ids})
         ORDER BY ${order.by}`,
    params,
  };
}

/** The index over the runs in one status, newest start first, of one project or of all. */
const statusIndex = (codebaseId: string | undefined): string =>
  codebaseId === undefined
    ? 'idx_workflow_runs_status_started'
    : 'idx_workflow_runs_codebase_status_started';

/** The runs `query` names, each with its place (see `IRunListStore.listRuns`). */
export async function listRuns(query: RunListQuery): Promise<ListedRunRead[]> {
  if ('ids' in query && query.ids.length === 0) return [];
  const { sql, params } = listRunsSql(query);
  let rows: readonly (JoinedWorkflowRunRow &
    PositionColumns & { item_project_key: string | null })[];
  try {
    ({ rows } = await pool.query<(typeof rows)[number]>(sql, params));
  } catch (error) {
    // SQLSTATE class 22, a value that is not of its type: only `after` comes from a caller.
    const { code } = error as { code?: unknown };
    if (
      typeof code === 'string' &&
      code.startsWith('22') &&
      !('ids' in query) &&
      query.after !== undefined
    )
      throw new RunListCursorError({ cause: error });
    throw error;
  }
  const reads = rows.map(({ position_started_at: startedAt, ...row }) => ({
    position: { startedAt, id: row.id },
    run: readJoinedRun(row),
  }));
  const readable = splitAttentionRead(reads.map(read => read.run)).values;
  const activity = await listRunNodeActivity(readable.map(run => run.id));
  const listed = (await withStartOrigins(readable)).map(run => {
    const { active, queued } = activity.get(run.id) ?? { active: [], queued: [] };
    return { ...run, active_nodes: active, queued_nodes: queued };
  });
  const byId = new Map(listed.map(run => [run.id, run]));
  const pullRequestOf = await pullRequestOfItem(readable);
  return reads.map(({ position, run }) => ({
    position,
    run: isAttentionDegraded(run)
      ? run
      : {
          ...(byId.get(run.id) ?? { ...run, start_origin: null }),
          item_pull_request: pullRequestOf(run),
        },
  }));
}

/** How many runs a scope has in each status (see `IRunListStore.countRuns`). */
export async function countRuns({ codebaseId }: { codebaseId?: string }): Promise<RunCounts> {
  const { rows } = await pool.query<{ status: string; cnt: string }>(
    `SELECT r.status, COUNT(*) AS cnt FROM remote_agent_workflow_runs r
      ${codebaseId === undefined ? '' : 'WHERE r.codebase_id = $1'}
      GROUP BY r.status`,
    codebaseId === undefined ? [] : [codebaseId]
  );
  const counts = noRunCounts();
  for (const { status: stored, cnt } of rows) {
    const status = workflowRunStatusSchema.safeParse(stored);
    counts.all += Number(cnt);
    if (status.success) counts[status.data] += Number(cnt);
  }
  return counts;
}

/** The failed runs nobody took over (see `IRunListStore.listOpenRunCandidates`). */
export async function listOpenRunCandidates({
  codebaseId,
}: {
  codebaseId?: string;
}): Promise<OpenRunCandidate[]> {
  const order = runListOrder();
  const { rows } = await pool.query<
    PositionColumns & {
      item_id: string | null;
      parent_run_id: string | null;
      item_has_end: boolean | number;
    }
  >(
    `SELECT r.id, r.item_id, r.parent_run_id, ${order.position},
            EXISTS (SELECT 1 FROM remote_agent_item_ends e WHERE e.item_id = r.item_id) AS item_has_end
       FROM remote_agent_workflow_runs r${getDialect().indexedBy(statusIndex(codebaseId))}
      WHERE r.status = 'failed'
        ${codebaseId === undefined ? '' : 'AND r.codebase_id = $1'}
        AND NOT EXISTS (
          SELECT 1 FROM remote_agent_workflow_runs a WHERE a.adopted_from_run_id = r.id
        )
      ORDER BY ${order.by}`,
    codebaseId === undefined ? [] : [codebaseId]
  );
  return rows.map(row => ({
    position: { startedAt: row.position_started_at, id: row.id },
    itemId: row.item_id,
    parentRunId: row.parent_run_id,
    itemHasEnd: Boolean(row.item_has_end),
  }));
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
      sql: `${joinedRunSelect(`remote_agent_workflow_runs r${indexed}`)}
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
  const pullRequestOf = await pullRequestOfItem(runs);
  return {
    runs: runs.map(run =>
      isAttentionDegraded(run) ? run : { ...run, item_pull_request: pullRequestOf(run) }
    ),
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
    throw storeFailure(error, 'db.workflow_run_list_failed', 'Failed to list workflow runs');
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
    throw storeFailure(
      error,
      'db.workflow_run_adopters_lookup_failed',
      'Failed to find adopting runs',
      { runId }
    );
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
