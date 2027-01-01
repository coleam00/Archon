import { tellOperator } from '@archon/paths/operator-warning';
import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
/**
 * Point reads of workflow runs: lookups by id, conversation, parent and
 * worker platform id. Re-exported from the `./workflows` entry.
 */
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import {
  LIVE_WORKFLOW_STATUSES,
  RESUMABLE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
} from '@archon/workflows/schemas/workflow-run';
import { getDatabaseType, getDialect, pool } from './connection';
import type { TransactionQuery } from './resource-slots';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { getLog, storeFailure } from './workflow-run-shared';
import { readWorkflowRunStatus } from './workflow-run-status';
import { sqlInList } from './sql-in-list';
import { isNotAUuid } from './not-a-uuid';

/**
 * Whether other Archon homes can open the database (see `IWorkflowStore.canBeShared`): a SQLite
 * one is a file in this home.
 */
export const canBeShared = (): boolean => getDatabaseType() === 'postgresql';

export async function getWorkflowRun(id: string): Promise<WorkflowRun | null> {
  try {
    const result = await pool.query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
      [id]
    );
    const row = result.rows[0];
    return row ? normalizeWorkflowRun(row) : null;
  } catch (error) {
    if (isNotAUuid(error)) return null;
    throw storeFailure(error, 'db.workflow_run_get_failed', 'Failed to get workflow run');
  }
}

/** Ids per query, below SQLite's and PostgreSQL's bound-parameter limits. */
const RUN_ID_CHUNK = 1000;

/** The runs with these ids, in no particular order; an id with no row is absent. */
export async function getWorkflowRunsByIds(ids: readonly string[]): Promise<WorkflowRun[]> {
  const unique = [...new Set(ids)];
  const runs: WorkflowRun[] = [];
  try {
    for (let start = 0; start < unique.length; start += RUN_ID_CHUNK) {
      const chunk = unique.slice(start, start + RUN_ID_CHUNK);
      const params: unknown[] = [];
      const result = await pool.query<WorkflowRunRow>(
        `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id IN (${sqlInList(params, chunk)})`,
        params
      );
      runs.push(...result.rows.map(row => normalizeWorkflowRun(row)));
    }
    return runs;
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_runs_by_ids_failed',
      'Failed to get workflow runs by id',
      { count: unique.length },
      { withholdError: true }
    );
  }
}

/**
 * The items the runs with these ids belong to, each once: each run's root's item, as
 * `readRunItemId` reads it, so a `workflow:` child names its parent's item. Only the ids and
 * `item_id` are read, so a run whose row does not normalize (an unreadable origin, say) still
 * names its item.
 */
export async function getWorkflowRunItemIds(ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  const items = new Set<string>();
  for (let start = 0; start < unique.length; start += RUN_ID_CHUNK) {
    const chunk = unique.slice(start, start + RUN_ID_CHUNK);
    const params: unknown[] = [];
    const placeholders = sqlInList(params, chunk);
    const result = await pool.query<{ item_id: string }>(
      `WITH RECURSIVE up(id, parent_run_id, item_id) AS (
         SELECT id, parent_run_id, item_id FROM remote_agent_workflow_runs
          WHERE id IN (${placeholders})
         UNION
         SELECT p.id, p.parent_run_id, p.item_id FROM remote_agent_workflow_runs p
           JOIN up u ON p.id = u.parent_run_id)
       SELECT DISTINCT item_id FROM up WHERE parent_run_id IS NULL AND item_id IS NOT NULL`,
      params
    );
    for (const row of result.rows) items.add(String(row.item_id));
  }
  return [...items];
}

