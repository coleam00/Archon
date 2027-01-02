/**
 * Stopped items and failures, read for the attention queue. A stop that is no failure is a
 * completed run that recorded one in the write that completed it (`item_stopped` in the run's
 * metadata, see `itemStoppedMetadata`) or whose asks or waits all closed, or a run cancelled
 * while it was live, each while its item stands at it (`standingStep`). A failure, on an item or
 * on none, is listed until its stored end, which `item-failures.ts` owns.
 */
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { RunFailure, StoppedItemRunsScope } from '@archon/workflows/store';
import {
  formOfSource,
  RESTART_BINDING_ID,
  RESTART_SOURCE_ACTOR,
  sourceReceiptInputSchema,
} from '@archon/workflows/schemas/resource-start';
import {
  ITEM_STOPPED_METADATA_KEY,
  readableStoppedRefusalSchema,
  readItemStopped,
  stoppedLimitSchema,
  triggerFileReportSchema,
  type ItemStopped,
  type StoppedLimit,
  type StoppedRefusal,
  type TriggerFileReport,
} from '@archon/workflows/schemas/run-metadata';
import { isRecord } from '@archon/paths/record';
import {
  readRunTimer,
  RUN_FAILED_METADATA_KEY,
  runFailureListed,
} from '@archon/workflows/schemas/item-role';
import {
  refusedStartRetryable,
  type RefusalCause,
} from '@archon/workflows/schemas/binding-refusal';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { getDatabaseType, getDialect, pool } from './connection';
import { liveStepOn, recordedText, stepRun } from './item-step';
import {
  failedAtLaunch,
  failureEnded,
  noScheduledResume,
  openItemFailure,
  openNoItemFailure,
  standingStep,
  timerColumns,
  unendedItemFailure,
  unendedNoItemFailure,
  unknownOutcome,
} from './item-failures';
import { listItemsWithUnreadableMerge } from './item-merges';
import { mergeMetadata } from './metadata-merge';
import type { TransactionQuery as Query } from './resource-slots';
import {
  normalizeMetadata,
  normalizeWorkflowRun,
  type WorkflowRunRow,
} from './workflow-run-normalization';
import { runsById, scopedRuns } from './workflow-run-reads';
import { getLog } from './workflow-run-shared';
import { sqlInList } from './sql-in-list';
import { toIsoTimestamp } from './timestamps';

/**
 * The stops (see `IWorkflowStore.listStoppedItemRuns`), of three kinds.
 *
 * An open failure of a step (`openItemFailure`).
 *
 * A step that is no failure and that its item stands at (`standingStep`), after which nothing moves the
 * item on by itself: a completed run that recorded a stop; a completed top-level run that left
 * asks or waits, once they have all closed, since they were its next step and their close
 * started nothing; or a top-level run cancelled while it was live, since that ends the run and
 * decides nothing about its item. A failed run that was abandoned is none: a person closed that
 * failure (`failureEnded`). A completed run
 * that recorded no stop and left nothing (one from before stops were recorded, #6140) is no
 * candidate, so an old history does not flood attention. A run that
 * observes its item (`stepRun`) is no step: it is never listed and ends no stop. Runs on an
 * item are ordered as `getItemRuns` orders them: by start time, and on SQLite, which records
 * it to the second, by insertion order within a second. Any step after this one, in any
 * status, ends the stop, and so does one deleted since (`moved_on_at` on the item, recorded by
 * the delete); only a newest step whose failure ended gives its place back to a run that
 * outlasted it. A stage the run's end, settled asks or nodes started on its item is such a
 * step once its run exists; until then `listed-stops.ts` holds the stop back while any start
 * on the item is a queued step or unprepared, whatever caused it (`listItemStarts`), so
 * whether anything followed is never decided at completion, and a run that observes the
 * item leaves the stop listed. Such a stop is not listed while anything on the item still moves
 * it, whichever run it came from and whatever the stop records, a refused start or a limit
 * included: an open ask, which is
 * in attention and is what needs someone; another step pending, running or paused; an
 * open wait. A refusal recorded beside an open wait stays readable on its run and in the item
 * read. The stop shows once the last of them closes. An item it depends on is not read here:
 * `listed-stops.ts` holds such a stop back by `dependencyHold` (`refused-starts.ts`), the
 * one rule `refusalStanding` reads too.
 *
 * A run that failed with stop reason `outcome_unknown`, listed by status alone, child runs
 * and runs with no item included: only resuming or abandoning it ends that.
 *
 * With `scope`, only the runs it covers (`StoppedItemRunsScope`); one that covers nothing
 * reads nothing. Without one, a stop that is no failure on an item whose merge reads is left out:
 * the item is done, so attention hides it, and most of an old install's items are merged.
 */
