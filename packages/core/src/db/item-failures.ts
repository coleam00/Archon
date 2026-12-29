/**
 * When a failed run's failure is open, and what ends it: the one owner of the stored end
 * (`run_failed: false`, `RUN_FAILED_METADATA_KEY`). The reads of `item-stops.ts` list the
 * failures these predicates hold open, and the writes that end a run end them here. It also owns
 * which step an item stands at (`standingStep`), since an ended failure can give up that place.
 */
import {
  observesItemRecorded,
  OUTLASTED_BY_METADATA_KEY,
  RUN_FAILED_METADATA_KEY,
} from '@archon/workflows/schemas/item-role';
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

const outlastedBy = (alias: string): string =>
  recordedText(`${alias}.metadata`, OUTLASTED_BY_METADATA_KEY);

/**
 * SQL true when step `alias` gave its place on the item to the run that outlasted it: its failure
 * ended, so it has no entry of its own, and that run ended after it started, so nothing answered
 * what that run left.
 */
export function gavePlace(alias: string): string {
  return `${failureEnded(alias)} AND ${outlastedBy(alias)} IS NOT NULL`;
}

/**
 * SQL for the id, as text, of the step the item `itemIdSql` names stands at, the one step whose
 * stop attention can list when that stop is no failure: its newest step by start time, on SQLite,
 * which records it to the second, by insertion order within a second; or the run that step gave
 * its place to (`gavePlace`). NULL when a step deleted since was newer (`moved_on_at`).
 */
export function standingStep(itemIdSql: string): string {
  const tie = getDialect().rowOrderTieBreaker;
  return `(SELECT CASE
             WHEN EXISTS (SELECT 1 FROM remote_agent_items i
                           WHERE i.id = l.item_id
                             AND (i.moved_on_at > l.started_at
                               OR (i.moved_on_at = l.started_at AND i.moved_on_tie > l.${tie}))) THEN NULL
             WHEN ${gavePlace('l')} THEN ${outlastedBy('l')}
             ELSE CAST(l.id AS TEXT) END
            FROM remote_agent_workflow_runs l
           WHERE l.item_id = ${itemIdSql} AND ${stepRun('l')}
           ORDER BY l.started_at DESC, l.${tie} DESC LIMIT 1)`;
}

/**
 * Inside the write that completes step `runId`, or cancels it while live, record on its item's
 * newest step that this run outlasted it (`OUTLASTED_BY_METADATA_KEY`). That the newer step
 * already exists is the fact, so no clocks are compared: a step this end starts comes after it.
 * The last run to end is the one recorded. A run that fails records nothing: its failure is an
 * entry of its own.
 */
export async function recordOutlasted(query: Query, runId: string): Promise<void> {
  const runs = 'remote_agent_workflow_runs';
  const where = `${runs}.id <> $1 AND ${runs}.id = (
    SELECT l.id FROM ${runs} e JOIN ${runs} l ON l.item_id = e.item_id
     WHERE e.id = $1 AND ${stepRun('e')} AND ${stepRun('l')}
     ORDER BY l.started_at DESC, l.${getDialect().rowOrderTieBreaker} DESC LIMIT 1)`;
  await mergeMetadata(
    { table: runs, where, params: [runId] },
    `UPDATE ${runs} SET metadata = ${getDialect().jsonMerge('metadata', 2)} WHERE ${where}`,
    [runId, JSON.stringify({ [OUTLASTED_BY_METADATA_KEY]: runId })],
    { query }
  );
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

/** SQL true when run `alias` failed at launch, before its first node. */
export const failedAtLaunch = (alias: string): string =>
  `COALESCE(${stopReason(alias)}, '') = 'launch_failed'`;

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
function startedAfter(later: string, earlier: string, tie: string): string {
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
 * Inside the write that records an operator's end on item `itemId`, end its failures: a person
 * closed them, so a step that starts on the item later lists none again. The two an end does not
 * close are left: one with an unknown outcome, and a run that failed at launch, which stays
 * listed past its item's end (`isRunFailureHidden`).
 */
export async function endFailuresOnEndedItem(query: Query, itemId: string): Promise<void> {
  const runs = 'remote_agent_workflow_runs';
  await endFailures(
    query,
    `${runs}.item_id = $1 AND ${outcomeKnown(runs)} AND NOT (${failedAtLaunch(runs)})`,
    [itemId]
  );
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
