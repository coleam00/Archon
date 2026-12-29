/**
 * Row writes on workflow runs that are not lifecycle transitions: partial
 * updates, activity stamps, the checkout baseline, tool-call attention, the
 * write-back claim, deleting terminal runs, and run retention's file claim and event
 * deletion. Re-exported from the `./workflows` entry.
 */

import { isDeepStrictEqual } from 'node:util';
import {
  mutableRunMetadata,
  START_EXECUTOR_METADATA_KEY,
  UNOWNED_REDISPATCH_METADATA_KEY,
} from '@archon/workflows/schemas/run-metadata';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import type { CheckoutObservation } from '@archon/workflows/schemas/checkout-observation';
import {
  TERMINAL_WORKFLOW_STATUSES,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  replaceStreamToolCallAttention,
  toolCallAttentionArraySchema,
  validateWorkflowWaitMetadata,
  type LiveRunStatus,
  type ToolCallAttention,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import {
  DISPOSABLE_PROVIDER_EVENT_TYPES,
  type DeletedWorkflowRun,
  type RunEventRetention,
  type RunEventRetentionBatch,
  type RunFilesKeptReason,
  type RunFilesRetention,
} from '@archon/workflows/store';
import { getDatabase, getDialect, pool } from './connection';
import type { TransactionQuery as Query } from './resource-slots';
import { insertWorkflowEvent } from './workflow-events';
import { stepRun } from './item-step';
import { closeRunFailuresBefore } from './item-stops';
import { getWorkflowRun } from './workflow-run-reads';
import { getLog, lockedRunRow } from './workflow-run-shared';
import { mergeMetadata } from './metadata-merge';
import { sqlInList } from './sql-in-list';
import { lockConversationOwnership } from './conversation-ownership';
import { assertPublicConversation } from './workflow-origin-anchor';
import { readWorkflowRunOrigin } from './workflow-run-normalization';

/**
 * Write-once run checkout baseline (#3305). The `IS NULL` guard makes the first value
 * permanent in the store itself, so a retried or concurrent writer can never replace the
 * observation the run actually started from; every caller gets the persisted value back.
 */
export async function recordWorkflowRunCheckoutBaseline(
  id: string,
  baseline: CheckoutObservation
): Promise<CheckoutObservation> {
  await pool.query(
    `UPDATE remote_agent_workflow_runs SET checkout_baseline = $1
      WHERE id = $2 AND checkout_baseline IS NULL`,
    [JSON.stringify(baseline), id]
  );
  const run = await getWorkflowRun(id);
  if (!run) throw new Error(`Workflow run not found (id: ${id})`);
  if (run.checkout_baseline === null) {
    throw new Error(`Workflow run ${id} has no readable checkout baseline after recording one`);
  }
  return run.checkout_baseline;
}

export async function setToolCallAttention(
  runId: string,
  streamId: string,
  calls: ToolCallAttention[]
): Promise<boolean> {
  const snapshot = toolCallAttentionArraySchema.parse(calls);
  if (snapshot.some(call => call.streamId !== streamId))
    throw new Error('Tool attention stream mismatch');
  const dialect = getDialect();
  const changed = await getDatabase().withTransaction(async query => {
    const row = await lockedRunRow(query, runId);
    if (row?.status !== 'running') return false;
    const metadata = row.metadata;
    const combined = replaceStreamToolCallAttention(
      metadata[TOOL_CALL_ATTENTION_METADATA_KEY],
      streamId,
      snapshot
    );
    if (!combined) return false;
    await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id: runId },
      `UPDATE remote_agent_workflow_runs SET metadata = ${dialect.jsonMerge('metadata', 2)} WHERE id = $1`,
      [
        runId,
        JSON.stringify({ [TOOL_CALL_ATTENTION_METADATA_KEY]: combined.length ? combined : null }),
      ],
      { query }
    );
    await insertWorkflowEvent(query, {
      workflow_run_id: runId,
      event_type: 'run_attention_changed',
      data: { streamId, hasAttention: snapshot.length > 0 },
    });
    return true;
  });
  if (changed)
    getWorkflowEventEmitter().emit({
      type: 'run_attention_changed',
      runId,
      streamId,
      hasAttention: snapshot.length > 0,
    });
  return changed;
}

