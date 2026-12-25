/**
 * Resume of workflow runs: finding a chat conversation's resumable run, the resume compare-and-swap,
 * fan-out child recovery and paused-run slot release. Re-exported from the
 * `./workflows` entry.
 */
import { STOP_REQUEST_METADATA_KEY } from '@archon/workflows/schemas/run-stop-request';
import { CANCELLED_REASON_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { resumeTransition } from '@archon/workflows/resume-transition';
import { toHydratedTimestamp } from './timestamps';
import {
  RunFilesRetiredError,
  assertRunFilesNotRetired,
  RESUMABLE_WORKFLOW_STATUSES,
  isResumableRunStatus,
  isTerminalRunStatus,
  runFilesRetiredMessage,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  CAPACITY_WAIT_METADATA_KEY,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  readCapacityWait,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/workflow-run';
import { resumeRefusal, type ResourceBlocker } from '@archon/workflows/resource-start-store';
import { decideStart, type ResumeFacts } from '@archon/workflows/start-admission';
import type { Hold } from '@archon/workflows/schemas/hold';
import {
  EXECUTION_CLAIM_METADATA_KEY,
  currentExecutionOwner,
  FAN_OUT_CANCEL_REASONS,
  StartHeldError,
  WorkflowNotResumableError,
  WorkflowItemHeldError,
  WorkflowResourceBusyError,
  RunLimitError,
  ResumeCheckoutHeldError,
  ResumeCheckoutReleasedError,
  ResumeOutcomeUnknownError,
  movedCheckoutRefusal,
  type LiveUnknownOutcome,
  pauseCursorMatches,
  requireOwnerlessLease,
  resumeCursorMatches,
  type PauseCursor,
  type CheckoutClaimedRun,
  type CheckoutUse,
  type ResumeClaimCursor,
} from '@archon/workflows/store';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { claimCheckout } from './checkout-claim';
import { readHoldCover } from './holds';
import { recordedText } from './item-step';
import { mergeMetadata } from './metadata-merge';
import { getDatabase, getDialect, pool } from './connection';
import { nameTransaction } from './adapters/transaction-notes';
import {
  addResourceSlotHolder,
  lockAdmission,
  lockResourceSlot,
  lockResourceSlotForAdmission,
  readAdmissionFacts,
  removeResourceSlotHolder,
  resourceStartOccupancy,
  type TransactionQuery,
} from './resource-slots';
import { loadAdmissionConfig, type AdmissionConfig } from '../config/concurrency-config';
import { readItemHold, runLimitFact } from './start-facts';
import { insertWorkflowEvent } from './workflow-events';
import { EVENT_DATA_AS_TEXT, runEventsSql } from './run-events-sql';
import { sqlInList } from './sql-in-list';
import {
  isAutomaticClaim,
  liveUnknownOutcomes,
  UNKNOWN_OUTCOME_EVENT_TYPES,
} from '@archon/workflows/unknown-outcome';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import {
  checkoutRefusal,
  getLog,
  normalizeMetadata,
  runCheckoutReleased,
} from './workflow-run-shared';

/**
 * The runs `cancelResumableRunsForConversation` (`/reset`) would cancel now, newest first,
 * unlocked. The cancel reads its pre-lock candidates through this, so the reset-target
 * predicate has one SQL owner; the locked snapshot re-applies `isResumableRunStatus`.
 */
export async function listResumableRunsForConversation(
  conversationId: string
): Promise<WorkflowRun[]> {
  const params: unknown[] = [conversationId, conversationId];
  const result = await getDatabase().query<WorkflowRunRow>(
    `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
     WHERE (conversation_id = $1 OR parent_conversation_id = $2)
       AND status IN (${sqlInList(params, RESUMABLE_WORKFLOW_STATUSES)})
     ORDER BY started_at DESC`,
    params
  );
  return result.rows.map(run => normalizeWorkflowRun(run));
}

/**
 * List every resumable (failed/paused) run of a workflow scoped to (parent conversation,
 * codebase). The orchestrator (all platforms) continues one only when it is the single run a
 * chat message could continue; with more than one it continues none and lists them. Codebase
 * scope prevents cross-project resume on persistent chat conversation IDs (chat_id,
 * Slack thread, etc.).
 *
 * The order (paused first, then newest within a status) only orders that listing.
 */
export async function listResumableRunsByParentConversation(
  workflowName: string,
  parentConversationId: string,
  codebaseId: string
): Promise<WorkflowRun[]> {
  try {
    const params: unknown[] = [workflowName, parentConversationId, codebaseId];
    const result = await pool.query<WorkflowRunRow>(
      `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs
       WHERE workflow_name = $1
         AND parent_conversation_id = $2
         AND codebase_id = $3
         AND status IN (${sqlInList(params, RESUMABLE_WORKFLOW_STATUSES)})
       ORDER BY CASE WHEN status = $${String(params.push(workflowRunStatusSchema.enum.paused))} THEN 0 ELSE 1 END, started_at DESC`,
      params
    );
    return result.rows.map(normalizeWorkflowRun);
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, workflowName, parentConversationId, codebaseId },
      'db.workflow_run_list_resumable_by_parent_failed'
    );
    throw new Error(`Failed to list resumable runs by parent conversation: ${err.message}`);
  }
}

