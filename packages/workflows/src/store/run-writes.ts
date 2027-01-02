import { hostname } from 'node:os';
import {
  serializeNodeStateRecord,
  type SerializedDeferredNodeUsageEvent,
} from '../node-record-serialization';
import type { NodeExecutionRecord } from '../schemas/node-execution';
import { PAUSE_CAUSE_METADATA_KEY, type PauseCause } from '../schemas/pause-cause';
import {
  CANCELLED_BY_NODE_METADATA_KEY,
  type CancelledByNodeMetadata,
  type RunCancelReason,
} from '../schemas/run-terminal-reason';
import { CONTINUATION_RETRY_METADATA_KEY } from '../schemas/continuation-retry';
import { EXECUTION_CLAIM_METADATA_KEY, executionClaim } from '../schemas/execution-claim';
import { CANCELLED_REASON_METADATA_KEY, type ExecutionOwnerRecord } from '../schemas/run-metadata';
import {
  OPERATOR_PAUSE_METADATA_KEY,
  operatorPause,
  readOperatorPauseRecord,
  type OperatorPause,
  type OperatorPauseRecord,
} from '../schemas/operator-pause';
import type { WorkflowRun } from '../schemas/workflow-run';
import { CANCELLATION_NOOP_WORKFLOW_STATUSES, type WorkflowRunStatus } from '../schemas/run-status';
import {
  STOP_REQUEST_METADATA_KEY,
  readRunStopRequest,
  type RunStopRequest,
} from '../schemas/run-stop-request';
import { keptRunUsage } from '../dag/usage';
import { serializeReplacedRunUsage, type RunUsageFigures } from '../schemas/run-usage';
import type { WorkflowRunFailureOptions } from '../workflow-run-failure';
import {
  SOURCE_RELEASE_METADATA_KEY,
  workflowWaitStepName,
  type AttentionAnswer,
  type SourceRelease,
  type WorkflowWaitContext,
} from '../schemas/workflow-run';
import type { WaitLimitRecord } from '../schemas/wait-limit';
import type { WorkflowWaitResult } from '../schemas/wait-node';
import { attentionAskRecord } from './attention-writes';
import type { NodeStateEventInput, ObservabilityEventInput } from './event-types';

/**
 * Enough of a run to locate its files on disk: one `deleteOldWorkflowRuns` deleted, whose
 * files the caller removes, or one `listRunFilesRetention` listed, eligible or kept with its
 * reason. The store owns rows, not the paths a run wrote.
 */
export type DeletedWorkflowRun = Pick<WorkflowRun, 'id' | 'output_root' | 'codebase_id'>;

/**
 * Why an old run keeps its files: the guards `deleteOldWorkflowRuns` applies, named. A
 * store without items never keeps a run for `open_asks_or_waits`.
 */
export const RUN_FILES_KEPT_REASONS = [
  'not_ended',
  'run_hold',
  'open_asks_or_waits',
  'live_sub_run',
  'live_continuation',
] as const;
export type RunFilesKeptReason = (typeof RUN_FILES_KEPT_REASONS)[number];

/**
 * The runs past a retention window whose files were never retired: those whose files may
 * go, and those kept, each with the first guard that keeps it.
 */
export interface RunFilesRetention {
  eligible: DeletedWorkflowRun[];
  kept: { run: DeletedWorkflowRun; reason: RunFilesKeptReason }[];
}

/**
 * Event rows a retention pass removes (or would remove) from runs past the window, or that
 * the store keeps every event because its logs are append-only.
 */
export type RunEventRetention = { kind: 'events'; events: number } | { kind: 'append_only' };

/**
 * One batch of event retention: the rows it deleted, and where the next batch starts. `next`
 * is opaque and only the issuing store reads it; null means the pass has reached the end.
 */
export type RunEventRetentionBatch =
  { kind: 'events'; events: number; next: string | null } | { kind: 'append_only' };

/**
 * Old-run cleanup and retention methods on `IWorkflowStore`. Kept in `run-writes.ts` so every
 * store contract stays documented in full without pushing `store.ts` past its line ceiling.
 */