export async function getWorkflowRunForAttention(
  id: string
): Promise<AttentionRead<WorkflowRun> | null> {
  const result = await pool.query<WorkflowRunRow>(
    'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  const row = result.rows[0];
  if (!row) return null;
  try {
    return normalizeWorkflowRun(row);
  } catch {
    // Parser errors can include private stored contents.
    getLog().error({ workflowRunId: id }, 'attention_run_normalization_failed');
    return { type: 'degraded', reason: 'run_unreadable', runId: id };
  }
}

/**
 * Find the newest run with `metadata.isolation_env_id === envId` for container
 * listing. A null result only means no metadata match; cleanup reads the checkout's
 * holders (`readCheckoutHolders`) before removing an environment.
 */
export async function getRunByIsolationEnvId(envId: string): Promise<WorkflowRun | null> {
  const extract = getDialect().jsonText('metadata', ISOLATION_ENV_ID_METADATA_KEY);
  const result = await pool
    .query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
     WHERE ${extract} = $1
     ORDER BY started_at DESC LIMIT 1`,
      [envId]
    )
    .catch((error: unknown) => {
      throw storeFailure(
        error,
        'db.workflow_run_get_by_isolation_env_failed',
        `Failed to look up run for isolation env ${envId}`,
        { envId }
      );
    });
  const row = result.rows[0];
  return row ? normalizeWorkflowRun(row) : null;
}

export async function getRunIdsByIsolationEnvId(envId: string): Promise<string[]> {
  const extract = getDialect().jsonText('metadata', ISOLATION_ENV_ID_METADATA_KEY);
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM remote_agent_workflow_runs WHERE ${extract} = $1 ORDER BY id`,
    [envId]
  );
  return result.rows.map(row => row.id);
}

/**
 * Find runs in a codebase whose id starts with `idPrefix` (e.g. the 8-char
 * short id shown in listings), newest first. Returns every match, so a caller
 * can name the runs an ambiguous prefix matches and say how many. Scoped to `codebaseId` in the query, so it never crosses
 * projects. Run ids are UUIDs, so `idPrefix` is rejected unless it's within the
 * UUID charset — that keeps it out of LIKE-wildcard territory (`%` / `_`).
 */
export async function findWorkflowRunsByIdPrefix(
  idPrefix: string,
  codebaseId: string
): Promise<WorkflowRun[]> {
  if (idPrefix.length === 0 || !/^[0-9a-fA-F-]+$/.test(idPrefix)) return [];
  try {
    const result = await pool.query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE codebase_id = $1 AND CAST(id AS TEXT) LIKE $2 ORDER BY started_at DESC',
      [codebaseId, `${idPrefix.toLowerCase()}%`]
    );
    return result.rows.map(normalizeWorkflowRun);
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_run_find_by_prefix_failed',
      'Failed to find workflow runs by id prefix'
    );
  }
}

export { WorkflowStatusReadError } from './workflow-run-status';

export async function getWorkflowRunStatus(id: string): Promise<WorkflowRunStatus | null> {
  const result = await pool
    .query<{ status: string }>('SELECT status FROM remote_agent_workflow_runs WHERE id = $1', [id])
    .catch((error: unknown) => {
      throw storeFailure(
        error,
        'db.workflow_run_get_status_failed',
        'Failed to get workflow run status'
      );
    });
  const row = result.rows[0];
  if (!row) return null;
  return readWorkflowRunStatus(id, row.status);
}

export async function getActiveWorkflowRun(
  conversationId: string,
  codebaseId?: string
): Promise<WorkflowRun | null> {
  try {
    const result = await pool.query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
       WHERE (conversation_id = $1 OR parent_conversation_id = $2) AND status = 'running'
       ${codebaseId ? 'AND codebase_id = $3' : ''}
       ORDER BY started_at DESC LIMIT 1`,
      codebaseId ? [conversationId, conversationId, codebaseId] : [conversationId, conversationId]
    );
    const row = result.rows[0];
    return row ? normalizeWorkflowRun(row) : null;
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_run_get_active_failed',
      'Failed to get active workflow run'
    );
  }
}

/**
 * Find the newest paused run associated with a conversation, optionally within a project.
 * Used by the message handler to give the chat agent the open pause as context for
 * the turn (#2565).
 * Non-throwing: returns null on DB error so the caller can fall through to normal routing.
 */
export async function getPausedWorkflowRun(
  conversationId: string,
  codebaseId?: string
): Promise<WorkflowRun | null> {
  try {
    const result = await pool.query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
       WHERE (conversation_id = $1 OR parent_conversation_id = $2) AND status = 'paused'
       ${codebaseId ? 'AND codebase_id = $3' : ''}
       ORDER BY started_at DESC LIMIT 1`,
      codebaseId ? [conversationId, conversationId, codebaseId] : [conversationId, conversationId]
    );
    const row = result.rows[0];
    return row ? normalizeWorkflowRun(row) : null;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, conversationId }, 'db.workflow_run_get_paused_failed');
    tellOperator(
      `Whether a run paused in this conversation could not be read, so the agent is not told of one: ${err.message}`
    );
    return null;
  }
}