/**
 * Partially update non-terminal workflow state. Terminal transitions use their
 * dedicated lifecycle writers so the run row cannot outpace its durable event.
 */
export async function updateWorkflowRun(
  id: string,
  updates: Partial<Pick<WorkflowRun, 'metadata' | 'output_root'>> & {
    status?: LiveRunStatus;
    working_path?: string;
  }
): Promise<void> {
  const dialect = getDialect();
  const setClauses: string[] = [];
  const values: unknown[] = [];
  const requestedStatus: WorkflowRunStatus | undefined = updates.status;
  validateWorkflowWaitMetadata(updates.metadata);

  if (requestedStatus !== undefined && TERMINAL_WORKFLOW_STATUSES.includes(requestedStatus)) {
    throw new Error(`Terminal workflow status '${requestedStatus}' requires a lifecycle writer`);
  }

  if (requestedStatus !== undefined) {
    values.push(requestedStatus);
    setClauses.push(`status = $${values.length}`);
  }
  if (updates.metadata !== undefined) {
    // Use dialect helper for JSON merge - need to calculate the param index
    const paramIndex = values.length + 1;
    values.push(JSON.stringify(mutableRunMetadata(updates.metadata)));
    setClauses.push(`metadata = ${dialect.jsonMerge('metadata', paramIndex)}`);
  }
  if (updates.output_root !== undefined) {
    values.push(updates.output_root);
    // COALESCE makes write-once structural rather than doc-only (#2200): the
    // first non-null write sticks and every later one is a no-op, so a resume
    // that re-derived a different root (renamed codebase, #1192) can never
    // orphan the artifacts this run actually wrote. No behaviour change for the
    // executor, which already guards on a null pointer — this is the backstop
    // for any future caller that forgets to.
    setClauses.push(`output_root = COALESCE(output_root, $${values.length})`);
  }
  if (updates.working_path !== undefined) {
    values.push(updates.working_path);
    // Write-once, structurally, exactly like `output_root` above (#2872): a run
    // row created before its checkout existed — admission creates it before its
    // executor starts — gets its path from the process that resolves the checkout,
    // and no later writer can repoint a live run.
    setClauses.push(`working_path = COALESCE(working_path, $${values.length})`);
  }

  if (setClauses.length === 0) return;

  values.push(id);
  const idParam = `$${values.length}`;

  try {
    const sql = `UPDATE remote_agent_workflow_runs SET ${setClauses.join(', ')} WHERE id = ${idParam}`;
    const result =
      updates.metadata === undefined
        ? await pool.query(sql, values)
        : await mergeMetadata({ table: 'remote_agent_workflow_runs', id }, sql, values);
    if (result.rowCount === 0) {
      getLog().warn({ workflowRunId: id }, 'db.workflow_run_update_no_match');
      throw new Error(`Workflow run not found (id: ${id})`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workflow run not found')) throw error;
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_run_update_failed');
    throw new Error(`Failed to update workflow run: ${err.message}`);
  }
}

export function updateWorkflowRunMetadataIfRunning(
  id: string,
  metadata: WorkflowRun['metadata']
): Promise<boolean> {
  return mergeRunMetadataIfStatus(id, 'running', metadata);
}

export function updateWorkflowRunMetadataIfPending(
  id: string,
  metadata: WorkflowRun['metadata']
): Promise<boolean> {
  return mergeRunMetadataIfStatus(id, 'pending', metadata);
}

/**
 * Atomically claim a pending admitted start for its single automatic unowned re-dispatch.
 * Inside one transaction (row-locked on Postgres, IMMEDIATE on SQLite), verifies the run is
 * still `pending`, `unowned_redispatched` is not set, and `start_executor` still matches the
 * observed proof before clearing `start_executor` and setting `unowned_redispatched: true`.
 */
export async function claimUnownedStartForRedispatch(
  id: string,
  expectedStartExecutor: unknown
): Promise<boolean> {
  if (expectedStartExecutor === undefined || expectedStartExecutor === null) return false;
  return getDatabase().withTransaction(async query => {
    const result = await query<{ status: string; metadata: string | null }>(
      `SELECT status, CAST(metadata AS TEXT) AS metadata
         FROM remote_agent_workflow_runs WHERE id = $1${getDialect().rowLock()}`,
      [id]
    );
    const row = result.rows[0];
    if (row?.status !== 'pending') return false;
    let parsed: Record<string, unknown> = {};
    if (row.metadata) {
      try {
        const value: unknown = JSON.parse(row.metadata);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        return false;
      }
    }
    if (parsed[UNOWNED_REDISPATCH_METADATA_KEY] === true) return false;
    if (!isDeepStrictEqual(parsed[START_EXECUTOR_METADATA_KEY], expectedStartExecutor)) {
      return false;
    }
    const patch = mutableRunMetadata({
      [START_EXECUTOR_METADATA_KEY]: null,
      [UNOWNED_REDISPATCH_METADATA_KEY]: true,
    });
    const updated = await query(
      `UPDATE remote_agent_workflow_runs
          SET metadata = ${getDialect().jsonMerge('metadata', 2)}
        WHERE id = $1 AND status = 'pending'`,
      [id, JSON.stringify(patch)]
    );
    return (updated.rowCount ?? 0) > 0;
  });
}

/**
 * Record the conversation a still-pending run executes in, and the one it reports to. The
 * origin and its projected columns change together, under the same conversation locks
 * creation takes; false means the run is no longer pending and nothing was written.
 */
export async function recordPendingRunConversation(
  id: string,
  { conversationId, parentConversationId }: { conversationId: string; parentConversationId: string }
): Promise<boolean> {
  assertPublicConversation(conversationId);
  assertPublicConversation(parentConversationId);
  return getDatabase().withTransaction(async query => {
    await lockConversationOwnership(query, [conversationId, parentConversationId]);
    const result = await query<{
      status: string;
      origin: string | null;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      user_id: string | null;
    }>(
      `SELECT status, CAST(origin AS TEXT) AS origin, conversation_id, parent_conversation_id, user_id
         FROM remote_agent_workflow_runs WHERE id = $1${getDialect().rowLock()}`,
      [id]
    );
    const row = result.rows[0];
    if (row?.status !== 'pending') return false;
    const origin = { ...readWorkflowRunOrigin(row), conversationId, parentConversationId };
    await query(
      `UPDATE remote_agent_workflow_runs
          SET origin = $2, conversation_id = $3, parent_conversation_id = $4
        WHERE id = $1`,
      [id, JSON.stringify(origin), conversationId, parentConversationId]
    );
    return true;
  });
}

async function mergeRunMetadataIfStatus(
  id: string,
  status: 'running' | 'pending',
  metadata: WorkflowRun['metadata']
): Promise<boolean> {
  validateWorkflowWaitMetadata(metadata);
  const result = await mergeMetadata(
    { table: 'remote_agent_workflow_runs', id },
    `UPDATE remote_agent_workflow_runs
     SET metadata = ${getDialect().jsonMerge('metadata', 2)}
     WHERE id = $1 AND status = $3`,
    [id, JSON.stringify(mutableRunMetadata(metadata)), status]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Atomically CLAIM the container write-back apply before the live root is mutated
 * (R2-F4). A conditional UPDATE that sets `metadata.writeback_apply_claimed = true`
 * only while it is unset — so exactly one resume wins the claim. Returns whether
 * THIS caller won. The caller must apply the overlay only on `claimed === true`, and
 * release the claim (`releaseWritebackClaim`) only when an apply failure provably wrote
 * nothing, so a `workflow resume` can retry that one. A claim that stays set without a
 * recorded resolution (a crash, a lost resolution write, or a failure that may have
 * written) makes the next resume refuse to apply and fail the run for operator
 * reconciliation, so no path applies twice.
 */
export async function claimWriteback(id: string): Promise<{ claimed: boolean }> {
  const dialect = getDialect();
  const extract = getDialect().jsonText('metadata', 'writeback_apply_claimed');
  try {
    const result = await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id },
      `UPDATE remote_agent_workflow_runs
       SET metadata = ${dialect.jsonMerge('metadata', 2)}
       WHERE id = $1 AND (${extract} IS NULL)`,
      [id, JSON.stringify({ writeback_apply_claimed: true })]
    );
    return { claimed: (result.rowCount ?? 0) > 0 };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_claim_writeback_failed');
    throw new Error(`Failed to claim write-back apply: ${err.message}`);
  }
}

/**
 * Release a previously-claimed write-back apply (R2-F4) after an apply failed in a way
 * that provably wrote nothing, so a subsequent `workflow resume` can re-claim and retry.
 * A failure that may have written keeps the claim, and the run refuses for
 * reconciliation. The explicit null removes the key on both dialects (see jsonMerge),
 * so `claimWriteback`'s `IS NULL` check sees an unclaimed run. Best-effort — a failure
 * here leaves the claim set (the volume is preserved regardless; the operator
 * reconciles manually).
 */
export async function releaseWritebackClaim(id: string): Promise<void> {
  const dialect = getDialect();
  await mergeMetadata(
    { table: 'remote_agent_workflow_runs', id },
    `UPDATE remote_agent_workflow_runs
     SET metadata = ${dialect.jsonMerge('metadata', 2)}
     WHERE id = $1`,
    [id, JSON.stringify({ writeback_apply_claimed: null })]
  );
}

/**
 * Update last_activity_at timestamp for a workflow run.
 * Used for activity-based staleness detection.
 * Throws on failure so callers can track consecutive failures.
 */
export async function updateWorkflowActivity(id: string): Promise<void> {
  const dialect = getDialect();
  await pool.query(
    `UPDATE remote_agent_workflow_runs SET last_activity_at = ${dialect.now()} WHERE id = $1`,
    [id]
  );
}

const terminalList = TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ');

/**
 * A run that left asks still open on its item is kept: its events hold the record of the
 * set (who answered, the settle), and its starter decides who may answer them. So is one
 * that left waits still open: its starter decides who may withdraw them, and the stage they
 * wake reads its result. Cleanup deletes it once the sets are closed. `id` is cast because `run_id` is TEXT and a run id
 * is a UUID on PostgreSQL.
 */
const NO_OPEN_ASKS = `NOT EXISTS (
  SELECT 1 FROM remote_agent_item_asks
  WHERE remote_agent_item_asks.run_id = CAST(remote_agent_workflow_runs.id AS TEXT)
    AND remote_agent_item_asks.closed_as IS NULL)
  AND NOT EXISTS (
  SELECT 1 FROM remote_agent_item_waits
  WHERE remote_agent_item_waits.run_id = CAST(remote_agent_workflow_runs.id AS TEXT)
    AND remote_agent_item_waits.closed_as IS NULL)`;

/**
 * A run with a sub-run that has not ended, at any depth, is kept: deleting it nulls the
 * sub-run's parent link (ON DELETE SET NULL), which splits the tree `concurrency.runs`
 * counts as one. The walk goes up from every live run, like `countedTrees`, so it keeps a
 * finished middle run too and the tree is never half deleted.
 *
 * Neither this nor the single delete's check is atomic with a sub-run that starts or resumes
 * while the delete runs: on PostgreSQL such a sub-run can miss the check and lose its parent,
 * and the run limit then miscounts that tree by one until it ends. Locking the tree against
 * that was ruled not worth its cost (2026-11-22): it orders deletion against admission and
 * resume, which can deadlock, and makes cleanup lock every old tree.
 */
const NO_LIVE_DESCENDANTS = `remote_agent_workflow_runs.id NOT IN (
  WITH RECURSIVE up(id, parent_run_id) AS (
    SELECT id, parent_run_id FROM remote_agent_workflow_runs WHERE status NOT IN (${terminalList})
    UNION
    SELECT p.id, p.parent_run_id FROM remote_agent_workflow_runs p JOIN up ON p.id = up.parent_run_id)
  SELECT id FROM up)`;

/** A run a run hold names is kept: its row carries the slots and checkout the hold occupies. */
const NO_RUN_HOLD = `NOT EXISTS (
  SELECT 1 FROM remote_agent_run_holds rh WHERE rh.run_id = remote_agent_workflow_runs.id)`;

/**
 * A run that a run which has not ended continues from is kept: the adopter reads the
 * source's artifacts as `$ADOPTED_RUN_DIR`, and deleting the source removes them.
 */
const NO_LIVE_ADOPTERS = `NOT EXISTS (
  SELECT 1 FROM remote_agent_workflow_runs adopter
  WHERE adopter.adopted_from_run_id = remote_agent_workflow_runs.id
    AND adopter.status NOT IN (${terminalList}))`;

/**
 * Before deleting top-level steps on items, record on each item when the newest of them
 * started (`moved_on_at`); a run that observes its item moved nothing on: the deletion removes the run that moved the item on, and a stop
 * from before it must stay closed (`listStoppedItemRuns`). Nothing about the stop is erased.
 */
async function recordItemsMovedOn(query: Query, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  // The same order `listStoppedItemRuns` reads runs in: start time, then this tie-break.
  const tie = getDialect().rowOrderTieBreaker;
  const params: unknown[] = [];
  const list = sqlInList(params, ids);
  const deleted = await query<{ item_id: string; started_at: unknown; tie: unknown }>(
    `SELECT item_id, started_at, ${tie} AS tie FROM remote_agent_workflow_runs
      WHERE id IN (${list}) AND item_id IS NOT NULL AND parent_run_id IS NULL
        AND ${stepRun('remote_agent_workflow_runs')}
      ORDER BY started_at, ${tie}`,
    params
  );
  // Oldest first, so each item ends on its newest deleted run.
  for (const row of deleted.rows)
    await query(
      `UPDATE remote_agent_items SET moved_on_at = $2, moved_on_tie = $3
        WHERE id = $1 AND (moved_on_at IS NULL OR moved_on_at < $2
          OR (moved_on_at = $2 AND moved_on_tie < $3))`,
      [row.item_id, row.started_at, row.tie]
    );
}

/** Ids per `IN (...)` list: far under SQLite's and PostgreSQL's bound-parameter limits. */
const DELETE_CHUNK = 500;

/**
 * How old a run is, for the old-run sweep (`runDeleteOld`) and run-file retention alike: when
 * it ended, however long ago it started. Every terminal write records `completed_at` and a
 * resume clears it, so an ended run's `completed_at` is never before its latest start; a row
 * with none (one that has not ended, or an older writer's) is measured from its latest start,
 * the later of `started_at` and `active_phase_started_at`. A CASE rather than GREATEST or
 * SQLite's scalar MAX: both dialects accept it, and a NULL `active_phase_started_at` falls to
 * `started_at`. The file store's `endedAt` states the same rule in TypeScript; the store
 * conformance case 'cleanup ages %s runs by when they ended, and older writers by their latest
 * start' holds the two together on SQLite, PostgreSQL and the file store.
 */
const RUN_ENDED_AT =
  'COALESCE(completed_at, CASE WHEN active_phase_started_at > started_at THEN active_phase_started_at ELSE started_at END)';

/** Ended (`RUN_ENDED_AT`) before `$1` days ago: a long run keeps its row and files for the whole window after it ends. */
function endedBefore(): string {
  return `${RUN_ENDED_AT} < ${getDialect().nowMinusDays(1)}`;
}

/**
 * Every guard that keeps an old run, its row and its files: each predicate holds for a run it
 * does not keep, keyed by the reason run-file retention reports when it fails, in the order
 * the listing tests them (string keys keep insertion order). The claims require every
 * predicate and the listing names the first that fails, so both read this one table; the
 * `Record` makes a guard without a reason, or a reason without a guard, a type error.
 */
const RETENTION_GUARDS: Record<RunFilesKeptReason, string> = {
  not_ended: `status IN (${terminalList})`,
  run_hold: NO_RUN_HOLD,
  open_asks_or_waits: NO_OPEN_ASKS,
  live_sub_run: NO_LIVE_DESCENDANTS,
  live_continuation: NO_LIVE_ADOPTERS,
};
const retentionGuards = Object.entries(RETENTION_GUARDS) as [RunFilesKeptReason, string][];

/** Every guard holds: what `deleteOldWorkflowRuns` and `retireRunFiles` claim under their lock. */
const ENDED_AND_UNREFERENCED = retentionGuards
  .map(([, keeps]) => `(${keeps})`)
  .join('\n           AND ');

/** The reason of the first guard that fails, or NULL when the run is eligible. */
const FIRST_KEPT_REASON = `CASE ${retentionGuards
  .map(([reason, keeps]) => `WHEN NOT (${keeps}) THEN '${reason}'`)
  .join('\n                   ')}
              END`;

/** The old runs: what `deleteOldWorkflowRuns` deletes and `listOldWorkflowRuns` lists. */
function oldRuns(): string {
  return `SELECT id, output_root, codebase_id FROM remote_agent_workflow_runs
         WHERE ${endedBefore()}
           AND ${ENDED_AND_UNREFERENCED}`;
}

function assertWindowDays(olderThanDays: number): void {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 0) {
    throw new Error(
      `Invalid olderThanDays: ${String(olderThanDays)} (must be a non-negative integer)`
    );
  }
}

/**
 * Delete terminal workflow runs older than the given number of days, except those kept above.
 * Returns the deleted rows, so the caller can remove their files.
 *
 * The SQLite adapter refuses `DELETE ... RETURNING`, so this selects the rows and then
 * deletes exactly those ids. The select must lock what it returns: on PostgreSQL a run that
 * resumes between the select and the delete would otherwise be deleted while running, and
 * its files removed. `FOR UPDATE` makes such a resume wait for this transaction, and a resume
 * that committed first leaves its row failing the status check, so it is not selected.
 * SQLite needs no lock: the transaction holds the write lock from BEGIN. A sub-run that starts in between is the gap `NO_LIVE_DESCENDANTS` already accepts.
 */
export async function deleteOldWorkflowRuns(
  olderThanDays: number
): Promise<{ runs: DeletedWorkflowRun[] }> {
  assertWindowDays(olderThanDays);
  try {
    return await getDatabase().withTransaction(async query => {
      const selected = await query<DeletedWorkflowRun>(`${oldRuns()}${getDialect().rowLock()}`, [
        olderThanDays,
      ]);
      const runs = [...selected.rows];
      for (let start = 0; start < runs.length; start += DELETE_CHUNK) {
        const ids = runs.slice(start, start + DELETE_CHUNK).map(run => run.id);
        const params: unknown[] = [];
        const list = sqlInList(params, ids);
        await recordItemsMovedOn(query, ids);
        await closeRunFailuresBefore(query, ids);
        // Events first: they reference the run row.
        await query(
          `DELETE FROM remote_agent_workflow_events WHERE workflow_run_id IN (${list})`,
          params
        );
        await query(`DELETE FROM remote_agent_workflow_runs WHERE id IN (${list})`, params);
      }
      return { runs };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, olderThanDays }, 'db.workflow_runs_cleanup_failed');
    throw new Error(`Failed to clean up old workflow runs: ${err.message}`);
  }
}

/** The runs `deleteOldWorkflowRuns(olderThanDays)` would delete now; reads only. */
export async function listOldWorkflowRuns(
  olderThanDays: number
): Promise<{ runs: DeletedWorkflowRun[] }> {
  assertWindowDays(olderThanDays);
  const result = await pool.query<DeletedWorkflowRun>(oldRuns(), [olderThanDays]);
  return { runs: [...result.rows] };
}

/**
 * The runs that ended more than `olderThanDays` days ago (`endedBefore`) whose files were
 * never retired, eligible or kept with the first of `RETENTION_GUARDS` that keeps them, the
 * guards `retireRunFiles` and `deleteOldWorkflowRuns` claim by; reads only.
 */
export async function listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention> {
  assertWindowDays(olderThanDays);
  try {
    const result = await pool.query<DeletedWorkflowRun & { kept: RunFilesKeptReason | null }>(
      `SELECT id, output_root, codebase_id,
              ${FIRST_KEPT_REASON} AS kept
         FROM remote_agent_workflow_runs
        WHERE files_retired_at IS NULL AND ${endedBefore()}
        ORDER BY ${RUN_ENDED_AT}, id`,
      [olderThanDays]
    );
    const retention: RunFilesRetention = { eligible: [], kept: [] };
    for (const { kept, id, output_root, codebase_id } of result.rows) {
      const run = { id: String(id), output_root, codebase_id };
      if (kept === null) retention.eligible.push(run);
      else retention.kept.push({ run, reason: kept });
    }
    return retention;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, olderThanDays }, 'db.run_files_retention_list_failed');
    throw new Error(`Failed to list runs for run-file retention: ${err.message}`);
  }
}

