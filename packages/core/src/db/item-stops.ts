/**
 * Stopped items: the completed runs that recorded a stop in the write that completed them
 * (`item_stopped` in the run's metadata, see `itemStoppedMetadata`), and the failed top-level
 * runs, read for the attention queue while each is still its item's last step.
 */
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { DEPENDS_ON_LINK_KIND } from '@archon/workflows/schemas/item-link';
import type { StoppedItemRunsScope } from '@archon/workflows/store';
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  RUN_ENDED_SOURCE_ACTOR,
  sourceReceiptInputSchema,
} from '@archon/workflows/schemas/resource-start';
import {
  ITEM_STOPPED_METADATA_KEY,
  itemStoppedMetadata,
  readItemStopped,
  RUN_STOP_REASON_METADATA_KEY,
  type StoppedLimit,
  type StoppedRefusal,
} from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { getDatabaseType, getDialect, pool } from './connection';
import { stepRun } from './item-step';
import type { TransactionQuery as Query } from './resource-slots';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { getLog } from './workflow-run-shared';

/**
 * The steps that stopped their item and are still its last step (see
 * `IWorkflowStore.listStoppedItemRuns`): a completed run that recorded a stop, or a failed
 * top-level run with no scheduled resume, which nothing moves on by itself. A run that
 * observes its item (`stepRun`) is no step: it is never listed and ends no stop. Runs on an
 * item are ordered as `getItemRuns` orders them: by start time, and on SQLite, which records
 * it to the second, by insertion order within a second. Any step after this one, in any
 * status, ends the stop, and so does one deleted since (`moved_on_at` on the item, recorded
 * by the delete). A stage the run's end, settled asks or nodes started on its item is such a
 * step once its run exists; until then the store adapter holds the stop back while that start
 * is a step or unprepared, and holds it back for any unprepared start on the item whatever
 * caused it (`listItemStarts`), so whether anything followed is never decided at
 * completion, and a run that observes the item leaves the stop listed. A run that still
 * has an open ask is not listed: the ask is in attention and is what needs someone, and the
 * stop shows once it closes. Nor is one with an open wait, unless its stop names a refused
 * start: a wait not yet overdue is in no list, so the refusal beside it would show nowhere.
 * A run that failed with stop reason `outcome_unknown` is listed by status alone, child runs
 * and runs with no item included: only resuming or abandoning it ends that.
 *
 * With `scope`, only the runs it covers (`StoppedItemRunsScope`); one that covers nothing
 * reads nothing.
 */