export async function listStoppedItemRuns(
  scope?: StoppedItemRunsScope
): Promise<AttentionRead<WorkflowRun>[]> {
  if (scope !== undefined && scope.runs.length === 0 && scope.items.length === 0) return [];
  const unreadableMerges = scope === undefined ? await listItemsWithUnreadableMerge() : [];
  const params: unknown[] = [];
  const result = await pool.query<WorkflowRunRow>(
    stoppedItemRunsSql(params, scope, unreadableMerges),
    params
  );
  return readableRuns(result.rows);
}

/** The rows as runs, each one that does not read reported in its place. */
function readableRuns(rows: readonly WorkflowRunRow[]): AttentionRead<WorkflowRun>[] {
  const runs: AttentionRead<WorkflowRun>[] = [];
  for (const row of rows) {
    try {
      runs.push(normalizeWorkflowRun(row));
    } catch {
      // Parser errors can quote stored data, including message text.
      getLog().error({ workflowRunId: row.id }, 'attention_run_normalization_failed');
      runs.push({ type: 'degraded', reason: 'run_unreadable', runId: row.id });
    }
  }
  return runs;
}

/** The runs `scope` names, when it names any. */
function namedRuns(params: unknown[], { runs }: StoppedItemRunsScope): string[] {
  return runs.length === 0 ? [] : [runsById(params, runs)];
}

/**
 * The runs `scope` names and the open failures on the items it names: with the step each item
 * stands at (`itemSteps`), every run on an item the scope covers. Which items a change can show or
 * hide one on is the caller's to say (`itemsAffectedBy`).
 */
function namedRunsAndItemFailures(params: unknown[], scope: StoppedItemRunsScope): string[] {
  const named = namedRuns(params, scope);
  return scope.items.length === 0
    ? named
    : [
        ...named,
        `SELECT f.id AS scoped_id
             FROM remote_agent_items t CROSS JOIN remote_agent_workflow_runs f
            WHERE t.id IN (${sqlInList(params, scope.items)})
              AND f.item_id = t.id AND ${unendedItemFailure('f')}`,
      ];
}

/** The step each item `t` that `which` matches stands at (`standingStep`). */
function standingSteps(which: string): string {
  const step = standingStep('t.id');
  return `SELECT ${getDatabaseType() === 'sqlite' ? step : `CAST(${step} AS UUID)`} AS scoped_id
             FROM remote_agent_items t WHERE ${which}`;
}

/** The step each item `scope` names stands at. */
function itemSteps(params: unknown[], { items }: StoppedItemRunsScope): string[] {
  return items.length === 0 ? [] : [standingSteps(`t.id IN (${sqlInList(params, items)})`)];
}

/**
 * Every run that can be a stop, found without the run history: the open failures and the unknown
 * outcomes, each from the index that holds only those, and one seek for the step each item stands
 * at that has no merge, or one of `unreadableMerges`.
 */
function everyCandidate(params: unknown[], unreadableMerges: readonly string[]): string[] {
  const failures = getDialect().indexedBy('idx_workflow_runs_open_failures');
  const unknown = getDialect().indexedBy('idx_workflow_runs_outcome_unknown');
  const unmerged = 'NOT EXISTS (SELECT 1 FROM remote_agent_item_merges m WHERE m.item_id = t.id)';
  return [
    `SELECT f.id AS scoped_id FROM remote_agent_workflow_runs f${failures} WHERE ${unendedItemFailure('f')}`,
    `SELECT u.id AS scoped_id FROM remote_agent_workflow_runs u${unknown} WHERE ${unknownOutcome('u')}`,
    standingSteps(
      unreadableMerges.length === 0
        ? unmerged
        : `(${unmerged} OR t.id IN (${sqlInList(params, unreadableMerges)}))`
    ),
  ];
}

/**
 * The runs `scope` names and the open failures of each one's timer, so a scoped read counts what
 * the whole read does.
 */
function namedRunsAndTimerFailures(params: unknown[], scope: StoppedItemRunsScope): string[] {
  const [source, binding] = timerColumns('f');
  const [namedSource, namedBinding] = timerColumns('n');
  const named = namedRuns(params, scope);
  return named.length === 0
    ? []
    : [
        ...named,
        `SELECT f.id AS scoped_id
             FROM remote_agent_workflow_runs n CROSS JOIN remote_agent_workflow_runs f
            WHERE n.id IN (${sqlInList(params, scope.runs)})
              AND ${source} = ${namedSource} AND ${binding} = ${namedBinding}
              AND ${unendedNoItemFailure('f')}`,
      ];
}

