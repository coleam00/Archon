/**
 * Lifecycle transitions of workflow runs: creating the row, claiming a pending
 * run, and the terminal completed, failed and cancelled writes with their
 * durable events. Re-exported from the `./workflows` entry.
 */

import {
  CANCELLED_REASON_METADATA_KEY,
  EXECUTION_OWNER_METADATA_KEY,
  mutableRunMetadata,
} from '@archon/workflows/schemas/run-metadata';
import { START_WAIT_METADATA_KEY } from '@archon/workflows/schemas/start-wait';
import { type IWorkflowStore, cancellationMetadata } from '@archon/workflows/store';
import {
  claimedFailureStatuses,
  sourceReleaseMetadata,
  DETACHED_LAUNCH_METADATA_KEY,
  EXECUTION_CLAIM_METADATA_KEY,
  currentExecutionOwner,
  sourceReleasedEvent,
  operatorPauseRequestWrite,
  operatorPauseWrite,
  runStopRequestWrite,
  PendingClaimRefusedError,
  RunLimitError,
  type FanOutCancelReason,
  type RunEndUsage,
  type OperatorPauseRequest,
  type SourceReleaseWrite,
  type WorkflowCancellationEventDetails,
  type CheckoutClaimedRun,
  type CheckoutUse,
} from '@archon/workflows/store';
import type { RunStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { PAUSE_CAUSE_METADATA_KEY } from '@archon/workflows/schemas/pause-cause';
import { CHANGE_SIZE_METADATA_KEY } from '@archon/workflows/schemas/change-size';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import {
  CANCELLATION_NOOP_WORKFLOW_STATUSES,
  RESUMABLE_WORKFLOW_STATUSES,
  RUN_STOP_REASON_METADATA_KEY,
  TERMINAL_WORKFLOW_STATUSES,
  isResumableRunStatus,
  workflowRunOriginSchema,
  workflowRunStatusSchema,
  validateWorkflowWaitMetadata,
  type WorkflowRun,
  type WorkflowRunOrigin,
} from '@archon/workflows/schemas/workflow-run';
import { firstFailedNodeState, observeTerminalArtifacts } from '@archon/workflows/terminal-record';
import type { NodeFailureKind } from '@archon/workflows/schemas/node-execution';
import { failureEventData, failureReasonMetadata } from '@archon/workflows/workflow-run-failure';
import type { IDatabase } from './adapters/types';
import { getDatabase, getDialect } from './connection';
import { nameTransaction } from './adapters/transaction-notes';
import { lockConversationOwnership } from './conversation-ownership';
import type { TransactionQuery } from './resource-slots';
import { decideClaim, runLimitFact } from './start-facts';
import { loadAdmissionConfig } from '../config/concurrency-config';
import { decideStart } from '@archon/workflows/start-admission';
import { placeClaimedRun } from './checkout-claim';
import { recordedText } from './item-step';
import { mergeMetadata } from './metadata-merge';
import { continuedItem, ensureItem } from './items';
import { insertWorkflowEvent } from './workflow-events';
import { assertPublicConversation, ensureWorkflowOriginAnchor } from './workflow-origin-anchor';
import { runFailedMetadata } from '@archon/workflows/schemas/item-role';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { getWorkflowRunStatus } from './workflow-run-reads';
import {
  claimCheckoutReleased,
  lockRunCheckout,
  getLog,
  lockedRunRow,
  serializeRunMetadata,
} from './workflow-run-shared';
import {
  insertTerminalWorkflowEvent,
  observeRunTerminalArtifacts,
  writeEndUsage,
} from './workflow-terminal-event';
import { reportRunTerminal } from './workflow-terminal-telemetry';
import { listResumableRunsForConversation } from './workflow-run-resume';
import { insertCausedStarts } from './start-receipt-writes';
import { recordStartLimitReset } from './start-limits';
import { insertLinkedStarts } from './linked-starts';
import { recordCompletedItemFacts } from './completed-item-facts';
import { endFailuresAfter, recordOutlasted } from './item-failures';
import { recordRefusedHandoffStops } from './item-stops';
import { closeRefusalsMovedOnBy, refusedItemOf } from './replaced-starts';
import { newRunMetadata } from './run-repairs';
import { sqlInList } from './sql-in-list';
import { takeItemTurnsOf } from './take-turn';
import { closeAbandonedFailures, takeRefusedRestarts } from './withdrawn-starts';

export type WorkflowRunInsert = Parameters<IWorkflowStore['createWorkflowRun']>[0];

export async function insertWorkflowRun(
  query: TransactionQuery,
  data: WorkflowRunInsert,
  /**
   * Set by a prepared start: its request already holds the item, or null for none, and
   * the run takes exactly that. Absent, `data.item_key` names the item, and a
   * continuation that names none stays on the item of the run it continues.
   */
  prepared?: { itemId: string | null }
): Promise<WorkflowRun> {
  validateWorkflowWaitMetadata(data.metadata);
  const metadataJson = serializeRunMetadata(await newRunMetadata(query, data));
  const origin = workflowRunOriginSchema.parse(data.origin ?? {});
  if (origin.conversationId) assertPublicConversation(origin.conversationId);
  if (origin.parentConversationId) assertPublicConversation(origin.parentConversationId);
  const physicalConversationId = origin.conversationId ?? (await ensureWorkflowOriginAnchor(query));
  try {
    // Lock the origin's conversations so a concurrent project detach cannot interleave.
    // An origin-free run has none to lock: its hidden anchor never has a project, so a
    // detach always refuses it.
    await lockConversationOwnership(query, [
      ...(origin.conversationId ? [origin.conversationId] : []),
      ...(origin.parentConversationId ? [origin.parentConversationId] : []),
    ]);
    const itemId = prepared
      ? prepared.itemId
      : data.item_key !== undefined
        ? await ensureItem(query, data.codebase_id, data.item_key)
        : data.adopted_from_run_id !== undefined
          ? await continuedItem(query, data.codebase_id, data.adopted_from_run_id)
          : null;
    // A child belongs to its root's item: a `workflow:` child records none, and a run with
    // its own item is a top-level start. Recording one beside a parent would make the child
    // read under its root while its own item's end never hides it (#6451).
    if (data.parent_run_id !== undefined && itemId !== null) {
      throw new Error(
        "A run cannot have both a parent run and an item of its own: a child run belongs to its root run's item"
      );
    }
    const { refused_item_id: refusedItem, ...row } = await insertRunRow(
      query,
      data,
      metadataJson,
      physicalConversationId,
      origin,
      itemId
    );
    await closeRefusalsMovedOnBy(query, refusedItem);
    return normalizeWorkflowRun(row);
  } catch (error) {
    throw new Error(`Failed to create workflow run: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

async function insertRunRow(
  query: TransactionQuery,
  data: WorkflowRunInsert,
  metadataJson: string,
  physicalConversationId: string,
  origin: WorkflowRunOrigin,
  itemId: string | null
): Promise<WorkflowRunRow & { refused_item_id: string | null }> {
  // The run id is a UUID wherever it is read (`preparedRunShape`). A caller may reserve it
  // (`prepareWorkflowSource`); otherwise it is generated here, since no admission accepts a run
  // with the table's legacy hex default.
  const result = await query<WorkflowRunRow & { refused_item_id: string | null }>(
    `INSERT INTO remote_agent_workflow_runs
       (workflow_name, conversation_id, codebase_id, user_message, metadata, working_path, parent_conversation_id, user_id, parent_run_id, adopted_from_run_id, origin, item_id, id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *, CAST(origin AS TEXT) AS origin, ${refusedItemOf('remote_agent_workflow_runs')} AS refused_item_id`,
    [
      data.workflow_name,
      physicalConversationId,
      data.codebase_id ?? null,
      data.user_message,
      metadataJson,
      data.working_path ?? null,
      origin.parentConversationId ?? null,
      origin.userId ?? null,
      data.parent_run_id ?? null,
      data.adopted_from_run_id ?? null,
      JSON.stringify(origin),
      itemId,
      data.id ?? getDialect().generateUuid(),
    ]
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(
      `Failed to create workflow run: INSERT returned no rows (workflow: ${data.workflow_name})`
    );
  }
  return row;
}

/**
 * Creating a sub-run admits it under the run limit: its tree's place covers it while the tree
 * counts, and one created after its whole tree ended (a cancellation race with the parent's
 * node) needs room like a new start, so it never revives an ended tree past the limit.
 */
export async function createWorkflowRun(data: WorkflowRunInsert): Promise<WorkflowRun> {
  try {
    return await getDatabase().withTransaction(async query => {
      nameTransaction(query, 'admission.sub_run');
      const held = data.parent_run_id
        ? decideStart({
            runLimit: await runLimitFact(query, await loadAdmissionConfig(), data.parent_run_id),
          })
        : null;
      if (held?.holds === 'run-limit') throw new RunLimitError(held.runLimit);
      return insertWorkflowRun(query, data);
    });
  } catch (error) {
    if (error instanceof RunLimitError) throw error;
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_run_create_failed');
    throw err;
  }
}

/**
 * True when run `$1` has no start request (a hand start), or its request is admitted and
 * still holds its resource slot. The claim and its refusal read the same fragment.
 */
function claimAdmissionHeld(): string {
  return `(
            NOT EXISTS (SELECT 1 FROM remote_agent_resource_start_requests q WHERE q.id = $1)
            OR EXISTS (
              SELECT 1
                FROM remote_agent_resource_start_requests q
                JOIN remote_agent_resource_slot_holders h
                  ON h.resource_key = q.resource_key AND h.holder_kind = 'run' AND h.holder_id = CAST(q.id AS TEXT)
               WHERE q.id = $1 AND q.status = 'admitted'
            )
          )`;
}

/**
 * A run whose checkout belongs only to destroyed worktree records, or to any record
 * being removed, cannot start. Cleanup's removal claim commits before its final
 * claimant check, so a run that reused the checkout too late to be seen, even through
 * another registration of the same path, fails here instead of starting in a checkout
 * that is being removed.
 *
 * `workingPath` is stamped by the claim itself on a row created without one
 * (an admitted start, whose executor resolves the checkout), so the check and the claimant lookup see the checkout the
 * run is about to use. An existing path is never replaced. The same update records
 * this process as the run's execution owner (`currentExecutionOwner`).
 */
export async function claimPendingWorkflowRun(
  id: string,
  workingPath?: string,
  use?: CheckoutUse
): Promise<CheckoutClaimedRun | null> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'admission.claim');
    // Run row and checkout records first, as every start orders them (lockRunCheckout).
    const locked = await lockRunCheckout(query, id, workingPath ?? null);
    // Decided before the write; a held checkout is thrown after it, by `placeClaimedRun`.
    const checkout = await decideClaim(query, id, { ...use, workingPath });
    const checkoutReleased = claimCheckoutReleased();
    const admissionHeld = claimAdmissionHeld();
    const claimed = await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id },
      `UPDATE remote_agent_workflow_runs
          SET status = 'running', last_activity_at = ${getDialect().now()},
              metadata = ${getDialect().jsonMerge('metadata', 3)}
        WHERE id = $1 AND status = 'pending'
          AND NOT ${checkoutReleased}
          AND ${admissionHeld}`,
      [
        id,
        workingPath ?? null,
        JSON.stringify({
          [START_WAIT_METADATA_KEY]: null,
          [EXECUTION_OWNER_METADATA_KEY]: currentExecutionOwner(),
        }),
      ],
      { query, prior: locked ? [{ id, metadata: locked.metadata }] : undefined }
    );
    if (claimed.rowCount !== 1) {
      // Read with the same predicates why a still-pending run was refused. A run that left
      // pending belongs to whoever moved it (null); so does one whose refusal cleared since.
      type Refusal = { released: boolean | number; held: boolean | number };
      const row = (
        await query<Refusal>(
          `SELECT ${checkoutReleased} AS released, ${admissionHeld} AS held
             FROM remote_agent_workflow_runs WHERE id = $1 AND status = 'pending'`,
          [id, workingPath ?? null]
        )
      ).rows[0];
      if (row === undefined) return null;
      if (row.released) throw new PendingClaimRefusedError(id, 'checkout_released');
      if (!row.held) throw new PendingClaimRefusedError(id, 'admission_revoked');
      return null;
    }
    const selected = await query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
      [id]
    );
    return selected.rows[0]
      ? placeClaimedRun(query, normalizeWorkflowRun(selected.rows[0]), workingPath, use, checkout)
      : null;
  });
}

/**
 * Atomically cancel every RESUMABLE run belonging to a conversation.
 *
 * Used by `/reset` to give the user a real escape hatch: after these are
 * abandoned, the resume lookups find nothing, so the next dispatch starts fresh
 * instead of continuing a stale run. `/reset` probes each run's executor outside
 * this transaction and passes `assertMayCancel` a check that the locked snapshot
 * is still the set it probed.
 *
 * The status set is exactly what the two resume lookups can return —
 * listResumableRunsByParentConversation ('failed'/'paused') and getPausedWorkflowRun ('paused').
 * `pending` and `running` are deliberately NOT matched: leaving them cannot cause the stale
 * continuation this prevents, and cancelling them would stop work another process may own.
 *
 * The transaction takes the turns of the items its runs are on, then locks every run in the
 * conversation, running ones included. That makes the paused/failed snapshot and the bulk UPDATE
 * one ownership decision: a concurrent resume wins before the lock or waits until reset has
 * cancelled the run, and no running run pauses in between and is cancelled unreported.
 *
 * SQLite deliberately cannot use UPDATE RETURNING. Returning the locked snapshot and verifying
 * UPDATE rowCount preserves the same contract in both dialects; any phantom or stale-snapshot
 * mismatch throws and rolls back rather than reporting a false all-clear.
 */
export async function cancelResumableRunsForConversation(
  conversationId: string,
  assertMayCancel?: (runs: WorkflowRun[]) => void,
  usage?: ReadonlyMap<string, RunEndUsage>
): Promise<WorkflowRun[]> {
  const dialect = getDialect();
  const inConversation = '(conversation_id = $1 OR parent_conversation_id = $1)';
  let cancelledRuns: WorkflowRun[];
  let refusedByCaller = false;
  try {
    const candidates = await listResumableRunsForConversation(conversationId);
    const artifacts = await observeTerminalArtifacts(candidates);
    cancelledRuns = await getDatabase().withTransaction(async query => {
      await takeItemTurnsOf(query, inConversation, [conversationId]);
      const refusedRestarts = await takeRefusedRestarts(
        query,
        candidates.map(run => run.id)
      );
      const snapshot = await query<WorkflowRunRow>(
        `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
         WHERE ${inConversation}
         ORDER BY started_at DESC, ${dialect.rowOrderTieBreaker} DESC${dialect.rowLock()}`,
        [conversationId]
      );
      const resumable = snapshot.rows.filter(run => isResumableRunStatus(run.status));
      // The caller's refusal (authorization, or a snapshot that is not the one it judged)
      // rolls back and reaches it as is.
      try {
        assertMayCancel?.(resumable.map(run => normalizeWorkflowRun(run)));
      } catch (error) {
        refusedByCaller = true;
        throw error;
      }
      if (resumable.length === 0) return [];
      await closeAbandonedFailures(query, resumable, refusedRestarts);

      const cancelParams: unknown[] = [conversationId];
      const result = await query(
        `UPDATE remote_agent_workflow_runs
         SET status = $${String(cancelParams.push(workflowRunStatusSchema.enum.cancelled))}, completed_at = ${dialect.now()}
         WHERE ${inConversation}
           AND status IN (${sqlInList(cancelParams, RESUMABLE_WORKFLOW_STATUSES)})`,
        cancelParams
      );
      if (result.rowCount !== resumable.length) {
        throw new Error(
          `Resumable run snapshot changed during reset (expected ${String(resumable.length)}, cancelled ${String(result.rowCount)})`
        );
      }
      // Oldest first, so of several live runs on one item the last started is the one recorded.
      for (const run of [...resumable].reverse())
        if (run.status !== 'failed') await recordOutlasted(query, run.id);
      for (const run of resumable) {
        await writeEndUsage(query, normalizeWorkflowRun(run), usage?.get(run.id));
        await insertTerminalWorkflowEvent(
          query,
          {
            workflow_run_id: run.id,
            event_type: 'workflow_cancelled',
            data: { cancel_reason: 'conversation_reset' },
          },
          artifacts
        );
      }
      return resumable.map(run => normalizeWorkflowRun(run));
    });
  } catch (error) {
    const err = error as Error;
    if (refusedByCaller) throw error;
    getLog().error({ err, conversationId }, 'db.workflow_run_cancel_resumable_for_conv_failed');
    throw new Error(`Failed to cancel resumable runs for conversation: ${err.message}`);
  }
  for (const run of cancelledRuns) await reportRunTerminal(run.id);
  return cancelledRuns;
}

export async function completeWorkflowRun(
  id: string,
  completion: { duration_ms: number },
  metadata?: Record<string, unknown>,
  result?: Parameters<IWorkflowStore['completeWorkflowRun']>[3]
): ReturnType<IWorkflowStore['completeWorkflowRun']> {
  validateWorkflowWaitMetadata(metadata);
  const dialect = getDialect();
  const outcome = result?.outcome;
  // The only write of either outcome column (#5660), in the UPDATE that completes the run.
  const outcomeValues = [
    outcome?.kind === 'boolean' ? outcome.value : null,
    outcome?.value ?? null,
  ];
  let written: {
    update: Awaited<ReturnType<IDatabase['query']>>;
    started: SourceReceiptAcceptance[];
  };
  try {
    const artifacts = await observeRunTerminalArtifacts(id);
    written = await getDatabase().withTransaction(async query => {
      await takeItemTurnsOf(query, 'id = $1', [id]);
      const started: SourceReceiptAcceptance[] = [];
      const update = metadata
        ? await mergeMetadata(
            { table: 'remote_agent_workflow_runs', id },
            `UPDATE remote_agent_workflow_runs
             SET status = 'completed', completed_at = ${dialect.now()}, outcome = $2, completed_outcome = $3, metadata = ${dialect.jsonMerge('metadata', 4)}
             WHERE id = $1 AND status = 'running'`,
            [id, ...outcomeValues, JSON.stringify(mutableRunMetadata(metadata))],
            { query }
          )
        : await query(
            `UPDATE remote_agent_workflow_runs
             SET status = 'completed', completed_at = ${dialect.now()}, outcome = $2, completed_outcome = $3
             WHERE id = $1 AND status = 'running'`,
            [id, ...outcomeValues]
          );
      if ((update.rowCount ?? 0) > 0) {
        await insertTerminalWorkflowEvent(
          query,
          {
            workflow_run_id: id,
            event_type: 'workflow_completed',
            data: completion,
          },
          artifacts
        );
        // A limit that resets on this workflow starts its count again from this end.
        await recordStartLimitReset(query, id);
        // The starts this end causes commit with it, and only when this write won.
        started.push(...(await insertCausedStarts(query, result?.startReceipts ?? [])));
        started.push(...(await insertLinkedStarts(query, result?.linkedStarts ?? [])));
        // The asks, waits and end it leaves on its item, with it too.
        await recordCompletedItemFacts(query, id, result);
        // A start refused at the hand-off is recorded on this run, as the stop it causes.
        await recordRefusedHandoffStops(query, started);
        await endFailuresAfter(query, id, 'completed');
        await recordOutlasted(query, id);
      }
      return { update, started };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_run_complete_failed');
    throw new Error(`Failed to complete workflow run: ${err.message}`);
  }
  if (written.update.rowCount === 0) {
    getLog().warn({ workflowRunId: id }, 'db.workflow_run_complete_no_match');
    throw new Error(`Workflow run not found or not in running state (id: ${id})`);
  }
  await reportRunTerminal(id);
  return { startReceipts: written.started };
}

/**
 * Mark a run failed.
 *
 * Matches `pending` as well as `running`. A run can fail BEFORE it ever transitions to
 * running — source capture, artifact setup, and credential resolution all happen against
 * a freshly inserted `pending` row — and a `running`-only guard left those rows pending
 * forever: no terminal state, no error recorded, and nothing to tell the operator the run
 * is dead. Both are non-terminal states owned by this process, so failing either is the
 * same decision. Terminal rows still never transition.
 *
 * `exitReason` is the run's categorical cause, recorded on the terminal event and, with the
 * `signal` that stopped the run at its owning process, on the run row as `metadata.stop_reason`
 * (#3479). `preflightRefusal` is recorded beside it on both, `baseChanged` on the run row only.
 */
export async function failWorkflowRun(
  id: string,
  error: string,
  options: NonNullable<Parameters<IWorkflowStore['failWorkflowRun']>[2]> = {}
): ReturnType<IWorkflowStore['failWorkflowRun']> {
  const {
    pendingLaunchToken,
    expectedExecutionClaim,
    pendingOnly,
    changeSize,
    startReceipts = [],
  } = options;
  const claimed = claimedFailureStatuses(options).map(status => `'${status}'`);
  const dialect = getDialect();
  // Clear the previous failure and pause fields with top-level nulls in the patch.
  // Removing them before the merge can throw on scalar JSONB or malformed SQLite text.
  // recordedText treats unreadable claims and launch tokens as absent.
  const claimPredicate =
    expectedExecutionClaim === undefined
      ? ''
      : ` AND status IN (${claimed.join(', ')}) AND ${recordedText('metadata', EXECUTION_CLAIM_METADATA_KEY)} ${
          expectedExecutionClaim === null
            ? 'IS NULL'
            : `= $${pendingLaunchToken !== undefined ? 4 : 3}`
        }`;
  let result: Awaited<ReturnType<IDatabase['query']>>;
  let failureKind: NodeFailureKind | undefined;
  let started: SourceReceiptAcceptance[] = [];
  try {
    const artifacts = await observeRunTerminalArtifacts(id);
    result = await getDatabase().withTransaction(async query => {
      await takeItemTurnsOf(query, 'id = $1', [id]);
      const locked = await lockedRunRow(query, id);
      const update = await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
         SET status = 'failed', completed_at = ${dialect.now()}, metadata = ${dialect.jsonMerge('metadata', 2)}
         WHERE id = $1 AND ${
           pendingLaunchToken !== undefined
             ? `status = 'pending' AND ${recordedText('metadata', DETACHED_LAUNCH_METADATA_KEY)} = $3`
             : `status IN (${[...claimed, "'pending'"].join(', ')})`
         }${pendingOnly ? " AND status = 'pending'" : ''}${claimPredicate}`,
        [
          id,
          JSON.stringify({
            scheduled_resume: null,
            [RUN_STOP_REASON_METADATA_KEY]: null,
            [PAUSE_CAUSE_METADATA_KEY]: null,
            [CHANGE_SIZE_METADATA_KEY]: null,
            error,
            ...(locked && runFailedMetadata(locked)),
            ...(changeSize !== undefined ? { [CHANGE_SIZE_METADATA_KEY]: changeSize } : {}),
            ...failureReasonMetadata(options),
          }),
          ...(pendingLaunchToken !== undefined ? [pendingLaunchToken] : []),
          ...(typeof expectedExecutionClaim === 'string' ? [expectedExecutionClaim] : []),
        ],
        { query }
      );
      if ((update.rowCount ?? 0) > 0) {
        await writeEndUsage(query, locked && { id, ...locked }, options.usage, 'failed');
        const record = await insertTerminalWorkflowEvent(
          query,
          {
            workflow_run_id: id,
            event_type: 'workflow_failed',
            data: failureEventData(error, options),
          },
          artifacts
        );
        failureKind = firstFailedNodeState(record)?.failure_kind;
        // The starts this failure causes commit with it, and only when this write won.
        started = await insertCausedStarts(query, startReceipts);
        await endFailuresAfter(query, id, 'failed');
      }
      return update;
    });
  } catch (dbError) {
    const err = dbError as Error;
    getLog().error({ err }, 'db.workflow_run_mark_failed_error');
    throw new Error(`Failed to fail workflow run: ${err.message}`);
  }
  if (result.rowCount === 0) {
    if (pendingOnly || pendingLaunchToken !== undefined || expectedExecutionClaim !== undefined)
      return { failed: false };
    const status = await getWorkflowRunStatus(id);
    if (TERMINAL_WORKFLOW_STATUSES.some(terminal => terminal === status)) return { failed: false };
    getLog().warn({ workflowRunId: id }, 'db.workflow_run_fail_no_match');
    throw new Error(`Workflow run not found or not in pending/running state (id: ${id})`);
  }
  await reportRunTerminal(id);
  return {
    failed: true,
    ...(started.length > 0 ? { startReceipts: started } : {}),
    ...(failureKind !== undefined ? { failureKind } : {}),
  };
}