type PriorRunRow = Pick<
  WorkflowRunRow,
  'status' | 'metadata' | 'files_retired_at' | 'working_path'
> & {
  resource_key?: string | null;
  item_id?: string | null;
  parent_run_id?: string | null;
  codebase_id?: string | null;
};

/** Pin the run row (and its admitted resource request, if any) for the resume transaction. */
async function lockPriorRun(query: TransactionQuery, id: string): Promise<PriorRunRow | undefined> {
  const priorRows = await query<PriorRunRow>(
    `SELECT w.status, w.metadata, q.resource_key, w.item_id, w.files_retired_at, w.working_path,
            w.parent_run_id, w.codebase_id
       FROM remote_agent_workflow_runs w
       LEFT JOIN remote_agent_resource_start_requests q
         ON q.id = w.id AND q.status = 'admitted'
      WHERE w.id = $1${getDialect().rowLock('w')}`,
    [id]
  );
  return priorRows.rows[0];
}

function priorMatchesCursor(
  id: string,
  prior: PriorRunRow,
  cursor: ResumeClaimCursor | undefined
): boolean {
  return (
    cursor === undefined ||
    resumeCursorMatches(
      {
        status: workflowRunStatusSchema.parse(prior.status),
        metadata: normalizeMetadata(prior.metadata, { workflowRunId: id }),
      },
      cursor
    )
  );
}

/** The live unknown outcomes the run's stored records hold, read in the claim's transaction. */
async function liveUnknownOutcomesOf(
  query: TransactionQuery,
  id: string,
  prior: PriorRunRow
): Promise<LiveUnknownOutcome[]> {
  // The rule reads each row once (`readNodeRow`): a node whose latest row is unreadable is live.
  const params: unknown[] = [];
  const { rows } = await query<{ event_type: string; step_name: string | null; data: string }>(
    runEventsSql(
      `event_type, step_name, ${EVENT_DATA_AS_TEXT}`,
      params,
      [id],
      UNKNOWN_OUTCOME_EVENT_TYPES
    ),
    params
  );
  return liveUnknownOutcomes(
    { id, metadata: normalizeMetadata(prior.metadata, { workflowRunId: id }) },
    rows
  );
}

/**
 * The resource a resume takes a slot on: the run's admitted resource. A run with no admitted
 * resource takes no slot. A `running` run resumed with an `ownerless` cursor keeps the slot it
 * already holds (`casResumeRun` refuses it when it holds none).
 */
function resumeSlot(
  prior: PriorRunRow
): { resource: string; status: ResumeFacts['run']['status'] } | undefined {
  const { resource_key: resource, status } = prior;
  return resource != null && isResumableRunStatus(status) ? { resource, status } : undefined;
}

/** The resource fact of a resume: its slot (`resumeSlot`), locked and read. */
async function resumeSlotFacts(
  query: TransactionQuery,
  config: AdmissionConfig,
  { resource, status }: NonNullable<ReturnType<typeof resumeSlot>>,
  id: string,
  prior: PriorRunRow
): Promise<ResumeFacts & { resource: string }> {
  await lockAdmission(query);
  const facts = await readAdmissionFacts(query, config);
  const { capacity } = await lockResourceSlotForAdmission(query, facts.config, resource);
  const metadata = normalizeMetadata(prior.metadata, { workflowRunId: id });
  const slot = await resourceStartOccupancy(query, facts, resource, capacity);
  return { resource, slot, run: { id, status, metadata } };
}

/**
 * The refusal of a resume its resource holds. Committed with the refusal, so a paused run that
 * is ready to continue keeps its place as a waiter.
 */