/**
 * The read behind `listStoppedItemRuns`, named so a test can explain it.
 *
 * Every candidate that is no failure is answered by two seeks: the item's newest step and the
 * item row (`standingStep`). The steps of an item are read through `idx_workflow_runs_item_steps`,
 * which holds only runs that do not observe their item, in start order, and whose predicate the
 * `stepRun` term there states as written. An index over every run of the item left that seek
 * reading each observing run and its metadata: one shown stop on an item a workflow kept
 * observing cost 1.5 s per read at 49 000 runs. An open failure asks nothing of its item.
 *
 * The `WHERE` is the one rule of what a stop is. The candidates, those `scope` covers or
 * `everyCandidate`, only narrow which runs it is asked of, so neither read visits the run history.
 */
export function stoppedItemRunsSql(
  params: unknown[],
  scope?: StoppedItemRunsScope,
  unreadableMerges: readonly string[] = []
): string {
  const tie = getDialect().rowOrderTieBreaker;
  const candidates =
    scope === undefined
      ? everyCandidate(params, unreadableMerges)
      : [...namedRunsAndItemFailures(params, scope), ...itemSteps(params, scope)];
  return `SELECT r.*, CAST(r.origin AS TEXT) AS origin
     FROM ${scopedRuns(candidates)}
     WHERE ((${unknownOutcome('r')})
       OR (${openItemFailure('r')} AND ${stepRun('r')})
       OR (r.item_id IS NOT NULL AND ${stepRun('r')}
       AND ((r.status = 'completed'
             AND (${getDialect().jsonText('r.metadata', ITEM_STOPPED_METADATA_KEY)} IS NOT NULL
               -- Its asks or waits were its next step; once they close, nothing else is.
               OR (r.parent_run_id IS NULL
                 AND (EXISTS (SELECT 1 FROM remote_agent_item_asks
                               WHERE run_id = CAST(r.id AS TEXT))
                   OR EXISTS (SELECT 1 FROM remote_agent_item_waits
                               WHERE run_id = CAST(r.id AS TEXT))))))
         OR (${cancelledStop('r')}))
       AND ${standingStep('r.item_id')} = CAST(r.id AS TEXT)
       -- Anything still moving the item, from this run or an earlier one, holds the stop back:
       -- an open ask, an open wait, or a live step.
       AND NOT EXISTS (SELECT 1 FROM remote_agent_item_asks
                        WHERE item_id = r.item_id AND closed_as IS NULL)
       AND NOT EXISTS (SELECT 1 FROM remote_agent_item_waits
                        WHERE item_id = r.item_id AND closed_as IS NULL)
       AND NOT ${liveStepOn('r.item_id')}))
     ORDER BY r.started_at, r.${tie}`;
}

/**
 * Those of `items` that have a stop or an open failure now (`stoppedItemRunsSql`), read in the
 * caller's transaction. A repair underway is the caller's to look at: it ends no failure yet.
 */
export async function stoppedItemsOf(
  query: Query,
  items: readonly string[]
): Promise<ReadonlySet<string>> {
  if (items.length === 0) return new Set();
  const params: unknown[] = [];
  const { rows } = await query<{ item_id: string }>(
    `SELECT DISTINCT stop.item_id FROM (${stoppedItemRunsSql(params, { runs: [], items })}) stop`,
    params
  );
  return new Set(rows.map(row => String(row.item_id)));
}

/**
 * SQL true when run `alias` is a stop because it was cancelled: a top-level run cancelled while
 * it was live, since that decides nothing about its item. A failed run a person abandoned is
 * cancelled with its failure ended, and stops nothing.
 */
function cancelledStop(alias: string): string {
  return `${alias}.status = 'cancelled' AND ${alias}.parent_run_id IS NULL AND NOT (${failureEnded(alias)})`;
}

/**
 * SQL true when ended run `alias` is a stop by its status alone, so a refusal shows on it
 * (`refusalStopRun`): a cancelled one (`cancelledStop`), or a failed top-level run whose failure
 * has not ended, with no scheduled resume, which would move on by itself.
 */
function endedStepStop(alias: string): string {
  return `((${cancelledStop(alias)})
         OR (${alias}.status = 'failed' AND ${alias}.parent_run_id IS NULL
             AND NOT (${failureEnded(alias)}) AND ${noScheduledResume(alias)}))`;
}

