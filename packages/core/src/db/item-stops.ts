/**
 * Stopped items: the completed runs that recorded a stop in the write that completed them
 * (`item_stopped` in the run's metadata, see `itemStoppedMetadata`) or whose asks or waits all
 * closed, and the cancelled and failed top-level runs, read for the attention queue while each
 * is still its item's last step.
 */
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { StoppedItemRunsScope } from '@archon/workflows/store';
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
  RUN_STOP_REASON_METADATA_KEY,
  triggerFileReportSchema,
  type ItemStopped,
  type StoppedLimit,
  type StoppedRefusal,
  type TriggerFileReport,
} from '@archon/workflows/schemas/run-metadata';
import { isRecord } from '@archon/paths/record';
import { RUN_FAILED_METADATA_KEY, runFailureListed } from '@archon/workflows/schemas/item-role';
import {
  refusedStartRetryable,
  type RefusalCause,
} from '@archon/workflows/schemas/binding-refusal';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { getDatabaseType, getDialect, pool } from './connection';
import { liveStepOn, recordedText, stepRun } from './item-step';
import { mergeMetadata } from './metadata-merge';
import type { TransactionQuery as Query } from './resource-slots';
import {
  normalizeMetadata,
  normalizeWorkflowRun,
  type WorkflowRunRow,
} from './workflow-run-normalization';
import { getLog } from './workflow-run-shared';
import { sqlInList } from './sql-in-list';

/**
 * The steps that stopped their item and are still its last step (see
 * `IWorkflowStore.listStoppedItemRuns`), each a run after which nothing moves the item on by
 * itself: a completed run that recorded a stop; a completed top-level run that left asks or
 * waits, once they have all closed, since they were its next step and their close started
 * nothing; a cancelled top-level run, since a cancel or abandon ends the run and decides
 * nothing about its item; or a failed top-level run with no scheduled resume. A completed run
 * that recorded no stop and left nothing (one from before stops were recorded, #6140) is no
 * candidate, so an old history does not flood attention. A run that
 * observes its item (`stepRun`) is no step: it is never listed and ends no stop. Runs on an
 * item are ordered as `getItemRuns` orders them: by start time, and on SQLite, which records
 * it to the second, by insertion order within a second. Any step after this one, in any
 * status, ends the stop, and so does one deleted since (`moved_on_at` on the item, recorded
 * by the delete). A stage the run's end, settled asks or nodes started on its item is such a
 * step once its run exists; until then the store adapter holds the stop back while any start
 * on the item is a queued step or unprepared, whatever caused it (`listItemStarts`), so
 * whether anything followed is never decided at completion, and a run that observes the
 * item leaves the stop listed. Nothing is listed while anything on the item still moves it,
 * whichever run it came from and whatever the stop records, a refused start or a limit
 * included, so the stop and the item's standing (`itemStanding`) agree: an open ask, which is
 * in attention and is what needs someone; another step pending, running or paused; an
 * open wait. A refusal recorded beside an open wait stays readable on its run and in the item
 * read. The stop shows once the last of them closes. An item it depends on is not read here:
 * the store adapter holds such a stop back by `dependencyHold` (`refused-starts.ts`), the
 * one rule `refusalStanding` reads too.
 * A run that failed with stop reason `outcome_unknown` is listed by status alone, child runs
 * and runs with no item included: only resuming or abandoning it ends that.
 *
 * With `scope`, only the runs it covers (`StoppedItemRunsScope`); one that covers nothing
 * reads nothing.
 */