/**
 * Record `files_retired_at` on each listed run still past the window (`endedBefore`) and
 * eligible, and return exactly the ids it stamped. The select locks what it returns, as
 * `deleteOldWorkflowRuns` does: a resume waits for this transaction and then misses its
 * claim, and of two passes the second finds the run retired. The SQLite adapter refuses `UPDATE ... RETURNING`, so this
 * selects the rows and then updates exactly those ids.
 */
export async function retireRunFiles(
  runIds: readonly string[],
  olderThanDays: number
): Promise<{ runIds: string[] }> {
  assertWindowDays(olderThanDays);
  try {
    return await getDatabase().withTransaction(async query => {
      const claimed: string[] = [];
      for (let start = 0; start < runIds.length; start += DELETE_CHUNK) {
        const chunk = runIds.slice(start, start + DELETE_CHUNK);
        const selectParams: unknown[] = [olderThanDays];
        const selected = await query<{ id: unknown }>(
          `SELECT id FROM remote_agent_workflow_runs
           WHERE id IN (${sqlInList(selectParams, chunk)})
             AND files_retired_at IS NULL
             AND ${endedBefore()}
             AND ${ENDED_AND_UNREFERENCED}${getDialect().rowLock()}`,
          selectParams
        );
        const ids = selected.rows.map(run => String(run.id));
        if (ids.length === 0) continue;
        const claimParams: unknown[] = [];
        await query(
          `UPDATE remote_agent_workflow_runs SET files_retired_at = ${getDialect().now()}
            WHERE id IN (${sqlInList(claimParams, ids)})`,
          claimParams
        );
        claimed.push(...ids);
      }
      return { runIds: claimed };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, olderThanDays }, 'db.run_files_retire_failed');
    throw new Error(`Failed to retire run files: ${err.message}`);
  }
}