export async function listStoppedItemRuns(
  scope?: StoppedItemRunsScope
): Promise<AttentionRead<WorkflowRun>[]> {
  if (scope !== undefined && scope.runs.length === 0 && !scope.dependents) return [];
  const result = await pool.query<WorkflowRunRow>(
    stoppedItemRunsSql(
      scope === undefined ? undefined : { runs: scope.runs.length, dependents: scope.dependents }
    ),
    scope === undefined ? undefined : [...scope.runs]
  );
  const runs: AttentionRead<WorkflowRun>[] = [];
  for (const row of result.rows) {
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
 * A scope (`StoppedItemRunsScope`) narrows the same rule to its candidates: the named runs,
 * bound as `$1`..`$n`, and the last step of their items and, with `dependents`, of every item
 * with an active `depends_on` link. The rule lists no other run of an item, so a change to the
 * named runs can show or hide no other stop on their items. Whether a dependency still holds
 * a stop back is `stoppedItems`'s to decide, through work orders however nested, so this read
 * does not follow links toward the blocker: it hands over every stop a dependency may hold,
 * found through `idx_item_links_depends_on`, which holds only active `depends_on` links. The
 * read costs what the named runs and the open dependencies cost, not what the run history
 * does. The candidates come first in a CROSS JOIN, which SQLite never reorders: given
 * `r.id IN (...)` beside the rule's OR of statuses, its planner chose the status index past a
 * handful of ids and read the history. The last step is ordered as the later-step check below
 * orders runs, so both agree on ties.
 */
export function stoppedItemRunsSql(scope?: { runs: number; dependents: boolean }): string {
  const tie = getDatabaseType() === 'sqlite' ? 'rowid' : 'id';
  const ids = Array.from({ length: scope?.runs ?? 0 }, (_, i) => `$${String(i + 1)}`).join(', ');
  const named = ids.length > 0;
  const items = [
    ...(named
      ? [
          `SELECT s.item_id FROM remote_agent_workflow_runs s
            WHERE s.id IN (${ids}) AND s.item_id IS NOT NULL`,
        ]
      : []),
    ...(scope?.dependents === true
      ? [
          // Without statistics SQLite prefers the index of every active link, of any kind.
          `SELECT k.from_item_id AS item_id FROM remote_agent_item_links k${
            getDatabaseType() === 'sqlite' ? ' INDEXED BY idx_item_links_depends_on' : ''
          }
            WHERE k.kind = '${DEPENDS_ON_LINK_KIND}' AND k.ended_at IS NULL`,
        ]
      : []),
  ];
  const candidates = [
    ...(named
      ? [`SELECT id AS scoped_id FROM remote_agent_workflow_runs WHERE id IN (${ids})`]
      : []),
    `SELECT (SELECT l.id FROM remote_agent_workflow_runs l
              WHERE l.item_id = t.item_id AND ${stepRun('l')}
              ORDER BY l.started_at DESC, l.${tie} DESC LIMIT 1) AS scoped_id
       FROM (${items.join(' UNION ')}) t`,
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
             AND ${getDialect().jsonText('r.metadata', ITEM_STOPPED_METADATA_KEY)} IS NOT NULL)
         OR (r.status = 'failed' AND r.parent_run_id IS NULL
             -- A failed run with a scheduled resume is due to move on by itself.
             AND ${getDialect().jsonText('r.metadata', 'scheduled_resume.resumeAt')} IS NULL))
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
       AND NOT EXISTS (SELECT 1 FROM remote_agent_item_asks
                        WHERE run_id = CAST(r.id AS TEXT) AND closed_as IS NULL)
       AND (${getDialect().jsonText('r.metadata', `${ITEM_STOPPED_METADATA_KEY}.refused`)} IS NOT NULL
         OR NOT EXISTS (SELECT 1 FROM remote_agent_item_waits
                         WHERE run_id = CAST(r.id AS TEXT) AND closed_as IS NULL))))
     ORDER BY r.started_at, r.${tie}`;
}

/**
 * The run that caused a start, from the receipt's stored source actor: a run whose end (a
 * run-ended binding) or settled asks (an asks-settled binding) started it. Undefined for a
 * start anything else caused (a fire, a schedule, a webhook), whatever its delivery id.
 * Throws on an actor that does not parse; a writer lets that fail its transaction.
 */
export function causingRun(stored: unknown): string | undefined {
  const actor = sourceReceiptInputSchema.shape.sourceActor.safeParse(
    typeof stored === 'string' ? JSON.parse(stored) : (stored ?? null)
  );
  const source = actor.success ? actor.data : undefined;
  return source?.source === RUN_ENDED_SOURCE_ACTOR || source?.source === ASKS_SETTLED_SOURCE_ACTOR
    ? source.id
    : undefined;
}

/**
 * Record that a refused start stopped its item, inside the refusing transaction: on the
 * completed run whose end (a run-ended binding) or settled asks (an asks-settled binding)
 * caused the start. A start caused by anything else (a fire, a schedule, a node) has no
 * such run. Admission refuses at a start limit (`limit`), which stops the item only when the
 * start was on the run's own item (`itemKey`, not a linked start) and the run left no open
 * ask or wait: then it is the item's last step. A start refused before launch (`refused`)
 * is always recorded, so the causing run says what it failed to start; whether the item
 * needs someone is `listStoppedItemRuns`'s to decide.
 */
export async function recordRefusedStartStop(
  query: Query,
  receiptId: string,
  refusal: { limit: StoppedLimit; itemKey: string } | { refused: StoppedRefusal }
): Promise<void> {
  const receipt = (
    await query<{ source_actor: unknown }>(
      'SELECT source_actor FROM remote_agent_start_receipts WHERE id = $1',
      [receiptId]
    )
  ).rows[0];
  const causedBy = causingRun(receipt?.source_actor);
  if (causedBy !== undefined) await recordRunRefusedStart(query, causedBy, refusal);
}

/**
 * The write behind `recordRefusedStartStop`, on a run already known to have caused the
 * start: `runId`'s end or settled asks, or the run whose met wait a wake binding was
 * refused for. Nothing is written when that run is not a completed run on an item.
 */
export async function recordRunRefusedStart(
  query: Query,
  runId: string,
  refusal: { limit: StoppedLimit; itemKey: string } | { refused: StoppedRefusal }
): Promise<void> {
  const source = { id: runId };
  // Locked, so a sibling binding's refusal in another transaction adds to this stop rather
  // than replacing it: a limit and the preparation refusals of one run's end are kept together.
  const limited =
    'limit' in refusal
      ? `AND EXISTS (SELECT 1 FROM remote_agent_items i
                      WHERE i.id = remote_agent_workflow_runs.item_id AND i.key = $2)
         AND NOT EXISTS (SELECT 1 FROM remote_agent_item_asks
                          WHERE run_id = $3 AND closed_as IS NULL)
         AND NOT EXISTS (SELECT 1 FROM remote_agent_item_waits
                          WHERE run_id = $3 AND closed_as IS NULL)`
      : '';
  const run = (
    await query<{ metadata: unknown }>(
      `SELECT metadata FROM remote_agent_workflow_runs
        WHERE id = $1 AND status = 'completed' AND item_id IS NOT NULL
          ${limited}${getDialect().rowLock()}`,
      // The run id twice: the runs table keys it as a UUID on PostgreSQL, asks and waits as text.
      'limit' in refusal ? [source.id, refusal.itemKey, source.id] : [source.id]
    )
  ).rows[0];
  if (run === undefined) return;
  await query(
    `UPDATE remote_agent_workflow_runs SET metadata = ${getDialect().jsonMerge('metadata', 2)} WHERE id = $1`,
    [source.id, JSON.stringify(withRefusal(run.metadata, refusal))]
  );
}

/** The run's stop with `refusal` added: a limit replaces the limit, a refusal is appended. */
function withRefusal(
  metadata: unknown,
  refusal: { limit: StoppedLimit } | { refused: StoppedRefusal }
): Record<string, unknown> {
  const stored = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
  const { summary, ...prior } = readItemStopped((stored ?? {}) as Record<string, unknown>) ?? {
    summary: null,
  };
  return itemStoppedMetadata(
    summary,
    'limit' in refusal
      ? { ...prior, limit: refusal.limit }
      : { ...prior, refused: [...(prior.refused ?? []), refusal.refused] }
  );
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
    for (const { bindingId, refused } of evaluatedBindings ?? [])
      if (refused !== undefined)
        await recordRefusedStartStop(query, receiptId, {
          refused: { receiptId, bindingId, ...refused, refusedAt: receivedAt },
        });
  }
}