/**
 * The failures attention still tells of that no stop shows (`IWorkflowStore.listRunFailures`): of a
 * run that observes its item, a top-level run on no item, or one that failed at launch
 * (`runFailureListed`). Each is listed until its stored end, by one rule on an item
 * (`openItemFailure`) and on none (`openNoItemFailure`), and the open failures of one timer on no
 * item are one entry: its newest run, with how many there are and when the first was. The runs
 * `held` are left out, of the count too. With `scope`, only the entries it covers.
 */
export async function listRunFailures(
  held: ReadonlySet<string>,
  scope?: StoppedItemRunsScope
): Promise<AttentionRead<RunFailure>[]> {
  if (scope !== undefined && scope.runs.length === 0 && scope.items.length === 0) return [];
  const params: unknown[] = [];
  const { rows } = await pool.query<RunFailureRow>(
    runFailuresSql(params, [...held], scope),
    params
  );
  return rows.flatMap(readRunFailures);
}

/** The entry a row is; none for a run its record does not list (`runFailureListed`). */
function readRunFailures({
  failures,
  first_failed_at: first,
  ...row
}: RunFailureRow): AttentionRead<RunFailure>[] {
  return readableRuns([row]).flatMap((run): AttentionRead<RunFailure>[] => {
    if ('type' in run) return [run];
    if (!runFailureListed(run)) return [];
    const timer = run.item_id === null ? readRunTimer(run.metadata) : undefined;
    if (timer === undefined) return [{ run }];
    const firstFailedAt = toIsoTimestamp(first);
    return [{ run, timer: { ...timer, count: Number(failures), firstFailedAt } }];
  });
}

type RunFailureRow = WorkflowRunRow & { failures: number | string; first_failed_at: string | Date };

/**
 * The read behind `listRunFailures`, named so a test can explain it. The failures on items and on
 * none are read apart, so that each is found through the index that holds only those.
 */
export function runFailuresSql(
  params: unknown[],
  held: readonly string[] = [],
  scope?: StoppedItemRunsScope
): string {
  const tie = getDialect().rowOrderTieBreaker;
  // A superset of what runFailureListed reads, status included; it decides each row. A run with a
  // timer records `true` when it fails, so the count of a timer's failures is exact.
  const recorded = `(${recordedText('r.metadata', RUN_FAILED_METADATA_KEY)} IS NOT NULL
             OR ${failedAtLaunch('r')})`;
  const from = (candidates: readonly string[] | undefined, index: string): string =>
    candidates === undefined
      ? `remote_agent_workflow_runs r${getDialect().indexedBy(index)} WHERE`
      : `${scopedRuns(candidates)} WHERE`;
  const unheld = (): string =>
    held.length === 0 ? '' : `AND r.id NOT IN (${sqlInList(params, held)})`;
  const [source, binding] = timerColumns('r');
  const entry = `PARTITION BY ${source}, ${binding}, CASE WHEN ${source} IS NULL THEN r.id END`;
  const onItems = `SELECT r.id AS failed_id, 1 AS failures, r.completed_at AS first_failed_at, 1 AS newest
         FROM ${from(scope && namedRunsAndItemFailures(params, scope), 'idx_workflow_runs_open_failures')} ${openItemFailure('r')}
          AND ${recorded} ${unheld()}`;
  const onNone =
    (): string => `SELECT r.id, COUNT(*) OVER (${entry}), MIN(r.completed_at) OVER (${entry}),
              ROW_NUMBER() OVER (${entry}
                ORDER BY r.completed_at DESC, r.started_at DESC, r.${tie} DESC)
         FROM ${from(scope && namedRunsAndTimerFailures(params, scope), 'idx_workflow_runs_open_failures_no_item')} ${openNoItemFailure('r')}
          AND ${recorded} ${unheld()}`;
  // A scope that names no run covers no failure on no item.
  const branches = scope?.runs.length === 0 ? [onItems] : [onItems, onNone()];
  return `SELECT r.*, CAST(r.origin AS TEXT) AS origin, e.failures, e.first_failed_at
       FROM (${branches.join(' UNION ALL ')}) e
       JOIN remote_agent_workflow_runs r ON r.id = e.failed_id
      WHERE e.newest = 1
      ORDER BY r.started_at, r.${tie}`;
}

/**
 * The run that caused a start, from the receipt's stored source actor: a run whose end,
 * failure or settled asks started it (`formOfSource`), or the run a restart starts again
 * (`archon workflow restart`). Undefined for a start anything else caused (a fire, a
 * schedule, a webhook), whatever its delivery id.
 * Throws on an actor that does not parse; a writer lets that fail its transaction.
 */
