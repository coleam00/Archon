/**
 * When a failed run's failure is open, and what ends it: the one owner of the stored end
 * (`run_failed: false`, `RUN_FAILED_METADATA_KEY`). The reads of `item-stops.ts` list the failures
 * these predicates hold open, and the writes that end a run end them here, with the refused
 * restarts that were to repair them. It also owns which step an item stands at (`standingStep`),
 * since an ended failure can give up that place.
 */
import {
  observesItemRecorded,
  OUTLASTED_BY_METADATA_KEY,
  readRunTimer,
  RUN_FAILED_METADATA_KEY,
  RUN_TIMER_METADATA_KEY,
  type RunTimer,
} from '@archon/workflows/schemas/item-role';
import { RESTART_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { RUN_STOP_REASON_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { getDatabase, getDatabaseType, getDialect } from './connection';
import { recordedText, stepRun, storedStartCause } from './item-step';
import { mergeMetadata } from './metadata-merge';
import type { TransactionQuery as Query } from './resource-slots';
import { retryingReceiptSql } from './retry-chain';
import { runsOfOneFailure } from './run-repairs';
import { sqlInList } from './sql-in-list';
import { takeRefusedStartTurn } from './take-turn';
import { closeWithdrawnBinding } from './withdraw-binding';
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
  return unendedFailure(alias, 'IS NOT NULL');
}

/** The same for a run on no item, and the predicate of `idx_workflow_runs_open_failures_no_item`. */
export function unendedNoItemFailure(alias: string): string {
  return unendedFailure(alias, 'IS NULL');
}

function unendedFailure(alias: string, item: 'IS NULL' | 'IS NOT NULL'): string {
  const differs = getDatabaseType() === 'sqlite' ? 'IS NOT' : 'IS DISTINCT FROM';
  return `${alias}.item_id ${item} AND ${alias}.status = 'failed' AND ${alias}.parent_run_id IS NULL
             AND ${recordedText(`${alias}.metadata`, RUN_FAILED_METADATA_KEY)} ${differs} ${endedValue()}`;
}

/** SQL for the reason run `alias` recorded for stopping, or NULL. */
export const stopReason = (alias: string): string =>
  recordedText(`${alias}.metadata`, `${RUN_STOP_REASON_METADATA_KEY}.reason`);

/**
 * SQL true when run `alias` failed with an unknown outcome. The predicate of
 * `idx_workflow_runs_outcome_unknown`, term for term, as for `unendedItemFailure`.
 */
export const unknownOutcome = (alias: string): string =>
  `${alias}.status = 'failed' AND ${stopReason(alias)} = 'outcome_unknown'`;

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
 * or runs does (`runsUnderRepair`), which `workflows/listed-stops.ts` holds back.
 */
export function openItemFailure(alias: string): string {
  return `${unendedItemFailure(alias)}
             AND ${outcomeKnown(alias)} AND ${noScheduledResume(alias)}`;
}

/**
 * SQL true when run `alias` is an open failure on no item, by the same terms as `openItemFailure`.
 * Such a failure ends with the runs it is one failure with, and with its timer's next run that
 * completes (`endFailuresAfter`); no other run of its workflow ends it.
 */
export function openNoItemFailure(alias: string): string {
  return `${unendedNoItemFailure(alias)}
             AND ${outcomeKnown(alias)} AND ${noScheduledResume(alias)}`;
}

/** SQL for the pair that names the timer of run `alias` (`RUN_TIMER_METADATA_KEY`), each NULL for none. */
export function timerColumns(alias: string): [sourceInstanceId: string, bindingId: string] {
  const column = (key: keyof RunTimer): string =>
    recordedText(`${alias}.metadata`, `${RUN_TIMER_METADATA_KEY}.${key}`);
  return [column('sourceInstanceId'), column('bindingId')];
}

/** A refused restart nothing answered, with the runs of the failure it was to repair. */
interface RefusedRestart {
  receiptId: string;
  bindingId: string;
  repairs: ReadonlySet<string>;
}

/** Every refused restart nothing answered, each with the runs that are one failure with its run. */
async function refusedRestarts(query: Query): Promise<RefusedRestart[]> {
  // People restart runs, so these are few; the actor is JSON text that only its reader reads.
  const { rows } = await query<{ receipt_id: string; binding_id: string; source_actor: unknown }>(
    `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, r.source_actor
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.preparation_status = 'rejected' AND r.source_instance_id = $1
        AND NOT EXISTS (${retryingReceiptSql})
      ORDER BY b.receipt_id, b.binding_id`,
    [RESTART_SOURCE_ACTOR]
  );
  const restarts = rows.flatMap(row => {
    const cause = storedStartCause({
      id: row.receipt_id,
      sourceInstanceId: RESTART_SOURCE_ACTOR,
      sourceActor: row.source_actor,
    });
    return cause?.kind === 'restart'
      ? [{ receiptId: row.receipt_id, bindingId: row.binding_id, of: cause.runId }]
      : [];
  });
  const failures = await runsOfOneFailure(query, [...new Set(restarts.map(({ of }) => of))]);
  return restarts.map(({ of, ...start }) => ({
    ...start,
    repairs: failures.get(of) ?? new Set([of]),
  }));
}

/**
 * Take the turns of the refused restarts that ending the failures of `runs` closes. A write that
 * locks those runs before it ends their failures calls this first: a retry and a withdrawal take
 * the turn and then lock the run the start restarts, so this keeps their order.
 */
export async function takeRefusedRestartTurns(
  query: Query,
  runs: readonly { id: string }[]
): Promise<void> {
  if (runs.length === 0) return;
  for (const { repairs, ...start } of await refusedRestarts(query))
    if (runs.some(({ id }) => repairs.has(id))) await takeRefusedStartTurn(query, start);
}

/**
 * Close the refused restarts of the failed runs `where` matches, whose failures are about to end: a
 * restart repairs a failure, so it is no missing step once that failure is closed. Any other start
 * such a run caused that was refused is one, and stays. They are recorded as withdrawn with nobody
 * named, since what closed them is the end of the failure. The runs are looked up among those the
 * few refused restarts name, never by listing every failure that ends.
 */
async function closeRefusedRestarts(
  query: Query,
  where: string,
  params: readonly unknown[]
): Promise<void> {
  const restarts = await refusedRestarts(query);
  if (restarts.length === 0) return;
  const all: unknown[] = [...params];
  const named = sqlInList(all, [...new Set(restarts.flatMap(({ repairs }) => [...repairs]))]);
  const { rows } = await query<{ id: string }>(
    `SELECT CAST(id AS TEXT) AS id FROM remote_agent_workflow_runs
      WHERE ${where} AND remote_agent_workflow_runs.id IN (${named})`,
    all
  );
  const closing = restarts.filter(({ repairs }) => rows.some(({ id }) => repairs.has(id)));
  // Every turn before the first withdrawal, which locks the failed run (`takeRefusedRestartTurns`).
  for (const start of closing) await takeRefusedStartTurn(query, start);
  for (const { receiptId, bindingId } of closing)
    await closeWithdrawnBinding(query, { receiptId, bindingId, from: 'refused', act: null });
}

/**
 * Record on the failed top-level runs `which` matches that their failure ended, and close their
 * refused restarts first (`closeRefusedRestarts`): the one writer of `run_failed: false`. `which`
 * numbers its parameters from $1, and `params` are exactly those it names, so the statement that
 * reads the rows names every parameter it is given (PostgreSQL rejects an unreferenced one).
 */
async function endFailures(query: Query, which: string, params: readonly unknown[]): Promise<void> {
  const runs = 'remote_agent_workflow_runs';
  const where = `${runs}.status = 'failed' AND ${runs}.parent_run_id IS NULL
        AND NOT (${failureEnded(runs)}) AND ${which}`;
  await closeRefusedRestarts(query, where, params);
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
 * End the failures of `timer` on no item that `which` matches. They are found by the timer's two
 * values, never by id: a timer can have thousands.
 */
async function endTimerFailures(query: Query, timer: RunTimer, which: string): Promise<void> {
  const [source, binding] = timerColumns('remote_agent_workflow_runs');
  await endFailures(query, `${which} AND ${source} = $1 AND ${binding} = $2`, [
    timer.sourceInstanceId,
    timer.bindingId,
  ]);
}

/**
 * Inside the write that ends run `runId`, end the failures its end answers. "Later" is this
 * write's to say, as it ends the runs that are failed when it commits: no clocks are compared.
 * Every run ends the failures it is one with (`runsOfOneFailure`), so of a run and its restarts
 * the last to fail is the one entry. A completed step also ends every failure on its item,
 * whichever workflow failed: the item moved on. A completed run that observes the item is no step.
 * A completed run of a timer also ends that timer's failures on no item. A failure with an unknown
 * outcome is left to its resume or abandon.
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
  if (row === undefined || row.parent_run_id !== null) return;
  const runs = 'remote_agent_workflow_runs';
  const same = (await runsOfOneFailure(query, [runId])).get(runId) ?? [];
  const others = [...same].filter(id => id !== runId);
  if (others.length > 0) {
    const params: unknown[] = [];
    const ids = sqlInList(params, others);
    await endFailures(query, `${outcomeKnown(runs)} AND ${runs}.id IN (${ids})`, params);
  }
  if (ended !== 'completed') return;
  const metadata = normalizeMetadata(row.metadata, { workflowRunId: runId });
  if (row.item_id !== null && !observesItemRecorded(metadata))
    await endFailures(query, `${outcomeKnown(runs)} AND ${runs}.item_id = $1`, [row.item_id]);
  const timer = readRunTimer(metadata);
  if (timer !== undefined)
    await endTimerFailures(query, timer, `${unendedNoItemFailure(runs)} AND ${outcomeKnown(runs)}`);
}

/**
 * See `IStartAcceptanceStore.readFailureCarrier`. A completed run that was created after run
 * `runId` did its work again, and decides: one that failed with an unknown outcome stays open then,
 * so an open failure alone does not show that work is left. One created before it is work that
 * run `runId` was itself doing again, and says nothing.
 */
export async function readFailureCarrier(runId: string): Promise<string | null> {
  const query: Query = (sql, params) => getDatabase().query(sql, params);
  const same = (await runsOfOneFailure(query, [runId])).get(runId) ?? [];
  const others = [...same].filter(id => id !== runId);
  if (others.length === 0) return null;
  const tie = getDialect().rowOrderTieBreaker;
  const params: unknown[] = [runId];
  const { rows } = await query<{ id: string; status: string }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.status FROM remote_agent_workflow_runs r
       JOIN remote_agent_workflow_runs f ON f.id = $1
      WHERE r.id IN (${sqlInList(params, others)})
        AND ((r.status = 'completed'
            AND (r.started_at > f.started_at OR (r.started_at = f.started_at AND r.${tie} > f.${tie})))
          OR (r.status = 'failed' AND r.parent_run_id IS NULL AND NOT (${failureEnded('r')})))
      ORDER BY r.completed_at DESC, r.${tie} DESC`,
    params
  );
  return rows.some(row => row.status === 'completed') ? null : (rows[0]?.id ?? null);
}

interface EndedRunRow {
  item_id: string | null;
  parent_run_id: string | null;
  metadata: unknown;
}

/**
 * Inside the write that abandons the runs `abandoned`, end the failures of the failed top-level
 * ones, one with an unknown outcome included: a person closed them. One that is an open failure of
 * a timer closes every open failure of that timer, since they are one entry; the other runs stay
 * failed. A run whose failure had already ended closes nothing else.
 */
export async function endAbandonedFailures(
  query: Query,
  abandoned: readonly { id: string }[]
): Promise<void> {
  if (abandoned.length === 0) return;
  const params: unknown[] = [];
  const list = sqlInList(
    params,
    abandoned.map(run => run.id)
  );
  const runs = 'remote_agent_workflow_runs';
  const [source, binding] = timerColumns('r');
  // Read before the failures end, which is what says each was open.
  const timers = await query<{ source: string; binding: string }>(
    `SELECT DISTINCT ${source} AS source, ${binding} AS binding FROM ${runs} r
      WHERE r.id IN (${list}) AND ${openNoItemFailure('r')} AND ${source} IS NOT NULL`,
    params
  );
  // Also a restart refused once the failure had ended: the person is done with the run.
  await closeRefusedRestarts(
    query,
    `${runs}.status = 'failed' AND ${runs}.parent_run_id IS NULL AND ${runs}.id IN (${list})`,
    params
  );
  await endFailures(query, `${runs}.id IN (${list})`, params);
  for (const { source: sourceInstanceId, binding: bindingId } of timers.rows)
    await endTimerFailures(query, { sourceInstanceId, bindingId }, openNoItemFailure(runs));
}

/**
 * Inside the write that records an operator's end on item `itemId`, or its merge, end its failures:
 * a step that starts on the item later lists none again. The two that neither closes are left: one
 * with an unknown outcome, and a run that failed at launch, which stays listed past both
 * (`isRunFailureHidden`).
 */
export async function endFailuresOnClosedItem(query: Query, itemId: string): Promise<void> {
  const runs = 'remote_agent_workflow_runs';
  await endFailures(
    query,
    `${runs}.item_id = $1 AND ${outcomeKnown(runs)} AND NOT (${failedAtLaunch(runs)})`,
    [itemId]
  );
}