async function resourceBusy(
  query: TransactionQuery,
  { run }: ResumeFacts,
  blocker: ResourceBlocker,
  cursor: ResumeClaimCursor | undefined
): Promise<WorkflowResourceBusyError> {
  const busy = new WorkflowResourceBusyError(run.id, blocker, resumeRefusal(run, cursor));
  if (busy.refusal === 'waiting' && readCapacityWait(run.metadata) === undefined)
    await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id: run.id },
      `UPDATE remote_agent_workflow_runs SET metadata = ${getDialect().jsonMerge('metadata', 2)}
        WHERE id = $1`,
      [
        run.id,
        JSON.stringify({ [CAPACITY_WAIT_METADATA_KEY]: { since: new Date().toISOString() } }),
      ],
      { query }
    );
  return busy;
}

/**
 * Decide the resume (`decideStart`): the holds for a failed top-level run, its item for
 * a failed run (a paused or running one still holds it), its checkout, its resource and the run
 * limit, which a resume needs room under unless its tree still counts. Facts are read in lock
 * order (admission before the slot); a refusal leaves nothing behind but a waiter's stamp.
 */
async function admitResume(
  query: TransactionQuery,
  id: string,
  prior: PriorRunRow,
  cursor: ResumeClaimCursor | undefined,
  use: CheckoutUse
): Promise<
  | { refused: Error }
  | { busy: WorkflowResourceBusyError | WorkflowItemHeldError | RunLimitError }
  | { checkout: Pick<CheckoutClaimedRun, 'checkoutShared'> }
> {
  const status = workflowRunStatusSchema.parse(prior.status);
  const failed = status === 'failed';
  // Read before this resume takes the admission lock (`lockAdmission`).
  const config = await loadAdmissionConfig();
  const holds = failed && prior.parent_run_id == null ? await resumeHolds(query, prior) : undefined;
  const item =
    failed && prior.item_id != null ? await readItemHold(query, id, ['failed']) : undefined;
  const { heldBy, ...checkout } = await claimCheckout(query, id, status, use);
  const runLimit = await runLimitFact(query, config, id);
  const slot = resumeSlot(prior);
  const resume = slot && (await resumeSlotFacts(query, config, slot, id, prior));
  const held = decideStart({
    holds,
    itemHolder: item?.holderRunId,
    // A run that ended another way is not refused for its checkout: its write misses.
    checkoutHolder: canResume(status) ? heldBy?.runId : undefined,
    resume,
    runLimit,
  });
  if (held?.holds === 'hold') return { refused: new StartHeldError(held.by) };
  if (held?.holds === 'item' && item) return { busy: item };
  if (held?.holds === 'checkout')
    return { refused: new ResumeCheckoutHeldError(id, status, held.id) };
  if (held?.holds === 'slot' && resume)
    return { busy: await resourceBusy(query, resume, held, cursor) };
  if (held?.holds === 'run-limit') return { busy: new RunLimitError(held.runLimit) };
  if (resume) await addResourceSlotHolder(query, resume.resource, { kind: 'run', id });
  return { checkout };
}

/**
 * Start a new active phase without changing the run's creation time: listings order by it.
 *
 * Compare-and-swap guard: flip to 'running' only if the row is STILL resumable. A
 * failed or paused run is. A 'running' run is only with an `ownerless` cursor, and only
 * while its execution claim is still the one the caller read. Every resume mints a new
 * claim (`resumeTransition`), so of two concurrent resumers the second misses and gets
 * rowCount 0. Without it two callers (web Resume + a chat re-dispatch, or two CLI
 * resumes of a killed run) could both start an executor for the same run and
 * double-claim the worktree. An admitted 'running' run must still hold its resource
 * slot; it keeps that slot and takes no other.
 *
 * The CAS also clears `metadata.error` and `metadata.stop_reason` so a run that
 * fails, is resumed, and then completes doesn't keep rendering its old failure
 * (#2329) or claiming an operator interrupted it (#3479). Because
 * legacy runs may carry their only failure record in metadata (#2348), the error being
 * cleared is first preserved as a `workflow_resumed` event, in the SAME
 * transaction as the clear, so the audit trail can never lose it. The stop reason
 * needs no such preservation: `failWorkflowRun` wrote the same category onto the
 * terminal `workflow_failed` event, which a resume never touches. The read,
 * the CAS and the event INSERT are one transaction (#2146): the row is pinned by dialect.rowLock() so the
 * value read is the value cleared, and the event is written ONLY by the
 * caller whose CAS matched — a losing concurrent resumer writes nothing.
 * Read-then-UPDATE rather than UPDATE…RETURNING because the SQLite adapter
 * rejects RETURNING on UPDATE and points at exactly this pattern.
 */