export interface IRunRetentionStore {
  /**
   * Delete one bounded batch of at most `options.limit` terminal workflow runs older than
   * `olderThanDays` days, except those kept by the retention guards. Returns the deleted rows
   * so the caller can remove each batch's files right after it commits, and leaves orphaned
   * archived event copies for `deleteOrphanedArchivedEvents`.
   */
  deleteOldWorkflowRuns(
    olderThanDays: number,
    options: { limit: number }
  ): Promise<{ runs: DeletedWorkflowRun[] }>;
  /** All terminal workflow runs eligible for deletion now, by the retention guards. Reads only. */
  listOldWorkflowRuns(olderThanDays: number): Promise<{ runs: DeletedWorkflowRun[] }>;
  /**
   * Preview of the complete cleanup: live and archived events of all eligible old runs, plus
   * orphaned archived copies left behind by earlier run deletions. Reads only.
   */
  countDeletedRunEvents(olderThanDays: number): Promise<RunEventRetention>;
  /**
   * One bounded batch removing archived event copies whose owning run no longer exists,
   * examining at most `limit` ordered rows (or selecting at most `limit` legacy NULL-order
   * rows) from `after` (null to start) and preserving the event-order high-water mark before
   * deleting any row. A caller repeats with `next` until it is null.
   */
  deleteOrphanedArchivedEvents(batch: {
    after: string | null;
    limit: number;
  }): Promise<RunEventRetentionBatch>;
  /** Runs ended over `olderThanDays` days ago with unretired files: eligible, or kept. Reads only. */
  listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention>;
  /**
   * Record `files_retired_at` on each of `runIds` that `listRunFilesRetention` would still
   * call eligible, re-checking every guard in the write; returns exactly the ids it stamped.
   * The row and its events stay, and a run it returns can no longer be resumed or adopted,
   * so the caller may remove its files. A run claimed once is never returned again.
   */
  retireRunFiles(runIds: readonly string[], olderThanDays: number): Promise<{ runIds: string[] }>;
  /**
   * How many rows retention would delete (`DISPOSABLE_PROVIDER_EVENT_TYPES`), in the events
   * table or its archive, of every run `listRunFilesRetention` would call eligible, whether
   * or not its files were retired. Reads only.
   */
  countRunEventsPastRetention(olderThanDays: number): Promise<RunEventRetention>;
  /**
   * One bounded batch of the deletion `countRunEventsPastRetention` counts, for good: it
   * examines at most `limit` rows from `after` (null to start), deletes those the rule
   * matches with their archive copies, and checks the guards again inside its transaction.
   * A caller repeats with `next` until it is null.
   */
  deleteRunEventsPastRetention(
    olderThanDays: number,
    batch: { after: string | null; limit: number }
  ): Promise<RunEventRetentionBatch>;
}

/** Durable wait outcome committed atomically with consumption of its active cursor. */
export interface WorkflowWaitCompletion {
  execution?: NodeExecutionRecord;
  stepName: string;
  result: WorkflowWaitResult;
  /** An attention wait's answer: the node's output in place of `result`. */
  answer?: AttentionAnswer;
}

/**
 * How a wait pause reaches the event feed. `nodeEvent` is the node's own state row, for a
 * node whose re-entry reads it (a `children` wait's `node_suspended`): it commits in the
 * pause's transaction, so a resume never finds the pause without it. `limit` is what a
 * provider-limit wait waits for; no other kind of wait has one.
 */
export type WorkflowWaitPause =
  | {
      kind: 'started';
      stepName: string;
      nodeEvent?: NodeStateEventInput;
      limit?: WaitLimitRecord;
    }
  | { kind: 'continued' };

/**
 * The audit row of a new wait pause, written in the pause's transaction by every store.
 * An attention wait records the labels it opened with and its ask record
 * (`attentionAskRecord`), which is what `countAttentionWaitStarts` counts once the wait
 * is answered and its context is gone. A provider-limit wait records its limit, which
 * `readLimitWaits` lists.
 */
export function waitStartedEvent(
  workflowRunId: string,
  wait: WorkflowWaitContext,
  { stepName, limit }: Extract<WorkflowWaitPause, { kind: 'started' }>
): ObservabilityEventInput {
  return {
    workflow_run_id: workflowRunId,
    event_type: 'wait_started',
    step_name: stepName,
    data: {
      kind: wait.kind,
      ...(wait.kind === 'attention'
        ? { labels: wait.labels ?? {}, ...attentionAskRecord(wait) }
        : wait.kind === 'children'
          ? { child_run_ids: wait.childRunIds }
          : { resume_at: wait.resumeAt }),
      ...(wait.kind === 'event' ? { event: wait.event } : {}),
      ...(wait.kind === 'quota' ? limit : {}),
    },
  };
}