/**
 * `FROM` text that joins to the tables before it the rows of `table`, as `alias`, that `where`
 * matches, looked up again for each row before them, so the read costs what those rows cost and not
 * what the table does. SQLite never reorders a CROSS JOIN, and takes `index` by name. PostgreSQL
 * reorders one, and misjudges how few rows these reads start from, so `OFFSET 0` keeps the lookup
 * a subquery of its own.
 */
export function seekEach(table: string, alias: string, where: string, index?: string): string {
  return getDatabaseType() === 'sqlite'
    ? `CROSS JOIN ${table} ${alias}${index === undefined ? '' : getDialect().indexedBy(index)} ON ${where}`
    : `CROSS JOIN LATERAL (SELECT * FROM ${table} ${alias} WHERE ${where} OFFSET 0) ${alias}`;
}

/**
 * The runs a scoped read decides on, as `FROM` text that reads them as `r`: those `candidates`
 * select as `scoped_id`. The candidates come first (`seekEach`): given `r.id IN (...)` beside an OR
 * of statuses, SQLite's planner chose the status index past a handful of ids and read the history.
 */
export function scopedRuns(candidates: readonly string[]): string {
  return `(${candidates.join(' UNION ')}) scoped
     ${seekEach('remote_agent_workflow_runs', 'r', 'r.id = scoped.scoped_id')}`;
}

/** The runs `ids` name, as a candidate of `scopedRuns`. `ids` names at least one. */
export function runsById(params: unknown[], ids: readonly string[]): string {
  return `SELECT id AS scoped_id FROM remote_agent_workflow_runs
            WHERE id IN (${sqlInList(params, ids)})`;
}

/**
 * The term that keeps a run read to live runs: `status IN (<LIVE_WORKFLOW_STATUSES>)`, on
 * `alias.status` when given. Every writer holds `status` to `workflowRunStatusSchema`, so it
 * selects the same rows as `NOT IN (<terminal statuses>)`.
 * It is stated positively for both planners. Postgres estimates a `NOT IN` it has no statistics
 * for as nearly every row, and so scans a restored or bulk-loaded history until it is analyzed.
 * It is the predicate of the live-run partial indexes (`idx_workflow_runs_live`,
 * `idx_workflow_runs_live_path`), and SQLite uses a partial index only when the query repeats
 * its terms as written, list order included.
 */
export function liveRunCondition(alias?: string): string {
  const statuses = LIVE_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ');
  return `${alias === undefined ? '' : `${alias}.`}status IN (${statuses})`;
}

/**
 * A read of the runs that occupy the slots and checkouts they were admitted to: every live
 * run, then every ended run a run hold keeps (`remote_agent_run_holds`), ordered by `orderBy`
 * over the selected columns. `select(held, from)` writes one half's `SELECT ... FROM <from>`
 * and its joins, reading the run as `alias` and selecting `held` (a SQL boolean) as its own
 * column. A compound SELECT orders by result column names, so each column `orderBy` names is
 * selected under that name (`w.id AS id`). The held half reads each held run by its key: the
 * hold rows are few, so neither half reads the run history. PostgreSQL plans an array of ids
 * as index probes where it may hash-join an IN subquery against every run.
 */