async function casResumeRun(
  query: TransactionQuery,
  id: string,
  prior: PriorRunRow,
  cursor: ResumeClaimCursor | undefined,
  workingPath: string | null = null
): Promise<WorkflowRun | undefined> {
  const dialect = getDialect();
  const { metadataPatch, events } = resumeTransition({
    id,
    status: workflowRunStatusSchema.parse(prior.status),
    metadata: normalizeMetadata(prior.metadata, { workflowRunId: id }),
  });

  const params: unknown[] = [id, JSON.stringify(metadataPatch), workingPath];
  // The status the resume sets, and the one an ownerless resume claims the run in.
  const running = `$${String(params.push(workflowRunStatusSchema.enum.running))}`;
  let resumable: string;
  if (cursor?.kind !== 'ownerless') {
    resumable = `status IN (${sqlInList(params, RESUMABLE_WORKFLOW_STATUSES)})`;
  } else {
    const claim = recordedText('metadata', EXECUTION_CLAIM_METADATA_KEY);
    resumable =
      cursor.executionClaim === null
        ? `status = ${running} AND ${claim} IS NULL`
        : `status = ${running} AND ${claim} = $${String(params.push(cursor.executionClaim))}`;
    resumable += ` AND (
         NOT EXISTS (
           SELECT 1 FROM remote_agent_resource_start_requests q
            WHERE q.id = $1 AND q.status = 'admitted'
         )
         OR EXISTS (
           SELECT 1 FROM remote_agent_resource_start_requests q
             JOIN remote_agent_resource_slot_holders h
               ON h.resource_key = q.resource_key
              AND h.holder_kind = 'run'
              AND h.holder_id = CAST(q.id AS TEXT)
            WHERE q.id = $1 AND q.status = 'admitted'
         )
       )`;
  }
  const result = await mergeMetadata(
    { table: 'remote_agent_workflow_runs', id },
    `UPDATE remote_agent_workflow_runs
     SET status = ${running},
         completed_at = NULL,
         active_phase_started_at = ${dialect.now()},
         last_activity_at = ${dialect.now()},
         working_path = COALESCE(working_path, CAST($3 AS TEXT)),
         metadata = ${dialect.jsonMerge('metadata', 2)}
     WHERE id = $1
       AND ${resumable}`,
    params,
    { query, prior: [{ id, metadata: prior.metadata }] }
  );

  if (result.rowCount === 0) return undefined;
  for (const event of events) await insertWorkflowEvent(query, event);
  const selected = await query<WorkflowRunRow>(
    'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  const row = selected.rows[0];
  if (!row) throw new Error(`Workflow run vanished after update (id: ${id})`);
  return normalizeWorkflowRun(row);
}

/**
 * Whether a run in `status` can be resumed. One that ended another way gets no refusal about its
 * checkout: the resume's write matches nothing, and it is reported as not resumable.
 */
const canResume = (status: WorkflowRun['status']): boolean =>
  status === 'failed' || !isTerminalRunStatus(status);

/** Why the run cannot continue at its checkout or, with none recorded, at `use.workingPath`. */
async function resumeRefusalBeforeAdmission(
  query: TransactionQuery,
  id: string,
  prior: PriorRunRow,
  use: CheckoutUse
): Promise<Error | undefined> {
  const { workingPath } = use;
  const moved = movedCheckoutRefusal({ id, working_path: prior.working_path }, workingPath, use);
  if (moved && canResume(workflowRunStatusSchema.parse(prior.status))) return moved;
  return runCheckoutReleased(query, id, workingPath);
}

/**
 * The holds as a failed top-level run's resume meets them: a hold means nothing new starts
 * under it, and a failed run starts its work again. A paused or running run never gave up its
 * place, and a child belongs to a parent that already runs, so neither is held. Read under
 * `lockAdmission`, which hold writes take, so no failed run resumes after a hold that keeps it.
 */
async function resumeHolds(query: TransactionQuery, prior: PriorRunRow): Promise<Hold[]> {
  await lockAdmission(query);
  return (await readHoldCover(query)).keeping({
    codebaseId: prior.codebase_id ?? null,
    itemId: prior.item_id ?? null,
  });
}

export async function resumeWorkflowRun(
  id: string,
  cursor?: ResumeClaimCursor,
  use: CheckoutUse = {}
): Promise<CheckoutClaimedRun> {
  requireOwnerlessLease(id, cursor);
  let updateResult:
    | { rowCount: 0 }
    | { busy: WorkflowResourceBusyError | WorkflowItemHeldError | RunLimitError }
    | { retired: string }
    | { refused: Error }
    | { admitted: CheckoutClaimedRun };
  try {
    updateResult = await getDatabase().withTransaction(async query => {
      nameTransaction(query, 'admission.resume');
      const prior = await lockPriorRun(query, id);
      if (!prior) return { rowCount: 0 };
      // Refused before any admission write: its frozen source is gone. The row lock holds
      // the marker still against a retention claim racing this resume.
      const retired = runFilesRetiredMessage({
        id,
        files_retired_at:
          prior.files_retired_at == null ? null : toHydratedTimestamp(prior.files_retired_at),
      });
      if (retired) return { retired };
      if (!priorMatchesCursor(id, prior, cursor)) return { rowCount: 0 };
      const status = workflowRunStatusSchema.parse(prior.status);
      // An automatic claim never continues a run holding a live unknown outcome.
      const unknown = isAutomaticClaim(cursor) ? await liveUnknownOutcomesOf(query, id, prior) : [];
      if (unknown.length > 0)
        return { refused: new ResumeOutcomeUnknownError(id, status, unknown) };
      // Refused before any write, so the run keeps its status.
      const refused = await resumeRefusalBeforeAdmission(query, id, prior, use);
      if (refused) return { refused };
      const decided = await admitResume(query, id, prior, cursor, use);
      if (!('checkout' in decided)) return decided;
      const admitted = await casResumeRun(query, id, prior, cursor, use.workingPath);
      return admitted ? { admitted: { ...admitted, ...decided.checkout } } : { rowCount: 0 };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_resume_failed');
    throw new Error(`Failed to resume workflow run: ${err.message}`);
  }
  if ('busy' in updateResult) throw updateResult.busy;
  if ('retired' in updateResult) throw new RunFilesRetiredError(updateResult.retired);
  if ('refused' in updateResult) throw updateResult.refused;

  if ('rowCount' in updateResult) {
    // CAS miss: the row is no longer resumable — deleted, terminal, or already
    // activated by another caller. Refuse rather than double-claim the worktree.
    // Probe the current status for an actionable error (informational only; the
    // probe rethrows on its own failure).
    let probeRows: readonly { status: string }[];
    try {
      const probe = await pool.query<{ status: string }>(
        'SELECT status FROM remote_agent_workflow_runs WHERE id = $1',
        [id]
      );
      probeRows = probe.rows;
    } catch (error) {
      const err = error as Error;
      getLog().error({ err, workflowRunId: id }, 'db.workflow_run_resume_probe_failed');
      throw new Error(`Failed to resume workflow run: ${err.message}`, { cause: err });
    }
    const currentStatus = probeRows[0]?.status;
    if (currentStatus === undefined) {
      getLog().warn({ workflowRunId: id }, 'db.workflow_run_resume_not_found');
      throw new Error(`Workflow run not found (id: ${id})`);
    }
    getLog().info({ workflowRunId: id, currentStatus }, 'db.workflow_run_resume_not_resumable');
    throw new WorkflowNotResumableError(id, currentStatus);
  }

  return updateResult.admitted;
}

/** See `IWorkflowStore.readCheckoutRefusal`. */
export async function readCheckoutRefusal(
  id: string
): Promise<ResumeCheckoutReleasedError | undefined> {
  return checkoutRefusal((sql, params) => pool.query(sql, params), id);
}

export async function recoverCancelledFanOutRun(
  id: string,
  use?: CheckoutUse
): Promise<CheckoutClaimedRun> {
  const dialect = getDialect();
  const cancelledReason = recordedText('metadata', CANCELLED_REASON_METADATA_KEY);
  const metadataWithoutCancelledReason = dialect.jsonRemove(
    'metadata',
    CANCELLED_REASON_METADATA_KEY
  );
  const eventReason = dialect.jsonText('data', 'reason');

  try {
    return await getDatabase().withTransaction(async query => {
      nameTransaction(query, 'admission.fan_out_recovery');
      const released = await runCheckoutReleased(query, id);
      if (released) throw released;
      // Decided before the write (`decideStart`): a child recovered after its whole tree ended
      // would revive the tree without room. A held checkout is thrown after the write, which
      // proves the run can be recovered at all.
      // Read before `claimCheckout` takes the admission lock.
      const config = await loadAdmissionConfig();
      const { heldBy, ...checkout } = await claimCheckout(query, id, 'cancelled', use);
      const held = decideStart({
        checkoutHolder: heldBy?.runId,
        runLimit: await runLimitFact(query, config, id),
      });
      if (held?.holds === 'run-limit') throw new RunLimitError(held.runLimit);
      // The reasons are bound from their list, so a new fan-out cancel reason needs no SQL edit.
      const recoverParams: unknown[] = [
        id,
        JSON.stringify({
          [TOOL_CALL_ATTENTION_METADATA_KEY]: null,
          [STOP_REQUEST_METADATA_KEY]: null,
          [EXECUTION_CLAIM_METADATA_KEY]: crypto.randomUUID(),
          [EXECUTION_OWNER_METADATA_KEY]: currentExecutionOwner(),
        }),
      ];
      const result = await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs
         SET status = 'running',
             completed_at = NULL,
             active_phase_started_at = ${dialect.now()},
             last_activity_at = ${dialect.now()},
             metadata = ${dialect.jsonMerge(metadataWithoutCancelledReason, 2)}
         WHERE id = $1
           AND status = 'cancelled'
           AND files_retired_at IS NULL
           AND ${cancelledReason} IN (${sqlInList(recoverParams, FAN_OUT_CANCEL_REASONS)})`,
        recoverParams,
        { query }
      );
      if ((result.rowCount ?? 0) === 0) {
        const current = await query<WorkflowRunRow>(
          'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
          [id]
        );
        const row = current.rows[0];
        if (row) assertRunFilesNotRetired(normalizeWorkflowRun(row));
        throw new Error(`Workflow run is not an engine-cancelled fan-out child (id: ${id})`);
      }
      // A refusal rolls the write back.
      if (held?.holds === 'checkout') throw new ResumeCheckoutHeldError(id, 'cancelled', held.id);
      const deleteParams: unknown[] = [id];
      await query(
        `DELETE FROM remote_agent_workflow_events
         WHERE workflow_run_id = $1
           AND event_type = 'workflow_cancelled'
           AND ${eventReason} IN (${sqlInList(deleteParams, FAN_OUT_CANCEL_REASONS)})`,
        deleteParams
      );
      await insertWorkflowEvent(query, { workflow_run_id: id, event_type: 'workflow_resumed' });
      const recovered = await query<WorkflowRunRow>(
        'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
        [id]
      );
      const row = recovered.rows[0];
      if (!row) throw new Error(`Workflow run not found after fan-out recovery (id: ${id})`);
      return { ...normalizeWorkflowRun(row), ...checkout };
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workflow run ')) throw error;
    if (
      error instanceof RunLimitError ||
      error instanceof RunFilesRetiredError ||
      error instanceof ResumeCheckoutHeldError ||
      error instanceof ResumeCheckoutReleasedError
    )
      throw error;
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_fan_out_recover_failed');
    throw new Error(`Failed to recover cancelled fan-out run: ${err.message}`);
  }
}

/**
 * Give back the resource slot of an admitted run still paused at exactly `cursor`
 * (`IWorkflowStore.releasePausedRunSlot`). The run row is pinned and the slot locked in
 * the same transaction, so the release never races the resume that reacquires it.
 */
export async function releasePausedRunSlot(
  id: string,
  cursor: PauseCursor
): Promise<{ released: boolean }> {
  return getDatabase().withTransaction(async query => {
    const rows = await query<{ status: string; metadata: unknown; resource_key: string | null }>(
      `SELECT w.status, w.metadata, q.resource_key
         FROM remote_agent_workflow_runs w
         LEFT JOIN remote_agent_resource_start_requests q
           ON q.id = w.id AND q.status = 'admitted'
        WHERE w.id = $1${getDialect().rowLock('w')}`,
      [id]
    );
    const row = rows.rows[0];
    if (
      !row?.resource_key ||
      !pauseCursorMatches(
        {
          status: workflowRunStatusSchema.parse(row.status),
          metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
        },
        cursor
      )
    )
      return { released: false };
    await lockResourceSlot(query, row.resource_key);
    const released = await removeResourceSlotHolder(query, row.resource_key, { kind: 'run', id });
    if (released)
      await mergeMetadata(
        { table: 'remote_agent_workflow_runs', id },
        `UPDATE remote_agent_workflow_runs SET metadata = ${getDialect().jsonMerge('metadata', 2)}
          WHERE id = $1`,
        [id, JSON.stringify({ [CAPACITY_WAIT_METADATA_KEY]: null })],
        { query }
      );
    return { released };
  });
}