/** The audit row of a continued wait pause, written in the pause's transaction by every store. */
export function waitContinuedEvent(
  workflowRunId: string,
  wait: WorkflowWaitContext
): ObservabilityEventInput {
  return {
    workflow_run_id: workflowRunId,
    event_type: 'wait_continued',
    step_name: workflowWaitStepName(wait),
    data: { kind: wait.kind },
  };
}

export const DETACHED_LAUNCH_METADATA_KEY = 'cli_detached_launch_token';
export { EXECUTION_CLAIM_METADATA_KEY, executionClaim };

/** The statuses a failure under `expectedExecutionClaim` ends: `paused` only with `pausedUnderClaim`. */
export function claimedFailureStatuses(
  options?: Pick<WorkflowRunFailureOptions, 'expectedExecutionClaim' | 'pausedUnderClaim'>
): WorkflowRunStatus[] {
  return options?.pausedUnderClaim && options.expectedExecutionClaim !== undefined
    ? ['running', 'paused']
    : ['running'];
}

/**
 * The owner record of the calling process. Every store records it in the same update that
 * makes a run `running` for that process (a pending claim or a resume), because the process
 * that claims or resumes a run is the one that executes it. A resumer on another host then
 * reads the new owner, not the previous one, and refuses instead of starting a second
 * executor before the new owner stamps the row.
 */
export function currentExecutionOwner(): ExecutionOwnerRecord {
  const uid = process.getuid?.();
  return { host: hostname(), pid: process.pid, ...(uid === undefined ? {} : { uid }) };
}

/** What `releaseRunForUnreadableSource` records about the node whose source could not be read. */
export interface SourceReleaseWrite {
  claimId: string | null;
  nodeId: string;
  path?: string;
  error: string;
  retryAt: string;
}

/** The metadata patch every store's source release merges into the run row. */
export function sourceReleaseMetadata(
  release: SourceReleaseWrite,
  releasedAt: string
): Record<string, unknown> {
  const record: SourceRelease = {
    nodeId: release.nodeId,
    releaseId: crypto.randomUUID(),
    releasedAt,
    ...(release.path !== undefined ? { path: release.path } : {}),
  };
  return {
    [SOURCE_RELEASE_METADATA_KEY]: record,
    [CONTINUATION_RETRY_METADATA_KEY]: release.retryAt,
    [PAUSE_CAUSE_METADATA_KEY]: 'source_release' satisfies PauseCause,
  };
}

/**
 * What a won cancellation merges into the run's metadata: the ending `cancel:` node, or the
 * reason a start was refused (as `error`, the field every reader of a run that did not succeed
 * reads), or nothing for every other cancel. A store merges it in the cancelling update and only
 * into a run that had not failed, so a run another writer failed first keeps its own `error`
 * and names no node.
 */
export function cancellationMetadata(
  event: WorkflowCancellationEventDetails | undefined
): { [CANCELLED_BY_NODE_METADATA_KEY]: CancelledByNodeMetadata } | { error: string } | undefined {
  if (event?.cancel_reason === 'halt_node')
    return { [CANCELLED_BY_NODE_METADATA_KEY]: { node_id: event.step_name, reason: event.reason } };
  if (event?.cancel_reason === 'precondition_failed') return { error: event.reason };
  return undefined;
}

/** The row every store's source release commits with its write. */
export function sourceReleasedEvent(
  workflowRunId: string,
  release: SourceReleaseWrite
): ObservabilityEventInput {
  return {
    workflow_run_id: workflowRunId,
    event_type: 'source_released',
    step_name: release.nodeId,
    data: {
      node_id: release.nodeId,
      ...(release.path !== undefined ? { path: release.path } : {}),
      error: release.error,
      retry_at: release.retryAt,
    },
  };
}

/** The pause request a running run holds after an operator asked; `alreadyRequested` when an earlier one was pending. */
export interface OperatorPauseRequest {
  requested: OperatorPause['requested'];
  alreadyRequested: boolean;
}

/**
 * What every store's `requestOperatorPause` does to `run`, decided under its lock: nothing
 * when the run is not running, nothing but report the pending request when one is, otherwise
 * write `requested` as the run's request.
 */
export function operatorPauseRequestWrite(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  requested: OperatorPause['requested']
): { request: OperatorPauseRequest; metadata?: Record<string, unknown> } | undefined {
  if (run.status !== 'running') return undefined;
  const pending = operatorPause(run);
  if (pending !== null)
    return { request: { requested: pending.requested, alreadyRequested: true } };
  const record: OperatorPauseRecord = { requested };
  return {
    request: { requested, alreadyRequested: false },
    metadata: { [OPERATOR_PAUSE_METADATA_KEY]: record },
  };
}