export function causingRun(stored: unknown): string | undefined {
  const source = storedActor(stored);
  if (!source) return undefined;
  return formOfSource(source.source) !== undefined || source.source === RESTART_SOURCE_ACTOR
    ? source.id
    : undefined;
}

function storedActor(stored: unknown) {
  const actor = sourceReceiptInputSchema.shape.sourceActor.safeParse(
    typeof stored === 'string' ? JSON.parse(stored) : (stored ?? null)
  );
  return actor.success ? actor.data : undefined;
}

/**
 * The run a refused binding start belongs to, or undefined when none does: the run, still
 * recorded, that caused it (`causingRun`). A start limit counts on one item, so a refusal at
 * a limit (`atLimit: true`) belongs to that item: it belongs to the run that caused it only
 * while that run is on the item. A linked start refused at its limit has no such run, and is
 * listed on its own item instead. Any other refusal belongs to the run that caused it,
 * whichever item the start was for. Whether that run's stop shows it is `refusalStopRun`'s to
 * say. With the run come its workflow and the key of the item it is on and its codebase (null
 * for none).
 */
export async function causingRunOf(
  query: Query,
  start: { receiptId: string; bindingId: string; atLimit: boolean }
): Promise<(RefusalCause & { itemKey: string | null; codebaseId: string | null }) | undefined> {
  const row = (
    await query<{ source_actor: unknown; item_key: string | null }>(
      `SELECT r.source_actor, COALESCE(b.item_key, r.item_key) AS item_key
         FROM remote_agent_start_receipts r
         LEFT JOIN remote_agent_start_receipt_bindings b
           ON b.receipt_id = r.id AND b.binding_id = $2
        WHERE r.id = $1`,
      [start.receiptId, start.bindingId]
    )
  ).rows[0];
  const { atLimit } = start;
  const runId = causingRun(row?.source_actor);
  if (runId === undefined) return undefined;
  // A deleted run has no stop to show the refusal on.
  const found = (
    await query<{ workflow_name: string; key: string | null; codebase_id: string | null }>(
      `SELECT w.workflow_name, i.key, w.codebase_id FROM remote_agent_workflow_runs w
         LEFT JOIN remote_agent_items i ON i.id = w.item_id
        WHERE w.id = $1${atLimit ? ' AND i.key = $2' : ''}`,
      atLimit ? [runId, row?.item_key ?? null] : [runId]
    )
  ).rows[0];
  return found === undefined
    ? undefined
    : {
        runId,
        workflow: found.workflow_name,
        itemKey: found.key,
        codebaseId: found.codebase_id,
      };
}

/**
 * The stop of run `runId` when it is a stop that shows the refused starts it caused, or
 * undefined when it is not: read by every write of a refusal onto a stop, and by
 * `stopShowsRefusal`, which decides whether a refusal shows there or is listed on its own. Such a
 * run is a step on an item (`stepRun`; a run that observes its
 * item is never a stop) that completed, or that ended as a stop by status (`endedStepStop`, so
 * not one whose failure ended), and is not a failure attention lists as a failed run
 * (`runFailureListed`). `stop` is what
 * the run recorded, if anything; `raw` is the stored stop object, which the writers patch so
 * a part this binary cannot read survives. With `lock`, the run's row stays locked until the transaction
 * ends, so a sibling binding's refusal in another transaction adds to this stop rather than
 * replacing it: a limit and the preparation refusals of one run's end are kept together.
 */
export async function refusalStopRun(
  query: Query,
  runId: string,
  { lock = false }: { lock?: boolean } = {}
): Promise<
  { stop: ItemStopped | undefined; raw: Record<string, unknown> | undefined } | undefined
> {
  const run = (
    await query<{ status: WorkflowRun['status']; metadata: unknown }>(
      `SELECT r.status, r.metadata FROM remote_agent_workflow_runs r
        WHERE r.id = $1 AND r.item_id IS NOT NULL AND ${stepRun('r')}
          AND (r.status = 'completed' OR ${endedStepStop('r')})${lock ? getDialect().rowLock() : ''}`,
      [runId]
    )
  ).rows[0];
  if (run === undefined) return undefined;
  const metadata = normalizeMetadata(run.metadata, { workflowRunId: runId });
  if (runFailureListed({ status: run.status, metadata })) return undefined;
  return { stop: readItemStopped(metadata), raw: storedStop(metadata) };
}

