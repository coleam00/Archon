/**
 * When a failed run's failure is open, and what ends it: the one owner of the stored end
 * (`run_failed: false`, `RUN_FAILED_METADATA_KEY`). The reads of `item-stops.ts` list the
 * failures these predicates hold open, and the writes that end a run end them here.
 */
import { observesItemRecorded, RUN_FAILED_METADATA_KEY } from '@archon/workflows/schemas/item-role';
import { RUN_STOP_REASON_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { getDatabaseType, getDialect } from './connection';
import { recordedText, stepRun } from './item-step';
import { mergeMetadata } from './metadata-merge';
import type { TransactionQuery as Query } from './resource-slots';
import { runsOfOneFailure } from './run-repairs';
import { sqlInList } from './sql-in-list';
import { normalizeMetadata } from './workflow-run-normalization';

/** The stored `run_failed` value that says a failure ended, as `recordedText` reads it. */
const endedValue = (): string => (getDatabaseType() === 'sqlite' ? '0' : "'false'");

/**
 * SQL true when the failure of run `alias` has ended: its `run_failed` is `false`
 * (`RUN_FAILED_METADATA_KEY`, which says who writes it).
 */
export function failureEnded(alias: string): string {
  const same = getDatabaseType() === 'sqlite' ? 'IS' : 'IS NOT DISTINCT FROM';
  return `${recordedText(`${alias}.metadata`, RUN_FAILED_METADATA_KEY)} ${same} ${endedValue()}`;
}

/**
 * SQL true when run `alias` moved its item on by starting, so it ends the stops of the steps
 * before it: any step (`stepRun`), but one whose failure ended and that an earlier step
 * outlasted. That earlier step ended after this one started, so nothing answered the stop it can
 * have left, and this run has no entry of its own to show in its place. A run whose failure
 * ended reads the same while it is failed and once a person abandoned it. An earlier run whose
 * own failure ended leaves no stop, so it outlasts none. On SQLite, which records seconds, a step
 * that ended in the second this one started outlasts it, so a tie shows the stop.
 */
export function movedItemOn(alias: string): string {
  return `${stepRun(alias)} AND NOT (${failureEnded(alias)} AND EXISTS (
           SELECT 1 FROM remote_agent_workflow_runs o
            WHERE o.item_id = ${alias}.item_id AND o.id <> ${alias}.id AND ${stepRun('o')}
              AND ${startedAfter(alias, 'o', getDialect().rowOrderTieBreaker)}
              AND (o.completed_at IS NULL OR o.completed_at >= ${alias}.started_at)
              AND NOT (${failureEnded('o')})))`;
}

/**
 * SQL true for a failed top-level run on an item whose failure has not ended. These are the
 * predicate of `idx_workflow_runs_open_failures` (`open-failures-index.ts`, `000_combined.sql`),
 * term for term: SQLite uses a partial index only when the read states its predicate as written.
 */
export function unendedItemFailure(alias: string): string {
  const differs = getDatabaseType() === 'sqlite' ? 'IS NOT' : 'IS DISTINCT FROM';
  return `${alias}.item_id IS NOT NULL AND ${alias}.status = 'failed' AND ${alias}.parent_run_id IS NULL
             AND ${recordedText(`${alias}.metadata`, RUN_FAILED_METADATA_KEY)} ${differs} ${endedValue()}`;
}

/** SQL for the reason run `alias` recorded for stopping, or NULL. */
export const stopReason = (alias: string): string =>
  recordedText(`${alias}.metadata`, `${RUN_STOP_REASON_METADATA_KEY}.reason`);

/** SQL true unless run `alias` failed with an unknown outcome, which only its resume or abandon ends. */
export const outcomeKnown = (alias: string): string =>
  `COALESCE(${stopReason(alias)}, '') <> 'outcome_unknown'`;

/** SQL true unless failed run `alias` has a scheduled resume, which moves it on by itself. */
export const noScheduledResume = (alias: string): string =>
  `${recordedText(`${alias}.metadata`, 'scheduled_resume.resumeAt')} IS NULL`;

/**
 * SQL true when run `alias` is an open failure on an item: a failed top-level run whose failure
 * has not ended, with no scheduled resume and an outcome that is not unknown. The one rule for
 * which failures on an item attention lists, as a stop or as a failed run. Nothing else on the
 * item is asked: a later step, an open ask or an open wait hides none. A repair of it that waits
 * or runs does (`failuresUnderRepair`), which `workflows/listed-stops.ts` holds back.
 */
export function openItemFailure(alias: string): string {
  return `${unendedItemFailure(alias)}
             AND ${outcomeKnown(alias)} AND ${noScheduledResume(alias)}`;
}

/**
 * SQL true when run `later` closes the failure of run `failed` on no item: a top-level run of
 * the same workflow on no item in the same project that started after it. That covers a restart
 * and the next scheduled run alike.
 */
export function laterRunOfSameWork(later: string, failed: string, tie: string): string {
  const same = getDatabaseType() === 'sqlite' ? 'IS' : 'IS NOT DISTINCT FROM';
  return `${later}.workflow_name = ${failed}.workflow_name
             AND ${failed}.item_id IS NULL AND ${later}.item_id IS NULL
             AND ${later}.parent_run_id IS NULL
             AND ${later}.codebase_id ${same} ${failed}.codebase_id
             AND ${startedAfter(later, failed, tie)}`;
}

/** SQL true when run `later` started after run `earlier`, in the order the stops use. */
export function startedAfter(later: string, earlier: string, tie: string): string {
  return `${later}.started_at >= ${earlier}.started_at
             AND (${later}.started_at > ${earlier}.started_at
               OR (${later}.started_at = ${earlier}.started_at AND ${later}.${tie} > ${earlier}.${tie}))`;
}

/**
 * Record on the failed top-level runs `which` matches that their failure ended: the one writer
 * of `run_failed: false`. `which` numbers its parameters from $1, and `params` are exactly those
 * it names, so the statement that reads the rows names every parameter it is given (PostgreSQL
 * rejects an unreferenced one).
 */
async function endFailures(query: Query, which: string, params: readonly unknown[]): Promise<void> {
  const runs = 'remote_agent_workflow_runs';
  const where = `${runs}.status = 'failed' AND ${runs}.parent_run_id IS NULL
        AND NOT (${failureEnded(runs)}) AND ${which}`;
  const patch = JSON.stringify({ [RUN_FAILED_METADATA_KEY]: false });
  await mergeMetadata(
    { table: runs, where, params },
    `UPDATE ${runs} SET metadata = ${getDialect().jsonMerge('metadata', params.length + 1)}
      WHERE ${where}`,
    [...params, patch],
    { query }
  );
}

/**
 * Inside the write that ends run `runId`, end the failures on its item that its end answers. A
 * completed step ends every one, whichever workflow failed: the item moved on. "Later" is this
 * write's to say, as it ends the runs that are failed when it commits: no clocks are compared. A
 * completed run that observes the item is no step, and a run that failed moved nothing on: each
 * ends only the failures it is one with (`runsOfOneFailure`), so of a run and its restarts the
 * last to fail is the one entry. A failure with an unknown outcome is left to its resume or abandon.
 */
export async function endFailuresAfter(
  query: Query,
  runId: string,
  ended: 'completed' | 'failed'
): Promise<void> {
  const row = (
    await query<EndedRunRow>(
      'SELECT item_id, parent_run_id, metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [runId]
    )
  ).rows[0];
  if (row === undefined || row.item_id === null || row.parent_run_id !== null) return;
  const metadata = normalizeMetadata(row.metadata, { workflowRunId: runId });
  const params: unknown[] = [row.item_id];
  const runs = 'remote_agent_workflow_runs';
  const onItem = `${runs}.item_id = $1 AND ${outcomeKnown(runs)}`;
  if (ended === 'completed' && !observesItemRecorded(metadata))
    return endFailures(query, onItem, params);
  const same = (await runsOfOneFailure(query, [runId])).get(runId) ?? [];
  const others = [...same].filter(id => id !== runId);
  if (others.length === 0) return;
  await endFailures(query, `${onItem} AND ${runs}.id IN (${sqlInList(params, others)})`, params);
}

interface EndedRunRow {
  item_id: string | null;
  parent_run_id: string | null;
  metadata: unknown;
}

/**
 * Inside the write that abandons the failed runs `ids`, end their failures, one with an unknown
 * outcome included: a person closed them.
 */
export async function endAbandonedFailures(query: Query, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const params: unknown[] = [];
  await endFailures(query, `remote_agent_workflow_runs.id IN (${sqlInList(params, ids)})`, params);
}

/**
 * Before deleting runs, end the failures on no item that a deleted run closed
 * (`laterRunOfSameWork`): without that run the old failure would be listed again. A failure on
 * an item needs no such write: what closes it stored its end.
 */
export async function closeRunFailuresBefore(query: Query, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const params: unknown[] = [];
  const runs = 'remote_agent_workflow_runs';
  await endFailures(
    query,
    `EXISTS (
          SELECT 1 FROM ${runs} n
           WHERE n.id IN (${sqlInList(params, ids)})
             AND ${laterRunOfSameWork('n', runs, getDialect().rowOrderTieBreaker)})`,
    params
  );
}