const disposableTypes = DISPOSABLE_PROVIDER_EVENT_TYPES.map(type => `'${type}'`).join(', ');

type EventTable = 'remote_agent_workflow_events' | 'remote_agent_workflow_event_archive';

/**
 * The one rule for which rows of `table` retention deletes: disposable provider events
 * (`DISPOSABLE_PROVIDER_EVENT_TYPES`) of runs past the window and its guards, except each
 * attempt's first event (`seq` 0). Provider history orders a node's attempts by where each
 * first appears and continues a saved cursor from its attempt, so an attempt must never lose
 * every row; a missing or unreadable `seq` keeps the row too. The archive is
 * held to the same rule: an earlier deletion, such as a resume's cleanup, can move a run's
 * events there while its row stays. The runs table stays unaliased, because the guards name
 * it. `$1` is the window. Built per call: the SQL is the connected dialect's.
 */
function disposableRunEvents(table: EventTable): string {
  return `${table}.workflow_run_id = remote_agent_workflow_runs.id
   AND ${table}.event_type = 'provider_event'
   AND ${getDialect().jsonText(`${table}.data`, 'event.type')} IN (${disposableTypes})
   AND CAST(${getDialect().jsonText(`${table}.data`, 'seq')} AS BIGINT) <> 0
   AND ${endedBefore()}
   AND ${ENDED_AND_UNREFERENCED}`;
}