/**
 * Whether refused start `start` shows on the stop of `causing`, the run that caused it
 * (`causingRunOf`), rather than in the refused-start listing: the one decision between the two.
 * It does when that run is on the start's own item, its stop records the refusal
 * (`refusalStopRun`), and the item still stands at that run (`steppedPast`).
 */
export async function stopShowsRefusal(
  query: Query,
  start: { receiptId: string; bindingId: string; itemKey: string | null },
  causing: { runId: string; itemKey: string | null } | undefined
): Promise<boolean> {
  if (causing === undefined || causing.itemKey !== start.itemKey) return false;
  const stop = (await refusalStopRun(query, causing.runId))?.stop;
  return recordsRefusal(stop, start) && !(await steppedPast(query, causing.runId));
}

/**
 * Whether `stop` records the refusal of binding `bindingId` on receipt `receiptId`: a refused
 * start of it, or its limit. A limit an older binary recorded names no receipt, only its binding.
 */
function recordsRefusal(
  stop: ItemStopped | undefined,
  { receiptId, bindingId }: { receiptId: string; bindingId: string }
): boolean {
  if (stop === undefined) return false;
  const { limit, refused = [] } = stop;
  return (
    refused.some(entry => entry.receiptId === receiptId && entry.bindingId === bindingId) ||
    (limit !== undefined &&
      limit.bindingId === bindingId &&
      (limit.receiptId === undefined || limit.receiptId === receiptId))
  );
}

/**
 * Whether the item of step `runId` no longer stands at it (`standingStep`): its stop is then no
 * longer the item's, so it shows nothing it recorded. Never so for a failed run: its stop is
 * listed, with the refusals it records, until its failure ends, whatever started since.
 */