export function occupyingRunsSql(
  alias: string,
  select: (held: 'TRUE' | 'FALSE', from: string) => string,
  orderBy: string
): string {
  const runs = `remote_agent_workflow_runs ${alias}`;
  const heldIds = 'SELECT run_id FROM remote_agent_run_holds';
  const isHeld =
    getDatabaseType() === 'postgresql' ? `= ANY(ARRAY(${heldIds}))` : `IN (${heldIds})`;
  return `${select('FALSE', runs)}
      WHERE ${liveRunCondition(alias)}
     UNION ALL
     ${select('TRUE', runs)}
      WHERE ${alias}.id ${isHeld} AND NOT ${liveRunCondition(alias)}
      ORDER BY ${orderBy}`;
}

/**
 * Find every run spawned as a child of `parentRunId` (#2121 Phase 2), oldest
 * first. Callers filter further by `metadata.parent_node_id` (a parent may have
 * several `workflow:` nodes) or by status (the abandon cascade cancels
 * non-terminal children).
 */
export async function findChildRuns(parentRunId: string): Promise<WorkflowRun[]> {
  try {
    const result = await pool.query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE parent_run_id = $1 ORDER BY started_at ASC',
      [parentRunId]
    );
    return result.rows.map(row => normalizeWorkflowRun(row));
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_run_find_children_failed',
      'Failed to find child workflow runs',
      { parentRunId }
    );
  }
}

/**
 * Safety cap on the `parent_run_id` walk. The load-time and runtime cycle guards
 * prevent creating a cyclic run tree, but a hand-edited DB must never hang the
 * walk — deeper than the runtime depth cap (5) so a legitimately deep-but-bounded
 * tree still resolves fully.
 */
const MAX_RUN_ANCESTRY_DEPTH = 32;

/**
 * Walk `parent_run_id` from `runId` up to the root, returning ancestors nearest
 * first (the immediate parent at index 0). Depth-capped and cycle-safe (a
 * repeated id stops the walk). Used by the runtime cycle guard.
 */
export async function getRunAncestry(runId: string): Promise<WorkflowRun[]> {
  const ancestors: WorkflowRun[] = [];
  const seen = new Set<string>([runId]);
  let current = await getWorkflowRun(runId);
  let depth = 0;
  while (current?.parent_run_id && depth < MAX_RUN_ANCESTRY_DEPTH) {
    const parentId = current.parent_run_id;
    if (seen.has(parentId)) break; // cyclic data — stop rather than loop forever
    const parent = await getWorkflowRun(parentId);
    if (!parent) break; // parent deleted (ON DELETE SET NULL orphan) — chain ends
    ancestors.push(parent);
    seen.add(parentId);
    current = parent;
    depth++;
  }
  return ancestors;
}

/**
 * Whether a run executes in this conversation as its own transcript: a hidden
 * worker conversation, or a CLI run's conversation. A foreground run started from
 * a chat executes in that chat (`conversation_id = parent_conversation_id`), and
 * the chat stays its owner's, so it does not count.
 */
export async function isRunTranscriptConversation(conversationId: string): Promise<boolean> {
  const result = await pool.query<{ found: number }>(
    `SELECT 1 AS found FROM remote_agent_workflow_runs
     WHERE conversation_id = $1
       AND (parent_conversation_id IS NULL OR parent_conversation_id <> conversation_id)
     LIMIT 1`,
    [conversationId]
  );
  return result.rows.length > 0;
}

export async function listConversationDetachBlockers(
  query: TransactionQuery,
  conversationId: string
): Promise<readonly Pick<WorkflowRun, 'id' | 'status'>[]> {
  const result = await query<{ id: string; status: string }>(
    `SELECT id, status FROM remote_agent_workflow_runs
     WHERE (conversation_id = $1 OR parent_conversation_id = $1)
       AND (status NOT IN (${TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ')})
            OR status IN (${RESUMABLE_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ')}))
     ORDER BY id`,
    [conversationId]
  );
  return result.rows.map(row => ({ ...row, status: readWorkflowRunStatus(row.id, row.status) }));
}
