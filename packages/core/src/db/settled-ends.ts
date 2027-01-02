/**
 * The marks that say a background pass is finished with how a run ended, so the pass reads only
 * live and newly ended runs however many the install has kept. Each is a column of the run that
 * holds the `completed_at` of the end its pass is finished with. It holds that value and not a
 * flag: a run that resumes and ends again has another `completed_at`, whichever binary wrote it,
 * so it is unsettled again. The `attention_notice_sent` ledger stays the only record of what was
 * told, and a mark is only ever derived from it: a missing one costs one more look at the ledger.
 */
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { getDatabaseType, getDialect } from './connection';
import { sqlInList } from './sql-in-list';

/** The item tracker's mark and that of push notices. */
export type SettledEndColumn = 'tracker_settled_end' | 'push_settled_end';

/** Runs marked in one write. A mark rewrites its whole row, so an old history is marked in steps. */
export const SETTLE_LIMIT = 200;

/**
 * How old an end is before it is marked. SQLite keeps `completed_at` to the second, and a run that
 * ends twice in one second must not find its second end already marked.
 */
const SETTLE_AGE_MS = 60_000;

/**
 * SQL true when the pass of `column` is not finished with run `alias`, live runs included, since
 * one has no `completed_at`. The predicate of that column's partial index, term for term: SQLite
 * uses a partial index only when the read states its predicate as written.
 */
export function unsettledEnd(alias: string, column: SettledEndColumn): string {
  const differs = getDatabaseType() === 'sqlite' ? 'IS NOT' : 'IS DISTINCT FROM';
  return `(${alias}.${column} IS NULL OR ${alias}.${column} ${differs} ${alias}.completed_at)`;
}

/** SQL true when run `alias` has ended. */
export const endedRun = (params: unknown[], alias: string): string =>
  `${alias}.status IN (${sqlInList(params, TERMINAL_WORKFLOW_STATUSES)})`;

/** SQL true when run `alias` ended long enough ago to be marked. */
export function endedLongAgo(params: unknown[], alias: string): string {
  const before = `$${String(params.push(new Date(Date.now() - SETTLE_AGE_MS).toISOString()))}`;
  const { instant } = getDialect();
  return `(${endedRun(params, alias)} AND ${instant(`${alias}.completed_at`)} <= ${instant(before)})`;
}

/**
 * The write that marks the runs `ids`, each only while it is still ended as `endedLongAgo` says and
 * `owesNothing` (SQL over the run `r`) holds, since it may have resumed since it was read.
 */
export function settleEndsSql(
  params: unknown[],
  column: SettledEndColumn,
  ids: readonly string[],
  owesNothing: string
): string {
  return `UPDATE remote_agent_workflow_runs AS r SET ${column} = completed_at
      WHERE r.id IN (${sqlInList(params, ids)}) AND ${endedLongAgo(params, 'r')} AND ${owesNothing}`;
}