export async function cancelWorkflowRun(
  id: string,
  event?: WorkflowCancellationEventDetails,
  options?: Parameters<IWorkflowStore['cancelWorkflowRun']>[2]
): ReturnType<IWorkflowStore['cancelWorkflowRun']> {
  const recorded = cancellationMetadata(event);
  let result: Awaited<ReturnType<IWorkflowStore['cancelWorkflowRun']>>;
  try {
    const artifacts = await observeRunTerminalArtifacts(id);
    result = await getDatabase().withTransaction(async query => {
      await takeItemTurnsOf(query, 'id = $1', [id]);
      const refusedRestarts = await takeRefusedRestarts(query, [id]);
      // The locked row decides whether this cancel records its metadata (and a `cancel:` node's
      // completion): as in the other stores, a run another writer failed first gets neither.
      const locked = await lockedRunRow(query, id);
      const merged = locked && locked.status !== 'failed' ? recorded : undefined;
      // `pendingOnly` never cancels a failed run.
      if (locked && !options?.pendingOnly)
        await closeAbandonedFailures(query, [{ id, ...locked }], refusedRestarts);
      const params: unknown[] = [id];
      const noop = sqlInList(params, CANCELLATION_NOOP_WORKFLOW_STATUSES);
      const merge = merged
        ? `, metadata = ${getDialect().jsonMerge('metadata', params.push(JSON.stringify(merged)))}`
        : '';
      const cancelSql = `UPDATE remote_agent_workflow_runs
         SET status = 'cancelled', completed_at = ${getDialect().now()}${merge}
         WHERE id = $1 AND status NOT IN (${noop})${options?.pendingOnly ? " AND status = 'pending'" : ''}`;
      const update = merged
        ? await mergeMetadata({ table: 'remote_agent_workflow_runs', id }, cancelSql, params, {
            query,
          })
        : await query(cancelSql, params);
      if ((update.rowCount ?? 0) === 0) return { cancelled: false };
      if (locked?.status !== 'failed') await recordOutlasted(query, id);
      await writeEndUsage(query, locked && { id, ...locked }, options?.usage);
      const nodeEvent = merged && options?.nodeEvent;
      if (nodeEvent) await insertWorkflowEvent(query, nodeEvent);
      const { step_name, ...data } = event ?? {};
      await insertTerminalWorkflowEvent(
        query,
        { workflow_run_id: id, event_type: 'workflow_cancelled', step_name, data },
        artifacts
      );
      return { cancelled: true, ...(nodeEvent ? { nodeEvent } : {}) };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_run_cancel_failed');
    throw new Error(`Failed to cancel workflow run: ${err.message}`);
  }
  if (!result.cancelled) {
    // Idempotent no-op: the run was already terminal. Returned so callers can
    // report "nothing to cancel" instead of a false "Cancelled" (see #1830 I1).
    // Same info level as the resume CAS-miss signal for consistency (S2).
    getLog().info({ workflowRunId: id }, 'db.workflow_run_cancel_noop');
  } else {
    await reportRunTerminal(id);
  }
  return result;
}

export async function cancelFanOutRun(
  id: string,
  reason: FanOutCancelReason,
  options?: Parameters<IWorkflowStore['cancelFanOutRun']>[2]
): Promise<{ cancelled: boolean }> {
  const dialect = getDialect();
  let cancelled: boolean;
  try {
    const artifacts = await observeRunTerminalArtifacts(id);
    cancelled = await getDatabase().withTransaction(async query => {
      const locked = await lockedRunRow(query, id);
      const params: unknown[] = [id, JSON.stringify({ [CANCELLED_REASON_METADATA_KEY]: reason })];
      const update = await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
         SET status = 'cancelled',
             completed_at = ${dialect.now()},
             metadata = ${dialect.jsonMerge('metadata', 2)}
         WHERE id = $1 AND status NOT IN (${sqlInList(params, CANCELLATION_NOOP_WORKFLOW_STATUSES)})`,
        params,
        { query }
      );
      if ((update.rowCount ?? 0) === 0) return false;
      await writeEndUsage(query, locked && { id, ...locked }, options?.usage);
      const data = { reason, cancel_reason: 'fan_out' };
      await insertTerminalWorkflowEvent(
        query,
        { workflow_run_id: id, event_type: 'workflow_cancelled', data },
        artifacts
      );
      return true;
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id, reason }, 'db.workflow_run_fan_out_cancel_failed');
    throw new Error(`Failed to cancel fan-out run: ${err.message}`);
  }
  if (cancelled) await reportRunTerminal(id);
  else getLog().info({ workflowRunId: id, reason }, 'db.workflow_run_fan_out_cancel_noop');
  return { cancelled };
}

/** Release a running run whose source this host could not read (see `IWorkflowStore`). */
export async function releaseRunForUnreadableSource(
  id: string,
  release: SourceReleaseWrite,
  beforePublish?: () => Promise<void>
): Promise<{ released: boolean }> {
  const dialect = getDialect();
  try {
    return await getDatabase().withTransaction(async query => {
      const result = await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
         SET status = 'paused', last_activity_at = ${dialect.now()},
             metadata = ${dialect.jsonMerge('metadata', 2)}
         WHERE id = $1 AND status = 'running'
           AND ${recordedText('metadata', EXECUTION_CLAIM_METADATA_KEY)} ${release.claimId === null ? 'IS NULL' : '= $3'}`,
        [
          id,
          JSON.stringify(sourceReleaseMetadata(release, new Date().toISOString())),
          ...(release.claimId === null ? [] : [release.claimId]),
        ],
        { query }
      );
      if ((result.rowCount ?? 0) === 0) return { released: false };
      await beforePublish?.();
      await insertWorkflowEvent(query, sourceReleasedEvent(id, release));
      return { released: true };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_source_release_failed');
    throw new Error(`Failed to release workflow run for unreadable source: ${err.message}`);
  }
}

/** Record an operator's pause request on a running run (see `IWorkflowStore`). */
export async function requestOperatorPause(
  id: string,
  requested: OperatorPauseRequest['requested']
): Promise<OperatorPauseRequest | undefined> {
  const dialect = getDialect();
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const write =
        row && operatorPauseRequestWrite({ status: row.status, metadata: row.metadata }, requested);
      if (write?.metadata) {
        await mergeMetadata(
          { table: 'remote_agent_workflow_runs', id },
          `UPDATE remote_agent_workflow_runs
           SET metadata = ${dialect.jsonMerge('metadata', 2)}
           WHERE id = $1 AND status = 'running'`,
          [id, JSON.stringify(write.metadata)],
          { query }
        );
      }
      return write?.request;
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_operator_pause_request_failed');
    throw new Error(`Failed to record an operator's pause request: ${err.message}`);
  }
}

/** Record an operator's stop request, decided on the locked row (see `IWorkflowStore`). */
export async function requestRunStop(
  id: string,
  requested: RunStopRequest
): Promise<RunStopRequest | undefined> {
  const dialect = getDialect();
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const write =
        row && runStopRequestWrite({ status: row.status, metadata: row.metadata }, requested);
      if (write?.metadata) {
        await mergeMetadata(
          { table: 'remote_agent_workflow_runs', id },
          `UPDATE remote_agent_workflow_runs
           SET metadata = ${dialect.jsonMerge('metadata', 2)}
           WHERE id = $1`,
          [id, JSON.stringify(write.metadata)],
          { query }
        );
      }
      return write?.request;
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_stop_request_failed');
    throw new Error(`Failed to record an operator's stop request: ${err.message}`);
  }
}

/** Pause a running run for its operator's pending request (see `IWorkflowStore`). */
export async function pauseWorkflowRunForOperator(
  id: string,
  claimId: string | null
): Promise<{ paused: boolean }> {
  const dialect = getDialect();
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const write =
        row &&
        operatorPauseWrite(
          {
            id,
            status: row.status,
            metadata: row.metadata,
          },
          claimId,
          new Date().toISOString()
        );
      if (!write) return { paused: false };
      await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
         SET status = 'paused', last_activity_at = ${dialect.now()},
             metadata = ${dialect.jsonMerge('metadata', 2)}
         WHERE id = $1 AND status = 'running'`,
        [id, JSON.stringify(write.metadata)],
        { query }
      );
      await insertWorkflowEvent(query, write.event);
      return { paused: true };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_operator_pause_failed');
    throw new Error(`Failed to pause workflow run for an operator: ${err.message}`);
  }
}
