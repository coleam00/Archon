/**
 * Internals shared by the workflow-run database modules. Siblings import these
 * directly; the `./workflows` entry does not re-export them.
 */
import { createLogger } from '@archon/paths';
import { WORKTREE_REMOVAL_OWNER } from '@archon/isolation/types';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { getDialect } from './connection';
import type { TransactionQuery } from './resource-slots';
import { parseJsonObject } from './workflow-run-normalization';
import { readWorkflowRunStatus } from './workflow-run-status';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.workflows');
  return cachedLog;
}

export function normalizeMetadata(raw: unknown): Record<string, unknown> {
  return parseJsonObject(raw) ?? {};
}

/**
 * Read one run row for a read-merge-write of its metadata. SQLite holds its write lock
 * from BEGIN, so the merge acts on the row it read.
 */
export async function lockedRunRow(
  query: TransactionQuery,
  id: string
): Promise<{ status: WorkflowRunStatus; metadata: unknown } | undefined> {
  const result = await query<{ status: string; metadata: unknown }>(
    `SELECT status, metadata FROM remote_agent_workflow_runs WHERE id = $1${getDialect().rowLock()}`,
    [id]
  );
  const row = result.rows[0];
  return row ? { ...row, status: readWorkflowRunStatus(id, row.status) } : undefined;
}

/**
 * The start side of the checkout lease: true when the checkout the run in
 * `remote_agent_workflow_runs` starts from (its path, or `$2`) has worktree records and none
 * is active, or one is being removed (`withCheckoutRemoval` holds its claim). No start may
 * use it. Every transition that moves a run onto its checkout reads this one fragment, in
 * the transaction that moves it: a pending run's claim and its refusal inline, a resume and
 * a fan-out child's recovery through `runCheckoutReleased`.
 */
export function claimCheckoutReleased(): string {
  return `EXISTS (
            SELECT 1 FROM remote_agent_isolation_environments e
             WHERE e.provider = 'worktree'
               AND e.codebase_id = remote_agent_workflow_runs.codebase_id
               AND e.working_path = COALESCE(remote_agent_workflow_runs.working_path, CAST($2 AS TEXT))
             GROUP BY e.working_path
            HAVING SUM(CASE WHEN e.status = 'active' THEN 1 ELSE 0 END) = 0
                OR SUM(CASE WHEN e.status = 'active' AND ${getDialect().jsonText('e.metadata', WORKTREE_REMOVAL_OWNER)} IS NOT NULL THEN 1 ELSE 0 END) > 0
          )`;
}

/**
 * Whether run `id`'s checkout is released (`claimCheckoutReleased`). The checkout's records
 * are locked first, in their own statement, so a removal claim waits for this transaction:
 * either the claim committed before and is read here, or it lands after the transition
 * commits and the lease's holder read inside the claim sees the run. Without the lock, a
 * PostgreSQL READ COMMITTED snapshot could let an uncommitted transition and the claim pass
 * each other. SQLite's write transaction gives the same order, and `rowLock` is empty
 * there. Callers lock the run row first; removal locks only the records.
 */
export async function runCheckoutReleased(query: TransactionQuery, id: string): Promise<boolean> {
  await query(
    `SELECT e.id FROM remote_agent_isolation_environments e
       JOIN remote_agent_workflow_runs r ON r.id = $1
      WHERE e.provider = 'worktree'
        AND e.codebase_id = r.codebase_id
        AND e.working_path = r.working_path
      ORDER BY e.id${getDialect().rowLock('e')}`,
    [id]
  );
  const { rows } = await query<{ released: boolean | number }>(
    `SELECT ${claimCheckoutReleased()} AS released FROM remote_agent_workflow_runs WHERE id = $1`,
    [id, null]
  );
  return Boolean(rows[0]?.released);
}

/** SQL fragment reading an integer from a JSON column at a dotted key path. */
export function jsonIntExtract(col: string, path: string): string {
  return `CAST(${getDialect().jsonText(col, path)} AS INTEGER)`;
}