export async function countRunEventsPastRetention(
  olderThanDays: number
): Promise<RunEventRetention> {
  assertWindowDays(olderThanDays);
  const count = (table: EventTable) =>
    `(SELECT COUNT(*) FROM ${table} CROSS JOIN remote_agent_workflow_runs
       WHERE ${disposableRunEvents(table)})`;
  try {
    const result = await pool.query<{ live: number | string; archived: number | string }>(
      `SELECT ${count('remote_agent_workflow_events')} AS live,
              ${count('remote_agent_workflow_event_archive')} AS archived`,
      [olderThanDays]
    );
    const row = result.rows[0];
    return { kind: 'events', events: Number(row?.live ?? 0) + Number(row?.archived ?? 0) };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, olderThanDays }, 'db.run_events_retention_count_failed');
    throw new Error(`Failed to count retained run events: ${err.message}`);
  }
}

/** The SQL stores' batch position: the table and the last `event_order` examined. */
const POSITION = /^(events|archive):(0|[1-9][0-9]*)$/;

/**
 * The rows one batch deletes from `table`: `$1` is the window in days, and the batch is the
 * rows after `event_order` `$2` up to `$3`. SQLite without `ANALYZE` statistics would search
 * the events table by `event_type`, so every batch would read every provider event while it
 * holds the write lock. The archive's one index is `event_order`, so it needs no name.
 */