/**
 * What every store's `requestRunStop` does to `run`, decided under its lock: nothing when no
 * executor can be running its nodes, nothing but report the pending request when one stands,
 * otherwise write `requested` as the run's request. The first request stands, except that one made
 * for the run replaces an inherited one, which a resume of the parent would take back. A paused run
 * counts: a gate pauses the row while the nodes beside it still run, and the caller asked the run's
 * process, not its row.
 */
export function runStopRequestWrite(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  requested: RunStopRequest
): { request: RunStopRequest; metadata?: Record<string, unknown> } | undefined {
  if (run.status !== 'running' && run.status !== 'paused') return undefined;
  const pending = readRunStopRequest(run.metadata);
  if (pending && (!pending.inherited || requested.inherited)) return { request: pending };
  return { request: requested, metadata: { [STOP_REQUEST_METADATA_KEY]: requested } };
}

/**
 * The write that pauses a run for an operator's pause request, or undefined when it must
 * not: the run is no longer `running`, another execution claimed it, or no request is
 * pending. Every store applies it with the row's status set to `paused`, in one
 * transaction with the event.
 */
export function operatorPauseWrite(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>,
  claimId: string | null,
  pausedAt: string
): { metadata: Record<string, unknown>; event: ObservabilityEventInput } | undefined {
  const record = readOperatorPauseRecord(run.metadata);
  if (
    run.status !== 'running' ||
    executionClaim(run.metadata) !== claimId ||
    record === undefined ||
    record.pausedAt !== undefined
  )
    return undefined;
  const paused: OperatorPauseRecord = { ...record, pausedAt };
  return {
    metadata: {
      [OPERATOR_PAUSE_METADATA_KEY]: paused,
      [PAUSE_CAUSE_METADATA_KEY]: 'operator' satisfies PauseCause,
    },
    event: {
      workflow_run_id: run.id,
      event_type: 'operator_paused',
      data: { requested: record.requested, paused_at: pausedAt },
    },
  };
}

/** The row every store's resume CAS writes when it moves a paused run back to running. */
export function workflowUnpausedEvent(workflowRunId: string): ObservabilityEventInput {
  return { workflow_run_id: workflowRunId, event_type: 'workflow_unpaused', data: {} };
}
/**
 * The two rows a wait's completion produces: the wait outcome for observability and
 * the node's own completed state. A wait completes on one of two paths, in the same
 * tick inside the executor or on resume inside the store's cursor-clearing
 * transaction, and both paths must write the same rows for the same result. This is
 * the only place that knows their shape.
 */
export function waitCompletionEvents(
  workflowRunId: string,
  completion: WorkflowWaitCompletion
): { outcome: ObservabilityEventInput; node: NodeStateEventInput } {
  const { stepName, result } = completion;
  const output = completion.answer ?? result;
  return {
    outcome: {
      workflow_run_id: workflowRunId,
      event_type: result.status === 'expired' ? 'wait_expired' : 'wait_completed',
      step_name: stepName,
      data: result,
    },
    node:
      completion.execution !== undefined
        ? serializeNodeStateRecord(completion.execution)
        : {
            workflow_run_id: workflowRunId,
            event_type: 'node_completed',
            step_name: stepName,
            data: {
              type: 'wait',
              duration_ms: result.waited_ms,
              node_output: JSON.stringify(output),
              structured_output: output,
            },
          },
  };
}

/**
 * `metadata.cancelled_reason` values the fan-out path stamps on children it cancels
 * ITSELF (so the cancel is attributable and, unlike a user's out-of-band cancel,
 * recoverable on resume). `fan_out_orphan`: a child whose `child_index` fell out of range
 * when the item list shrank. `fan_out_checkout_check`: a child whose checkout or
 * checkout-sharing store access failed before it ran any node (run-admission.ts).
 *
 * `fan_out_sibling` and `fan_out_gate` are READ-ONLY legacy. `fan_out_sibling` marked an
 * in-flight sibling cancelled once an earlier revision's fail-fast sealed the node's fate;
 * `fan_out_gate` marked a child cancelled because it paused, before a paused child could
 * wait as its own run (#4044). Nothing writes either any more. They stay in the list on
 * purpose: a run from before the upgrade has rows carrying them, and dropping them would
 * make those children read as user-cancelled: terminal, never re-driven, so the parent
 * would fail every resume with no way back. Delete them only once no resumable run can
 * predate the change.
 */