async function steppedPast(query: Query, runId: string): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM remote_agent_workflow_runs r
      WHERE r.id = $1 AND r.status <> 'failed'
        AND COALESCE(${standingStep('r.item_id')}, '') <> CAST(r.id AS TEXT)`,
    [runId]
  );
  return result.rows.length > 0;
}

/**
 * Record that a refused start stopped its item, inside the refusing transaction, on the stop
 * of the run that caused it (`causingRunOf`) when that stop shows refusals (`refusalStopRun`);
 * any other is listed on its own by `listStoredRefusedStarts`. A start refused at its limit
 * (`limit`) or before launch (`refused`) is always recorded, so the causing run says what it
 * failed to start; whether the item needs someone is `listStoppedItemRuns`'s to decide.
 */
export async function recordRefusedStartStop(
  query: Query,
  receiptId: string,
  refusal: { limit: StoppedLimit } | { refused: StoppedRefusal }
): Promise<void> {
  const causedBy = await causingRunOf(
    query,
    'limit' in refusal
      ? { receiptId, bindingId: refusal.limit.bindingId, atLimit: true }
      : { receiptId, bindingId: refusal.refused.bindingId, atLimit: false }
  );
  if (causedBy === undefined) return;
  const { bindingId } = 'limit' in refusal ? refusal.limit : refusal.refused;
  const recordedId = await recordedStartId(query, { receiptId, bindingId });
  const named = recordedId === null ? {} : { startId: recordedId };
  await recordRunRefusedStart(
    query,
    causedBy.runId,
    'limit' in refusal
      ? { limit: { ...refusal.limit, ...named } }
      : { refused: { ...refusal.refused, ...named } }
  );
}

/** The id recorded with the start of a binding; null for one an older binary recorded. */
export async function recordedStartId(
  query: Query,
  { receiptId, bindingId }: { receiptId: string; bindingId: string }
): Promise<string | null> {
  const binding = await query<{ start_id: string | null }>(
    'SELECT start_id FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 AND binding_id = $2',
    [receiptId, bindingId]
  );
  return binding.rows[0]?.start_id ?? null;
}

/**
 * The parts of a stop a writer changes, typed as this binary writes them. The two entry
 * lists hold the entries as stored, including ones this binary cannot read.
 */
type StopPatch = Partial<Omit<ItemStopped, 'refused' | 'handOffIncomplete'>> & {
  refused?: readonly unknown[];
  handOffIncomplete?: readonly unknown[];
};

/**
 * Whether a stored list part holds a value this binary cannot read as a list: a newer
 * binary's shape, which a writer keeps as stored rather than replacing it with its own list.
 * An absent part is not one of these; a writer initializes that.
 */
function isUnreadList(value: unknown): boolean {
  return value !== undefined && !Array.isArray(value);
}

/**
 * The write behind `recordRefusedStartStop`, on a run already known to have caused the
 * start: `runId`'s end, failure, settled asks or restart, or the run whose met wait a wake
 * binding was refused for. Nothing is written when that run's stop shows no refusal
 * (`refusalStopRun`). A stop keeps one limit, the latest.
 */
export async function recordRunRefusedStart(
  query: Query,
  runId: string,
  refusal: { limit: StoppedLimit } | { refused: StoppedRefusal }
): Promise<void> {
  await changeRefusalStop(query, runId, (stored = { summary: null }) => {
    // A `refused` this binary cannot read as a list is a newer binary's value: this refusal is
    // not recorded on it rather than replacing that value with this binary's list. The refused
    // start keeps its receipt row, which `listStoredRefusedStarts` lists on its own.
    if (!('limit' in refusal) && isUnreadList(stored.refused)) return undefined;
    // Patch the stored object rather than rebuilding from `readItemStopped`: a part this
    // binary cannot read is written back as stored, while the part this write changes comes
    // from the typed value it was given.
    const patch: StopPatch =
      'limit' in refusal
        ? { limit: refusal.limit }
        : { refused: [...(Array.isArray(stored.refused) ? stored.refused : []), refusal.refused] };
    return { ...stored, ...patch };
  });
}

/**
 * Inside the write that answers a refused start, take its refusal, at its limit or before launch,
 * off the causing run's stop: a retry (`archon start retry`, `--grant` included) either starts
 * the start or is refused again, which records its own refusal there, and a withdrawal
 * (`archon start withdraw`) drops it. The refused receipt keeps its row.
 */
export async function dropAnsweredRefusal(
  query: Query,
  answered: { receiptId: string; bindingId: string }
): Promise<void> {
  const causedBy = await causingRunOf(query, {
    ...answered,
    atLimit: false,
  });
  if (causedBy === undefined) return;
  await dropRefusals(
    query,
    causedBy.runId,
    entry => entry.receiptId === answered.receiptId && entry.bindingId === answered.bindingId
  );
}

/**
 * Inside the write that accepts a restart of run `runId`, take the refusals of its earlier
 * restarts off its stop: this restart either starts the run again or is refused, which records
 * its own refusal there, so the stop names only the latest.
 */
export async function dropRestartRefusals(query: Query, runId: string): Promise<void> {
  await dropRefusals(query, runId, entry => entry.bindingId === RESTART_BINDING_ID);
}

/** Take the refused starts `drops` matches off the stop of `runId`, its limit included. */
async function dropRefusals(
  query: Query,
  runId: string,
  drops: (entry: Pick<StoppedLimit, 'receiptId' | 'bindingId'>) => boolean
): Promise<void> {
  await changeRefusalStop(query, runId, stored => {
    // A run that recorded no stop shows no refusal; writing one would make it stop its item.
    if (stored === undefined) return undefined;
    const list = Array.isArray(stored.refused) ? stored.refused : undefined;
    const refused = list ?? [];
    const kept = refused.filter(entry => {
      // Read as the reader reads it (`readItemStopped`), so a refusal it shows can be retired;
      // an entry it cannot read stays, and one it reads goes whole, unread parts and all.
      const read = readableStoppedRefusalSchema.safeParse(entry);
      return !read.success || !drops(read.data);
    });
    // The limit the same receipt and binding recorded goes with them.
    const limit = stoppedLimitSchema.safeParse(stored.limit);
    const dropsLimit = limit.success && drops(limit.data);
    if (kept.length === refused.length && !dropsLimit) return undefined;
    // Only a list this binary reads is rebuilt: a `refused` it cannot read as a list is a newer
    // binary's value, which stays as stored while the matching limit is retired.
    let next = stored;
    if (list !== undefined) {
      const { refused: _dropped, ...withoutRefused } = stored;
      next = kept.length > 0 ? { ...withoutRefused, refused: kept } : withoutRefused;
    }
    if (dropsLimit) {
      const { limit: _droppedLimit, ...withoutLimit } = next;
      next = withoutLimit;
    }
    return next;
  });
}

/** Rewrite the refusals on the stop of `runId`, locked, when it shows them (`refusalStopRun`). */
async function changeRefusalStop(
  query: Query,
  runId: string,
  change: (stored: Record<string, unknown> | undefined) => Record<string, unknown> | undefined
): Promise<void> {
  await writeRunStop(query, runId, await refusalStopRun(query, runId, { lock: true }), change);
}

/**
 * Rewrite which trigger files the stop of `runId` lists as owed a hand-off of its end
 * (`handOffIncomplete`): the files in `handedOn` leave it, and `unread` join it with their
 * current report, replacing an entry for the same file. A run that recorded no stop gets one
 * only when a file joins, as its completion would have; the key goes once it lists none.
 */
export async function changeHandOffIncomplete(
  query: Query,
  runId: string,
  handedOn: ReadonlySet<string>,
  unread: readonly TriggerFileReport[] = []
): Promise<void> {
  const joining = new Set(unread.map(entry => entry.file));
  await writeRunStop(query, runId, await lockRunStop(query, runId), stored => {
    if (stored === undefined) {
      return unread.length > 0 ? { summary: null, handOffIncomplete: [...unread] } : undefined;
    }
    // A `handOffIncomplete` this binary cannot read as a list is a newer binary's value: a
    // report that joins or a file handed on does not replace it with this binary's list.
    if (isUnreadList(stored.handOffIncomplete)) return undefined;
    const existing = Array.isArray(stored.handOffIncomplete) ? stored.handOffIncomplete : [];
    const kept = existing.filter(entry => {
      // An entry this binary cannot read is a newer binary's, and stays.
      const read = triggerFileReportSchema.safeParse(entry);
      return !read.success || (!handedOn.has(read.data.file) && !joining.has(read.data.file));
    });
    const listed = [...kept, ...unread];
    const { handOffIncomplete: _dropped, ...rest } = stored;
    const patch: StopPatch = listed.length > 0 ? { handOffIncomplete: listed } : {};
    return { ...rest, ...patch };
  });
}

/** The stored stop object, or undefined when the run recorded none. */
function storedStop(metadata: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = metadata[ITEM_STOPPED_METADATA_KEY];
  return isRecord(value) ? value : undefined;
}

/** Rewrite the stop `locked` read on `runId` with `change`; undefined writes nothing. */
async function writeRunStop(
  query: Query,
  runId: string,
  locked: { raw: Record<string, unknown> | undefined } | undefined,
  change: (stored: Record<string, unknown> | undefined) => Record<string, unknown> | undefined
): Promise<void> {
  if (locked === undefined) return;
  const changed = change(locked.raw);
  // A writer that rebuilds what the stop already holds changes nothing, so it writes nothing.
  if (changed === undefined || sameStoredValue(changed, locked.raw)) return;
  await mergeMetadata(
    { table: 'remote_agent_workflow_runs', id: runId },
    `UPDATE remote_agent_workflow_runs SET metadata = ${getDialect().jsonMerge('metadata', 2)} WHERE id = $1`,
    [runId, JSON.stringify({ [ITEM_STOPPED_METADATA_KEY]: changed })],
    { query }
  );
}

/**
 * Whether two stored values are the same value: entry order counts and key order does not, so
 * a writer that rebuilds a part in another order still writes nothing when nothing changed.
 */
function sameStoredValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => sameStoredValue(entry, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(key => key in b && sameStoredValue(a[key], b[key]))
  );
}

/**
 * The stop of `runId`, with its row locked until the transaction ends, or undefined when it
 * is not a completed run on an item: the only runs whose end is handed on to trigger files,
 * so the only ones whose stop records an incomplete hand-off. `stop` is the read projection;
 * `raw` is the stored stop object, which the writers patch.
 */
export async function lockRunStop(
  query: Query,
  runId: string
): Promise<
  { stop: ItemStopped | undefined; raw: Record<string, unknown> | undefined } | undefined
> {
  const run = (
    await query<{ metadata: unknown }>(
      `SELECT metadata FROM remote_agent_workflow_runs
        WHERE id = $1 AND status = 'completed' AND item_id IS NOT NULL${getDialect().rowLock()}`,
      [runId]
    )
  ).rows[0];
  if (run === undefined) return undefined;
  const metadata = normalizeMetadata(run.metadata, { workflowRunId: runId });
  return { stop: readItemStopped(metadata), raw: storedStop(metadata) };
}

/**
 * Record the stops of the bindings `receipts` refused at the hand-off (`refused` on their
 * evaluated bindings), inside the transaction that writes them.
 */
export async function recordRefusedHandoffStops(
  query: Query,
  receipts: readonly SourceReceiptAcceptance[]
): Promise<void> {
  for (const { receipt, evaluatedBindings } of receipts) {
    const { id: receiptId, receivedAt } = receipt;
    for (const { bindingId, refused, intent } of evaluatedBindings ?? [])
      if (refused !== undefined)
        await recordRefusedStartStop(query, receiptId, {
          refused: {
            receiptId,
            bindingId,
            ...refused,
            refusedAt: receivedAt,
            retryable: refusedStartRetryable(intent, refused),
          },
        });
  }
}