export async function listStoppedItemRuns(
  scope?: StoppedItemRunsScope
): Promise<AttentionRead<WorkflowRun>[]> {
  if (scope !== undefined && scope.runs.length === 0 && scope.items.length === 0) return [];
  const params: unknown[] = [];
  const result = await pool.query<WorkflowRunRow>(stoppedItemRunsSql(params, scope), params);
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

/**
 * The read behind `listStoppedItemRuns`, named so a test can explain it.
 *
 * Every candidate is answered by two seeks: the item's later steps and the item row. The
 * steps of an item are read through `idx_workflow_runs_item_steps`, which holds only runs that
 * do not observe their item, in start order, and whose predicate the `stepRun` terms below
 * state as written. An index over every run of the item left the "is a later step run of this
 * item still owed" check reading each observing run and its metadata: one shown stop on an item
 * a workflow kept observing cost 1.5 s per read at 49 000 runs.
 *
 * A scope (`StoppedItemRunsScope`) narrows the same rule to its candidates: the named runs and
 * the last step of each named item, both pushed onto `params`. The rule lists
 * no other run of an item, so these are every stop the scope covers; which items a change can
 * show or hide a stop on is the caller's to say (`itemsAffectedBy`). The read costs what the
 * named runs and items cost, not what the run history does. The candidates come first in a
 * CROSS JOIN, which SQLite never reorders: given `r.id IN (...)` beside the rule's OR of
 * statuses, its planner chose the status index past a handful of ids and read the history.
 * The last step is ordered as the later-step check below orders runs, so both agree on ties.
 */
export function stoppedItemRunsSql(
  params: unknown[],
  scope?: { runs: readonly string[]; items: readonly string[] }
): string {
  const tie = getDialect().rowOrderTieBreaker;
  const candidates = [
    ...(scope !== undefined && scope.runs.length > 0
      ? [
          `SELECT id AS scoped_id FROM remote_agent_workflow_runs
            WHERE id IN (${sqlInList(params, scope.runs)})`,
        ]
      : []),
    ...(scope !== undefined && scope.items.length > 0
      ? [
          `SELECT (SELECT l.id FROM remote_agent_workflow_runs l
                    WHERE l.item_id = t.id AND ${stepRun('l')}
                    ORDER BY l.started_at DESC, l.${tie} DESC LIMIT 1) AS scoped_id
             FROM remote_agent_items t WHERE t.id IN (${sqlInList(params, scope.items)})`,
        ]
      : []),
  ];
  const from =
    scope === undefined
      ? 'remote_agent_workflow_runs r'
      : `(${candidates.join(' UNION ')}) c
     CROSS JOIN remote_agent_workflow_runs r`;
  const where = scope === undefined ? '' : 'r.id = c.scoped_id AND ';
  return `SELECT r.*, CAST(r.origin AS TEXT) AS origin
     FROM ${from}
     WHERE ${where}((r.status = 'failed'
            AND ${getDialect().jsonText('r.metadata', `${RUN_STOP_REASON_METADATA_KEY}.reason`)} = 'outcome_unknown')
       OR (r.item_id IS NOT NULL AND ${stepRun('r')}
       AND ((r.status = 'completed'
             AND (${getDialect().jsonText('r.metadata', ITEM_STOPPED_METADATA_KEY)} IS NOT NULL
               -- Its asks or waits were its next step; once they close, nothing else is.
               OR (r.parent_run_id IS NULL
                 AND (EXISTS (SELECT 1 FROM remote_agent_item_asks
                               WHERE run_id = CAST(r.id AS TEXT))
                   OR EXISTS (SELECT 1 FROM remote_agent_item_waits
                               WHERE run_id = CAST(r.id AS TEXT))))))
         OR ${endedStepStop('r')})
       AND NOT EXISTS (
         SELECT 1 FROM remote_agent_workflow_runs n
         WHERE n.item_id = r.item_id AND n.id <> r.id AND ${stepRun('n')}
           -- Implied by the OR below; stated so the steps index seeks from this run's start.
           AND n.started_at >= r.started_at
           AND (n.started_at > r.started_at
             OR (n.started_at = r.started_at AND n.${tie} > r.${tie}))
       )
       -- A later run that was deleted still moved the item on.
       AND NOT EXISTS (SELECT 1 FROM remote_agent_items i
                        WHERE i.id = r.item_id
                          AND (i.moved_on_at > r.started_at
                            OR (i.moved_on_at = r.started_at AND i.moved_on_tie > r.${tie})))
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
 * SQL true when ended run `alias` is a stop by its status alone: a cancelled top-level run,
 * since a cancel or abandon ends the run and decides nothing about its item, or a failed
 * top-level run with no scheduled resume, which would move on by itself. The one statement of
 * it, for the stops listed (`stoppedItemRunsSql`) and the stops a refusal shows on
 * (`refusalStopRun`).
 */
export function endedStepStop(alias: string): string {
  return `((${alias}.status = 'cancelled' AND ${alias}.parent_run_id IS NULL)
         OR (${alias}.status = 'failed' AND ${alias}.parent_run_id IS NULL
             AND ${getDialect().jsonText(`${alias}.metadata`, 'scheduled_resume.resumeAt')} IS NULL))`;
}

/**
 * The failed runs attention still tells of that no stop shows (`IWorkflowStore.listRunFailures`):
 * a run that observes its item, a top-level run on no item, or one that failed at launch
 * (`runFailureListed`). Kept apart from the stops above: no step on an item closes one, only
 * a later run of its own workflow (`laterRunOfSameWork`), its resume or its abandon.
 */
export async function listRunFailures(
  runIds?: readonly string[]
): Promise<AttentionRead<WorkflowRun>[]> {
  if (runIds?.length === 0) return [];
  const tie = getDialect().rowOrderTieBreaker;
  const params: unknown[] = [];
  const named = runIds === undefined ? '' : `r.id IN (${sqlInList(params, runIds)}) AND `;
  const text = (path: string): string => getDialect().jsonText('r.metadata', path);
  const result = await pool.query<WorkflowRunRow>(
    `SELECT r.*, CAST(r.origin AS TEXT) AS origin
       FROM remote_agent_workflow_runs r
      WHERE ${named}r.status = 'failed' AND r.parent_run_id IS NULL
        -- A superset of what runFailureListed reads, status included; it decides each row below.
        AND (${text(RUN_FAILED_METADATA_KEY)} IS NOT NULL
          OR ${text(`${RUN_STOP_REASON_METADATA_KEY}.reason`)} = 'launch_failed')
        -- A failed run with a scheduled resume is due to move on by itself.
        AND ${text('scheduled_resume.resumeAt')} IS NULL
        AND COALESCE(${text(`${RUN_STOP_REASON_METADATA_KEY}.reason`)}, '') <> 'outcome_unknown'
        AND NOT EXISTS (
          SELECT 1 FROM remote_agent_workflow_runs n
           WHERE ${laterRunOfSameWork('n', 'r', tie)})
      ORDER BY r.started_at, r.${tie}`,
    params
  );
  return readableRuns(result.rows).filter(run => 'type' in run || runFailureListed(run));
}

/**
 * SQL true when run `later` closes the failure of run `failed`: a run of the same workflow that
 * started after it, on the same item, or for a run on no item, a top-level run on no item in
 * the same project. That covers a restart and the next scheduled run alike.
 */
function laterRunOfSameWork(later: string, failed: string, tie: string): string {
  const same = getDatabaseType() === 'sqlite' ? 'IS' : 'IS NOT DISTINCT FROM';
  return `${later}.workflow_name = ${failed}.workflow_name
             AND (${later}.item_id = ${failed}.item_id
               OR (${failed}.item_id IS NULL AND ${later}.item_id IS NULL
                 AND ${later}.parent_run_id IS NULL
                 AND ${later}.codebase_id ${same} ${failed}.codebase_id))
             AND ${startedAfter(later, failed, tie)}`;
}

/**
 * Whether a step started on run `runId`'s item after it, or one since deleted moved the item
 * on: its stop is then no longer the item's, so it shows nothing it recorded.
 */
export async function steppedPast(query: Query, runId: string): Promise<boolean> {
  const tie = getDialect().rowOrderTieBreaker;
  const result = await query(
    `SELECT 1 FROM remote_agent_workflow_runs r
      WHERE r.id = $1
        AND (EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                      WHERE n.item_id = r.item_id AND n.id <> r.id AND ${stepRun('n')}
                        AND ${startedAfter('n', 'r', tie)})
          OR EXISTS (SELECT 1 FROM remote_agent_items i
                      WHERE i.id = r.item_id
                        AND (i.moved_on_at > r.started_at
                          OR (i.moved_on_at = r.started_at AND i.moved_on_tie > r.${tie}))))`,
    [runId]
  );
  return result.rows.length > 0;
}

/** SQL true when run `later` started after run `earlier`, in the order the stops use. */
function startedAfter(later: string, earlier: string, tie: string): string {
  return `${later}.started_at >= ${earlier}.started_at
             AND (${later}.started_at > ${earlier}.started_at
               OR (${later}.started_at = ${earlier}.started_at AND ${later}.${tie} > ${earlier}.${tie}))`;
}

/**
 * Before deleting runs, record on the failed runs a deleted run closed (`laterRunOfSameWork`)
 * that they are closed, as `run_failed: false`: without that run the old failure would be
 * listed again (`runFailureListed`). A launch failure is listed with no key at all, so the
 * closure is a value rather than the key's removal. A failed run whose metadata does not parse
 * records nothing, and must not keep another run from being deleted.
 */
export async function closeRunFailuresBefore(query: Query, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const dialect = getDialect();
  const runs = 'remote_agent_workflow_runs';
  const params: unknown[] = [];
  const named = sqlInList(params, ids);
  const merge = dialect.jsonMerge(
    'metadata',
    params.push(JSON.stringify({ [RUN_FAILED_METADATA_KEY]: false }))
  );
  // The predicate names only the ids, so the statement that reads the rows names every
  // parameter it is given (PostgreSQL rejects an unreferenced one).
  const where = `status = 'failed'
        AND (${recordedText('metadata', RUN_FAILED_METADATA_KEY)} IS NOT NULL
          OR ${recordedText('metadata', `${RUN_STOP_REASON_METADATA_KEY}.reason`)} = 'launch_failed')
        AND EXISTS (
          SELECT 1 FROM ${runs} n
           WHERE n.id IN (${named})
             AND ${laterRunOfSameWork('n', runs, dialect.rowOrderTieBreaker)})`;
  await mergeMetadata(
    { table: runs, where, params: params.slice(0, ids.length) },
    `UPDATE ${runs} SET metadata = ${merge}
      WHERE ${where}`,
    params,
    { query }
  );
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
 * undefined when it is not: the one rule for where a refusal shows, read by every write of a
 * refusal onto a stop and by `listStoredRefusedStarts`, which lists a refusal on its own unless
 * that stop records it. Such a run is a step on an item (`stepRun`; a run that observes its
 * item is never a stop) that completed, or that ended as a stop by status (`endedStepStop`),
 * and is not a failure attention lists as a failed run (`runFailureListed`). `stop` is what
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
  if (causedBy !== undefined) await recordRunRefusedStart(query, causedBy.runId, refusal);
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
 * off the causing run's stop: a retry (`archon trigger retry`, `--grant` included) either starts
 * the start or is refused again, which records its own refusal there, and a withdrawal
 * (`archon trigger withdraw`) drops it. The refused receipt keeps its row.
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