export const FAN_OUT_CANCEL_REASONS = [
  'fan_out_gate',
  'fan_out_sibling',
  'fan_out_orphan',
  'fan_out_checkout_check',
] as const;
export type FanOutCancelReason = (typeof FAN_OUT_CANCEL_REASONS)[number];

/** Whether `run` was cancelled by the fan-out path itself, so a resume of its parent runs it again. */
export function isRecoverableFanOutCancel(run: Pick<WorkflowRun, 'status' | 'metadata'>): boolean {
  const tag = run.metadata[CANCELLED_REASON_METADATA_KEY];
  return run.status === 'cancelled' && FAN_OUT_CANCEL_REASONS.some(reason => reason === tag);
}

/**
 * A cancellation's event details; a `cancel:` node always names itself and gives its reason,
 * and a refused start always gives its reason.
 */
export type WorkflowCancellationEventDetails = {
  warnings?: string[];
  /** A start refused because this run held its item (`holdsItem`), so item reads can name it. */
  held_by_run_id?: string;
} & (
  | {
      step_name?: string;
      reason?: string;
      /** Categorical cause, reported to telemetry; `reason` is free text and never is. */
      cancel_reason?: Exclude<RunCancelReason, 'halt_node' | 'precondition_failed'>;
    }
  | { step_name: string; reason: string; cancel_reason: 'halt_node' }
  | { step_name?: string; reason: string; cancel_reason: 'precondition_failed' }
);

/**
 * What a run has spent when it is ended while none of its nodes run (`readRunEndUsage`). A node
 * that still runs reports its children's spend itself, so rows added under it count them twice.
 */
export interface RunEndUsage {
  /** Absent when it could not be read. */
  figures?: RunUsageFigures;
  /** One per unsettled `workflow:` node: its children, and what they spent beyond the run's rows. */
  rows: readonly SerializedDeferredNodeUsageEvent[];
}

/**
 * What a won `end` writes of the run's spend, decided on the locked `run` as it was before it:
 * nothing for a failed run that keeps the total it stored (`keptRunUsage`). Any other run whose
 * spend could not be read gets unknown tokens and no cost, so no older total stands for it. Every
 * store commits it with the end, the rows before the terminal event.
 *
 * A live run that fails keeps a stored total as a failed one does, but only over rows that were
 * read: unread, the total may be from before a resume.
 */
export function runEndUsageWrite(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  usage: RunEndUsage | undefined,
  end: 'cancelled' | 'failed' = 'cancelled'
): { metadata: Record<string, unknown>; rows: RunEndUsage['rows'] } | undefined {
  if (usage === undefined) return undefined;
  const status = end === 'failed' && usage.figures !== undefined ? 'failed' : run.status;
  if (keptRunUsage({ ...run, status }, usage.figures) !== undefined) return undefined;
  const figures = usage.figures ?? { tokensUnknown: true };
  return { metadata: serializeReplacedRunUsage(figures), rows: usage.rows };
}

/** How a cancellation writes, besides its event details. */
export interface WorkflowCancellationOptions {
  /** What the run has spent, stored with a won cancel (`runEndUsageWrite`). */
  usage?: RunEndUsage;
  /**
   * Cancel only a run still pending, so a caller that has not claimed the run never cancels one
   * another process claimed meanwhile; a mismatch writes nothing.
   */
  pendingOnly?: true;
  /**
   * Cancel only the execution with this claim, so a run resumed since it was read is left to that
   * resume; null matches the initial execution, and a mismatch writes nothing.
   */
  expectedExecutionClaim?: string | null;
  /**
   * The `cancel:` node's completion. The store commits it only when it writes `cancelled_by_node`,
   * before the terminal event so the terminal record shows the node finished, and hands it back.
   */
  nodeEvent?: NodeStateEventInput;
}

/** Whether a cancel may end `run` as it is now, decided by every store under the run's lock. */
export function cancellationApplies(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  options: WorkflowCancellationOptions | undefined
): boolean {
  if (CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(run.status)) return false;
  if (options?.pendingOnly && run.status !== 'pending') return false;
  return (
    options?.expectedExecutionClaim === undefined ||
    executionClaim(run.metadata) === options.expectedExecutionClaim
  );
}