export function disposableEventBatchSql(table: EventTable): string {
  const dialect = getDialect();
  const index =
    table === 'remote_agent_workflow_events' ? dialect.indexedBy('idx_workflow_events_order') : '';
  return `SELECT ${table}.id, ${table}.event_order
     FROM ${table}${index} CROSS JOIN remote_agent_workflow_runs
    WHERE ${table}.event_order > $2 AND ${table}.event_order <= $3
      AND ${disposableRunEvents(table)}${dialect.rowLock('remote_agent_workflow_runs')}`;
}

/**
 * One batch of event retention: the next `limit` rows of the events table, and then of the
 * archive, by `event_order` from `after`, of which it deletes those the rule above matches.
 * Bounding the rows examined, not only those deleted, keeps each transaction short however
 * many kept rows lie between the deletable ones, and the position means no batch rereads
 * rows an earlier one passed. The select locks the runs it matches, as `retireRunFiles`
 * does, so a resume waits for this transaction. Each deleted event's `BEFORE DELETE`
 * trigger copies it into the archive, and older binaries sharing the database rely on that
 * trigger, so the batch deletes the copies instead of disabling it. The count is of rows
 * this transaction deleted: a pass that waited on another's lock finds its rows gone.
 */
export async function deleteRunEventsPastRetention(
  olderThanDays: number,
  { after, limit }: { after: string | null; limit: number }
): Promise<RunEventRetentionBatch> {
  assertWindowDays(olderThanDays);
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error(`Invalid limit: ${String(limit)} (must be a positive integer)`);
  const position = POSITION.exec(after ?? 'events:0');
  if (!position) throw new Error(`Invalid retention position: ${String(after)}`);
  const table: EventTable =
    position[1] === 'events'
      ? 'remote_agent_workflow_events'
      : 'remote_agent_workflow_event_archive';
  const from = position[2] ?? '0';
  try {
    return await getDatabase().withTransaction(async query => {
      const window = await query<{ last: string | number | null }>(
        `SELECT MAX(event_order) AS last FROM (
           SELECT event_order FROM ${table} WHERE event_order > $1
            ORDER BY event_order LIMIT $2) examined`,
        [from, limit]
      );
      const last = window.rows[0]?.last;
      if (last === null || last === undefined)
        return {
          kind: 'events',
          events: 0,
          next: table === 'remote_agent_workflow_events' ? 'archive:0' : null,
        };
      const rows = await query<{ id: string; event_order: string | number }>(
        disposableEventBatchSql(table),
        [olderThanDays, from, last]
      );
      let deleted = 0;
      if (table === 'remote_agent_workflow_events') {
        const ids = rows.rows.map(row => String(row.id));
        for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
          const chunk = ids.slice(start, start + DELETE_CHUNK);
          const params: unknown[] = [];
          deleted += (
            await query(
              `DELETE FROM remote_agent_workflow_events WHERE id IN (${sqlInList(params, chunk)})`,
              params
            )
          ).rowCount;
        }
      }
      // The archive copies the deletion above just made, or the archived rows themselves;
      // the archive's one index is `event_order`.
      const orders = rows.rows.map(row => String(row.event_order));
      for (let start = 0; start < orders.length; start += DELETE_CHUNK) {
        const chunk = orders.slice(start, start + DELETE_CHUNK);
        const params: unknown[] = [];
        const archived = (
          await query(
            `DELETE FROM remote_agent_workflow_event_archive WHERE event_order IN (${sqlInList(params, chunk)})`,
            params
          )
        ).rowCount;
        if (table === 'remote_agent_workflow_event_archive') deleted += archived;
      }
      return { kind: 'events', events: deleted, next: `${position[1]}:${String(last)}` };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, olderThanDays }, 'db.run_events_retention_failed');
    throw new Error(`Failed to remove retained run events: ${err.message}`);
  }
}
