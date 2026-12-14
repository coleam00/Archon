import {
  CANCELLED_REASON_METADATA_KEY,
  initialRunMetadata,
  mutableRunMetadata,
} from '../schemas/run-metadata';
import { prepareWorkflowRunFailure } from '../workflow-run-failure';
import { isAutomaticClaim, liveUnknownOutcomes } from '../unknown-outcome';
import { FileStoreUnsupportedError } from './errors';
import { mergeRunMetadata } from './merge-run-metadata';
import { resumeRun } from './run-resume';
import { createLogger } from '@archon/paths';
import {
  createTransactionReads,
  isConversationResetTarget,
  listRunEvents,
  newestFirst,
} from './transaction-reads';
import {
  TERMINAL_RUN_EVENT_TYPE,
  CANCELLATION_NOOP_WORKFLOW_STATUSES,
  CAPACITY_WAIT_METADATA_KEY,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  readCapacityWait,
  assertRunFilesNotRetired,
  toolCallAttentionArraySchema,
} from '../schemas/workflow-run';
import { replaceStreamToolCallAttention } from '../schemas/run-attention';
import { randomUUID } from 'node:crypto';
import {
  WorkflowNotResumableError,
  ResumeOutcomeUnknownError,
  WorkflowRunPauseConflictError,
  type IWorkflowStore,
  type WorkflowEventInput,
  type ResumeClaimCursor,
  type DeletedWorkflowRun,
  type RunFilesKeptReason,
  type RunFilesRetention,
  waitCompletionEvents,
  FAN_OUT_CANCEL_REASONS,
  requireOwnerlessLease,
  resumeCursorMatches,
  waitAnsweredEvent,
  labeledAttentionWait,
  answeredAttentionWait,
  attentionLabeledEvent,
  waitContinuedEvent,
  waitStartedEvent,
  sourceReleaseMetadata,
  cancelledByNodeMetadata,
  executionClaim,
  EXECUTION_CLAIM_METADATA_KEY,
  currentExecutionOwner,
  sourceReleasedEvent,
  operatorPauseRequestWrite,
  operatorPauseWrite,
} from '../store';
import { EXECUTION_OWNER_METADATA_KEY } from '../schemas/run-metadata';
import { START_WAIT_METADATA_KEY } from '../schemas/start-wait';
import {
  isResumableRunStatus,
  isTerminalRunStatus,
  isWorkflowWaitContext,
  readWorkflowWaitContext,
  workflowWaitStepName,
  workflowWaitContextSchema,
  validateWorkflowWaitMetadata,
  type WorkflowRun,
} from '../schemas/workflow-run';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import {
  PAUSE_CAUSE_METADATA_KEY,
  pauseCauseOfApproval,
  pauseCauseOfWait,
} from '../schemas/pause-cause';
import {
  buildTerminalRecord,
  terminalArtifactsFor,
  type TerminalArtifacts,
} from '../terminal-record';

export type TransactionView = Omit<
  IWorkflowStore,
  | keyof import('../store').IWorkflowEventFeed
  | keyof import('../resource-start-store').IResourceStartStore
  | keyof import('../state-document-store').IStateDocumentStore
  | 'listWorkflowNodeSessions'
  | 'listWorkflowRunNodeSessions'
  | 'upsertWorkflowRunNodeSession'
  | 'upsertWorkflowNodeSession'
  | 'deleteWorkflowNodeSessions'
  | 'releasePausedRunSlot'
  | 'readCheckoutRefusal'
  | 'listCheckoutPaths'
  | 'getItemRuns'
  | 'getItem'
  | 'listItemRulings'
  | 'recordItemRuling'
  | 'withdrawItemRuling'
  | 'getHoldingItemEnd'
  | 'recordItemEnd'
  | 'listItemsInWindow'
  | 'getItemMerge'
  | 'recordItemMerge'
  | 'getItemLanding'
  | 'recordItemLanding'
  | 'getItemRunConfig'
  | 'recordItemRunConfigs'
  | 'listProjectItems'
  | 'getItemChange'
  | 'recordItemChange'
  | 'recordItemTitle'
  | 'getItemPriority'
  | 'setItemPriority'
  | 'clearItemPriority'
  | 'listItemLinks'
  | 'recordItemLink'
  | 'endItemLink'
  | 'listOpenItemAsks'
  | 'listItemAsks'
  | 'getItemAsk'
  | 'answerItemAsk'
  | 'withdrawItemAsk'
  | 'listOpenItemWaits'
  | 'listRunFailures'
  | 'withdrawItemWaits'
  | 'countRunEventsPastRetention'
  | 'deleteRunEventsPastRetention'
> & {
  /**
   * The run `resumeWorkflowRun(id, cursor)` would continue; throws what it would throw
   * otherwise. Lets a store decide slot admission before the resume changes anything.
   */
  resumableRun(id: string, cursor?: ResumeClaimCursor): WorkflowRun;
  recordCapacityWait(id: string): void;
  clearCapacityWait(id: string): void;
};

export { TERMINAL_RUN_EVENT_TYPES } from '../schemas/workflow-run';

const log = createLogger('file-store');

/**
 * Every run with a sub-run that has not ended, at any depth: cleanup keeps each of them, up
 * to the root, so the tree `concurrency.runs` counts as one is never cut.
 */
function ancestorsOfLiveRuns(runs: ReadonlyMap<string, WorkflowRun>): Set<string> {
  const ancestors = new Set<string>();
  for (const run of runs.values()) {
    if (isTerminalRunStatus(run.status)) continue;
    for (
      let up: string | null = run.parent_run_id;
      up !== null && !ancestors.has(up);
      up = runs.get(up)?.parent_run_id ?? null
    )
      ancestors.add(up);
  }
  return ancestors;
}

/** `workflow cleanup <days>`'s clock: the run's latest start, so a resumed run is young. */
const lastStart = (run: WorkflowRun): number =>
  Math.max(run.started_at.getTime(), run.active_phase_started_at?.getTime() ?? -Infinity);

/**
 * Run-file retention's clock: when the run ended. Every terminal write records
 * `completed_at` and a resume clears it; a run with none (one that has not ended, or an older
 * writer's) is measured from its latest start.
 */
const endedAt = (run: WorkflowRun): number => run.completed_at?.getTime() ?? lastStart(run);

/**
 * What keeps a run from an old-run sweep (`deleteOldWorkflowRuns` by `lastStart`, run-file
 * retention by `endedAt`), judged against every run in the store; null when nothing does. A
 * run younger than the window by the sweep's clock is not old. A sub-run that has not ended
 * keeps every run above it, and a continuation that has not ended keeps its source, whose
 * artifacts it reads. This store has no items, so no run is kept for open asks or waits.
 */
function oldRunGuard(
  runs: ReadonlyMap<string, WorkflowRun>,
  days: number,
  clock: (run: WorkflowRun) => number
): (run: WorkflowRun) => RunFilesKeptReason | 'inside_window' | null {
  if (!Number.isInteger(days) || days < 0) throw new Error('Invalid olderThanDays');
  const liveSubRuns = ancestorsOfLiveRuns(runs);
  const liveAdopters = new Set<string>();
  for (const run of runs.values())
    if (run.adopted_from_run_id !== null && !isTerminalRunStatus(run.status))
      liveAdopters.add(run.adopted_from_run_id);
  const cutoff = Date.now() - days * 86_400_000;
  return run => {
    if (clock(run) >= cutoff) return 'inside_window';
    if (!isTerminalRunStatus(run.status)) return 'not_ended';
    if (liveSubRuns.has(run.id)) return 'live_sub_run';
    if (liveAdopters.has(run.id)) return 'live_continuation';
    return null;
  };
}

const runFilesOwner = ({ id, output_root, codebase_id }: WorkflowRun): DeletedWorkflowRun => ({
  id,
  output_root,
  codebase_id,
});

/**
 * `artifacts` holds the manifests the caller walked before taking the store lock; a
 * terminal write never walks the filesystem itself.
 */
export function createTransactionView(
  runs: Map<string, WorkflowRun>,
  events: WorkflowEventRow[],
  getCodebase: IWorkflowStore['getCodebase'],
  artifacts: TerminalArtifacts
): TransactionView {
  const row = (id: string): WorkflowRun => {
    const run = runs.get(id);
    if (!run) throw new Error(`Run missing: ${id}`);
    return run;
  };
  let eventOrder = events.reduce((max, event) => Math.max(max, event.event_order ?? 0), 0);
  const mergeMetadataIfStatus = (
    id: string,
    status: 'running' | 'pending',
    metadata: WorkflowRun['metadata']
  ): boolean => {
    validateWorkflowWaitMetadata(metadata);
    const run = runs.get(id);
    if (run?.status !== status) return false;
    run.metadata = mergeRunMetadata(run.metadata, mutableRunMetadata(metadata));
    return true;
  };
  const record = (input: WorkflowEventInput): void => {
    row(input.workflow_run_id);
    events.push({
      id: randomUUID(),
      workflow_run_id: input.workflow_run_id,
      event_type: input.event_type,
      step_name: input.step_name ?? null,
      step_index: input.step_index ?? null,
      data: structuredClone(input.data ?? {}),
      created_at: new Date().toISOString(),
      event_order: ++eventOrder,
    });
  };
  const resumableRun = (id: string, cursor?: ResumeClaimCursor): WorkflowRun => {
    requireOwnerlessLease(id, cursor);
    const run = row(id);
    assertRunFilesNotRetired(run);
    // Resumable without a cursor; a `running` run needs a matching `ownerless` cursor too.
    const statusAllows = isResumableRunStatus(run.status) || cursor?.kind === 'ownerless';
    if (!statusAllows || (cursor !== undefined && !resumeCursorMatches(run, cursor)))
      throw new WorkflowNotResumableError(id, run.status);
    // An automatic claim never continues a run holding a live unknown outcome.
    const runEvents = events.filter(event => event.workflow_run_id === id);
    const unknown = isAutomaticClaim(cursor) ? liveUnknownOutcomes(run, runEvents) : [];
    if (unknown.length > 0) throw new ResumeOutcomeUnknownError(id, run.status, unknown);
    return run;
  };
  const gateOpen = (
    run: WorkflowRun | undefined,
    expected: Parameters<IWorkflowStore['resolveApprovalGate']>[3]
  ): boolean => {
    if (!run) return false;
    // Same rule as the SQL `unresolvedGateClause`: a paused run is open unless its recorded
    // gate is resolved, so a run with no readable gate can still be rejected. Only an
    // `expected` gate needs a gate to compare against.
    if (run.status !== 'paused') return false;
    const gate: unknown = run.metadata.approval;
    const record: Record<string, unknown> =
      typeof gate === 'object' && gate !== null ? Object.fromEntries(Object.entries(gate)) : {};
    if (record.resolved != null) return false;
    if (expected === undefined) return true;
    return (
      record.nodeId === (typeof expected === 'string' ? expected : expected.nodeId) &&
      (record.pauseId ?? null) === (typeof expected === 'string' ? null : expected.pauseId)
    );
  };
  interface TerminalChange {
    run: WorkflowRun;
    event: WorkflowEventInput;
    precedingEvents?: WorkflowEventInput[];
  }
  const terminalBatch = (changes: TerminalChange[]): void => {
    const prepared = changes.map(({ run, event, precedingEvents = [] }) => {
      run.completed_at = new Date();
      const observed = artifacts.get(run.id);
      const manifest = terminalArtifactsFor(run, observed);
      if (manifest !== observed)
        log.warn({ workflowRunId: run.id }, 'file_store.terminal_artifacts_not_observed');
      const terminalRecord = buildTerminalRecord({
        run,
        events: [
          ...listRunEvents(events, run.id),
          ...precedingEvents.map(event => ({ ...event, data: event.data ?? {} })),
        ],
        artifacts: manifest,
      });
      return {
        run,
        precedingEvents,
        event: {
          ...event,
          data: { ...event.data, terminal_record: terminalRecord },
        },
      };
    });
    for (const { run, precedingEvents, event } of prepared) {
      runs.set(run.id, run);
      for (const preceding of precedingEvents) record(preceding);
      record(event);
    }
  };
  const terminal = (
    run: WorkflowRun,
    event: WorkflowEventInput,
    precedingEvents: WorkflowEventInput[] = []
  ): void => terminalBatch([{ run, event, precedingEvents }]);
  const createRun: IWorkflowStore['createWorkflowRun'] = async (
    input
  ): ReturnType<IWorkflowStore['createWorkflowRun']> => {
    validateWorkflowWaitMetadata(input.metadata);
    if (input.item_key !== undefined) throw new FileStoreUnsupportedError('items');
    const origin =
      input.origin && Object.values(input.origin).some(value => value !== undefined)
        ? structuredClone(input.origin)
        : null;
    const run: WorkflowRun = {
      id: input.id ?? randomUUID(),
      workflow_name: input.workflow_name,
      origin,
      conversation_id: origin?.conversationId ?? null,
      parent_conversation_id: origin?.parentConversationId ?? null,
      user_id: origin?.userId ?? null,
      user_message: input.user_message,
      metadata: structuredClone(initialRunMetadata(input.metadata, input.parent_run_id)),
      codebase_id: input.codebase_id ?? null,
      status: 'pending',
      outcome: null,
      completed_outcome: null,
      started_at: new Date(),
      active_phase_started_at: null,
      completed_at: null,
      last_activity_at: null,
      working_path: input.working_path ?? null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      parent_run_id: input.parent_run_id ?? null,
      adopted_from_run_id: input.adopted_from_run_id ?? null,
      item_id: null,
    };
    if (runs.has(run.id)) throw new Error('Duplicate run');
    runs.set(run.id, run);
    return structuredClone(run);
  };
  const store: TransactionView = {
    ...createTransactionReads(runs, events, getCodebase),
    deferWorkflowContinuation: async (id, retryAt, cursor) => {
      const run = runs.get(id);
      if (run && resumeCursorMatches(run, cursor)) run.metadata.continuation_retry_at = retryAt;
    },
    answerAttentionWait: async (id, write) => {
      const run = runs.get(id);
      const answered = run && answeredAttentionWait(run, write);
      if (!run || !answered) return { answered: false };
      const stored = workflowWaitContextSchema.parse(answered);
      run.metadata.wait = stored;
      record(waitAnsweredEvent(id, answered, write.fromRun));
      return { answered: true };
    },
    labelAttentionWait: async (id, write) => {
      const run = runs.get(id);
      const labeled = run && labeledAttentionWait(run, write);
      if (!run || !labeled) return { labeled: false };
      run.metadata.wait = workflowWaitContextSchema.parse(labeled);
      record(attentionLabeledEvent(id, labeled, write));
      return { labeled: true, wait: structuredClone(labeled) };
    },
    signalWorkflowWait: async (id, expected, payload) => {
      const run = runs.get(id);
      if (!run) return { signaled: false };
      const wait = readWorkflowWaitContext(run.metadata.wait);
      if (
        run.status !== 'paused' ||
        !wait ||
        wait.kind !== 'event' ||
        wait.signaledAt ||
        wait.event !== expected.event ||
        wait.nodeId !== expected.nodeId ||
        wait.resumeAt !== expected.resumeAt ||
        wait.pauseId !== expected.pauseId ||
        Date.parse(wait.resumeAt) <= Date.now()
      )
        return { signaled: false };
      run.metadata.wait = workflowWaitContextSchema.parse({
        ...wait,
        signaledAt: new Date().toISOString(),
        ...(payload === undefined ? {} : { payload: structuredClone(payload) }),
      });
      record({
        workflow_run_id: id,
        event_type: 'wait_signaled',
        step_name: workflowWaitStepName(wait),
        data: { event: wait.event, payload },
      });
      return { signaled: true };
    },
    createWorkflowRun: createRun,
    claimPendingWorkflowRun: async (
      id,
      workingPath
    ): ReturnType<IWorkflowStore['claimPendingWorkflowRun']> => {
      const run = runs.get(id);
      if (run?.status !== 'pending') return null;
      run.status = 'running';
      run.metadata[EXECUTION_OWNER_METADATA_KEY] = currentExecutionOwner();
      delete run.metadata[START_WAIT_METADATA_KEY];
      run.working_path ??= workingPath ?? null;
      run.last_activity_at = new Date();
      return structuredClone(run);
    },
    updateWorkflowRun: async (id, updates): ReturnType<IWorkflowStore['updateWorkflowRun']> => {
      validateWorkflowWaitMetadata(updates.metadata);
      const run = row(id);
      if (updates.status !== undefined && isTerminalRunStatus(updates.status))
        throw new Error('Terminal workflow status requires a lifecycle writer');
      Object.assign(run, updates, {
        metadata: mergeRunMetadata(run.metadata, mutableRunMetadata(updates.metadata)),
        output_root: run.output_root ?? updates.output_root ?? null,
        working_path: run.working_path ?? updates.working_path ?? null,
      });
    },
    updateWorkflowRunMetadataIfRunning: async (id, metadata) =>
      mergeMetadataIfStatus(id, 'running', metadata),
    updateWorkflowRunMetadataIfPending: async (id, metadata) =>
      mergeMetadataIfStatus(id, 'pending', metadata),
    updateWorkflowActivity: async (id): ReturnType<IWorkflowStore['updateWorkflowActivity']> => {
      const run = runs.get(id);
      if (run) run.last_activity_at = new Date();
    },
    recordWorkflowRunCheckoutBaseline: async (
      id,
      baseline
    ): ReturnType<IWorkflowStore['recordWorkflowRunCheckoutBaseline']> => {
      const run = row(id);
      run.checkout_baseline ??= structuredClone(baseline);
      return structuredClone(run.checkout_baseline);
    },
    completeWorkflowRun: async (
      id,
      completion,
      metadata,
      result
    ): ReturnType<IWorkflowStore['completeWorkflowRun']> => {
      validateWorkflowWaitMetadata(metadata);
      // A start receipt, a linked start, an ask, a wait and an end name an item, and items are
      // refused here before a run starts, so none can reach this write.
      if (
        (result?.startReceipts?.length ?? 0) > 0 ||
        (result?.linkedStarts?.length ?? 0) > 0 ||
        (result?.asks?.length ?? 0) > 0 ||
        (result?.waits?.length ?? 0) > 0 ||
        result?.end !== undefined
      )
        throw new FileStoreUnsupportedError('items');
      const run = structuredClone(row(id));
      if (run.status !== 'running') throw new Error('Run not in running state');
      run.status = 'completed';
      const outcome = result?.outcome;
      run.outcome = outcome?.kind === 'boolean' ? outcome.value : null;
      run.completed_outcome = outcome?.value ?? null;
      run.metadata = mergeRunMetadata(run.metadata, mutableRunMetadata(metadata));
      terminal(run, {
        workflow_run_id: id,
        event_type: TERMINAL_RUN_EVENT_TYPE.completed,
        data: completion,
      });
      return { startReceipts: [] };
    },
    failWorkflowRun: async (id, error, options): ReturnType<IWorkflowStore['failWorkflowRun']> => {
      // A start receipt names an item, and items are refused before a run starts.
      if ((options?.startReceipts?.length ?? 0) > 0) throw new FileStoreUnsupportedError('items');
      const run = prepareWorkflowRunFailure(id, runs.get(id), error, options);
      if (!run) return { failed: false };
      terminal(run, {
        workflow_run_id: id,
        event_type: TERMINAL_RUN_EVENT_TYPE.failed,
        data: { error, ...(options?.exitReason ? { exit_reason: options.exitReason } : {}) },
      });
      return { failed: true };
    },
    pauseWorkflowRun: async (
      id,
      approval,
      metadata,
      event
    ): ReturnType<IWorkflowStore['pauseWorkflowRun']> => {
      const run = row(id);
      if (run.status !== 'running') throw new WorkflowRunPauseConflictError(id);
      run.status = 'paused';
      run.metadata = mergeRunMetadata(run.metadata, mutableRunMetadata(metadata));
      run.metadata.approval = structuredClone(approval);
      run.metadata[PAUSE_CAUSE_METADATA_KEY] = pauseCauseOfApproval(approval);
      // A gate replaces a finished wait's context, exactly as the SQL store does.
      delete run.metadata.wait;
      if (event) record(event);
    },
    resolveApprovalGate: async (
      id,
      metadata,
      gateEvents,
      expected
    ): ReturnType<IWorkflowStore['resolveApprovalGate']> => {
      validateWorkflowWaitMetadata(metadata);
      const run = runs.get(id);
      if (!run || !gateOpen(run, expected)) return { resolved: false };
      run.metadata = mergeRunMetadata(run.metadata, mutableRunMetadata(metadata));
      for (const event of gateEvents) record({ ...event, workflow_run_id: id });
      return { resolved: true };
    },
    resumableRun: (id, cursor) => structuredClone(resumableRun(id, cursor)),
    recordCapacityWait: id => {
      const run = row(id);
      if (run.status !== 'paused' || readCapacityWait(run.metadata) !== undefined) return;
      run.metadata[CAPACITY_WAIT_METADATA_KEY] = { since: new Date().toISOString() };
    },
    clearCapacityWait: id => {
      Reflect.deleteProperty(row(id).metadata, CAPACITY_WAIT_METADATA_KEY);
    },
    resumeWorkflowRun: async (id, cursor, use) =>
      resumeRun(resumableRun(id, cursor), record, use?.workingPath),
    setToolCallAttention: async (id, streamId, calls) => {
      const snapshot = toolCallAttentionArraySchema.parse(calls);
      if (snapshot.some(call => call.streamId !== streamId))
        throw new Error('Tool attention stream mismatch');
      const run = runs.get(id);
      if (run?.status !== 'running') return false;
      const combined = replaceStreamToolCallAttention(
        run.metadata[TOOL_CALL_ATTENTION_METADATA_KEY],
        streamId,
        snapshot
      );
      if (!combined) return false;
      if (combined.length) run.metadata[TOOL_CALL_ATTENTION_METADATA_KEY] = combined;
      else Reflect.deleteProperty(run.metadata, TOOL_CALL_ATTENTION_METADATA_KEY);
      record({
        workflow_run_id: id,
        event_type: 'run_attention_changed',
        data: { streamId, hasAttention: snapshot.length > 0 },
      });
      return true;
    },
    createWorkflowEvent: async (input): ReturnType<IWorkflowStore['createWorkflowEvent']> => {
      record(input);
    },
    persistWorkflowEvent: async (input): ReturnType<IWorkflowStore['persistWorkflowEvent']> => {
      record(input);
    },
    persistWorkflowEventIfRunning: async (
      input,
      options
    ): ReturnType<IWorkflowStore['persistWorkflowEventIfRunning']> => {
      const status = runs.get(input.workflow_run_id)?.status;
      if (status !== 'running' && !(options?.allowPaused && status === 'paused'))
        return { persisted: false };
      record(input);
      return { persisted: true };
    },
    deleteOldWorkflowRuns: async days => {
      const guard = oldRunGuard(runs, days, lastStart);
      const removed = [...runs.values()].filter(run => guard(run) === null).map(runFilesOwner);
      const deleted = new Set(removed.map(run => run.id));
      for (const id of deleted) runs.delete(id);
      const kept = events.filter(event => !deleted.has(event.workflow_run_id));
      events.splice(0, events.length, ...kept);
      for (const run of runs.values()) {
        if (run.parent_run_id !== null && deleted.has(run.parent_run_id)) run.parent_run_id = null;
        if (run.adopted_from_run_id !== null && deleted.has(run.adopted_from_run_id))
          run.adopted_from_run_id = null;
      }
      return { runs: removed };
    },
    listRunFilesRetention: async days => {
      const guard = oldRunGuard(runs, days, endedAt);
      const retention: RunFilesRetention = { eligible: [], kept: [] };
      const unretired = [...runs.values()].filter(run => run.files_retired_at === null);
      unretired.sort((a, b) => endedAt(a) - endedAt(b) || a.id.localeCompare(b.id));
      for (const run of unretired) {
        const kept = guard(run);
        if (kept === null) retention.eligible.push(runFilesOwner(run));
        else if (kept !== 'inside_window')
          retention.kept.push({ run: runFilesOwner(run), reason: kept });
      }
      return retention;
    },
    retireRunFiles: async (ids, days) => {
      const guard = oldRunGuard(runs, days, endedAt);
      const runIds: string[] = [];
      for (const id of new Set(ids)) {
        const run = runs.get(id);
        if (!run || run.files_retired_at !== null || guard(run) !== null) continue;
        run.files_retired_at = new Date();
        runIds.push(id);
      }
      return { runIds };
    },
    resolveAndCancelApprovalGate: async (id, gateEvents, cancellation, expected) => {
      const run = structuredClone(runs.get(id));
      if (!run || !gateOpen(run, expected)) return { resolved: false };
      run.status = 'cancelled';
      const { step_name, ...data } = cancellation;
      terminal(
        run,
        {
          workflow_run_id: id,
          event_type: TERMINAL_RUN_EVENT_TYPE.cancelled,
          step_name,
          data: { ...data, cancel_reason: 'approval_rejected' },
        },
        gateEvents.map(event => ({ ...event, workflow_run_id: id }))
      );
      return { resolved: true };
    },
    cancelResumableRunsForConversation: async (id, assertMayCancel) => {
      const targets = newestFirst(
        [...runs.values()].filter(run => isConversationResetTarget(run, id))
      );
      const prior = structuredClone(targets);
      assertMayCancel?.(structuredClone(prior));
      terminalBatch(
        targets.map(target => ({
          run: { ...structuredClone(target), status: 'cancelled' },
          event: {
            workflow_run_id: target.id,
            event_type: TERMINAL_RUN_EVENT_TYPE.cancelled,
            data: { cancel_reason: 'conversation_reset' },
          },
        }))
      );
      return prior;
    },
    cancelWorkflowRun: async (id, details, options) => {
      const run = structuredClone(runs.get(id));
      if (
        !run ||
        CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(run.status) ||
        (options?.pendingOnly && run.status !== 'pending')
      )
        return { cancelled: false };
      const byNode = run.status !== 'failed' ? cancelledByNodeMetadata(details) : undefined;
      run.metadata = mergeRunMetadata(run.metadata, byNode);
      run.status = 'cancelled';
      const nodeEvent = byNode ? options?.nodeEvent : undefined;
      const { step_name, ...data } = details ?? {};
      terminal(
        run,
        {
          workflow_run_id: id,
          event_type: TERMINAL_RUN_EVENT_TYPE.cancelled,
          step_name,
          data,
        },
        nodeEvent ? [nodeEvent] : []
      );
      return { cancelled: true, ...(nodeEvent ? { nodeEvent } : {}) };
    },
    cancelFanOutRun: async (id, reason) => {
      const run = structuredClone(runs.get(id));
      if (!run || CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(run.status))
        return { cancelled: false };
      run.status = 'cancelled';
      run.metadata[CANCELLED_REASON_METADATA_KEY] = reason;
      terminal(run, {
        workflow_run_id: id,
        event_type: TERMINAL_RUN_EVENT_TYPE.cancelled,
        data: { reason, cancel_reason: 'fan_out' },
      });
      return { cancelled: true };
    },
    recoverCancelledFanOutRun: async id => {
      const run = row(id);
      if (
        run.status !== 'cancelled' ||
        !FAN_OUT_CANCEL_REASONS.some(
          reason => reason === run.metadata[CANCELLED_REASON_METADATA_KEY]
        )
      )
        throw new Error('Not an engine-cancelled fan-out child');
      assertRunFilesNotRetired(run);
      run.status = 'running';
      run.completed_at = null;
      run.active_phase_started_at = new Date();
      run.metadata[EXECUTION_CLAIM_METADATA_KEY] = crypto.randomUUID();
      run.metadata[EXECUTION_OWNER_METADATA_KEY] = currentExecutionOwner();
      run.last_activity_at = run.active_phase_started_at;
      delete run.metadata[CANCELLED_REASON_METADATA_KEY];
      Reflect.deleteProperty(run.metadata, TOOL_CALL_ATTENTION_METADATA_KEY);
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        if (
          event?.workflow_run_id === id &&
          event.event_type === TERMINAL_RUN_EVENT_TYPE.cancelled &&
          FAN_OUT_CANCEL_REASONS.some(reason => reason === event.data.reason)
        )
          events.splice(index, 1);
      }
      record({ workflow_run_id: id, event_type: 'workflow_resumed' });
      return structuredClone(run);
    },
    releaseRunForUnreadableSource: async (id, release, beforePublish) => {
      const run = row(id);
      if (run.status !== 'running' || executionClaim(run.metadata) !== release.claimId)
        return { released: false };
      await beforePublish?.();
      run.status = 'paused';
      run.last_activity_at = new Date();
      run.metadata = mergeRunMetadata(
        run.metadata,
        sourceReleaseMetadata(release, new Date().toISOString())
      );
      record(sourceReleasedEvent(id, release));
      return { released: true };
    },
    requestOperatorPause: async (id, requested) => {
      const run = runs.get(id);
      if (!run) return undefined;
      const write = operatorPauseRequestWrite(run, requested);
      if (write?.metadata) run.metadata = mergeRunMetadata(run.metadata, write.metadata);
      return write?.request;
    },
    pauseWorkflowRunForOperator: async (id, claimId) => {
      const run = runs.get(id);
      const write = run && operatorPauseWrite(run, claimId, new Date().toISOString());
      if (!run || write === undefined) return { paused: false };
      run.status = 'paused';
      run.last_activity_at = new Date();
      run.metadata = mergeRunMetadata(run.metadata, write.metadata);
      record(write.event);
      return { paused: true };
    },
    pauseWorkflowRunForWait: async (id, wait, pause) => {
      const run = row(id);
      if (run.status !== 'running') throw new WorkflowRunPauseConflictError(id);
      run.status = 'paused';
      // A wait replaces the previous gate's context, exactly as the SQL store does: a
      // stale answered gate left beside the wait would read as a gate awaiting continuation.
      delete run.metadata.approval;
      run.metadata.wait = workflowWaitContextSchema.parse(wait);
      run.metadata[PAUSE_CAUSE_METADATA_KEY] = pauseCauseOfWait(wait);
      if (pause.kind === 'started') {
        record(waitStartedEvent(id, wait, pause.stepName));
        if (pause.nodeEvent) record(pause.nodeEvent);
      } else record(waitContinuedEvent(id, wait));
    },
    clearWorkflowWaitContext: async (id, wait, completion) => {
      const run = runs.get(id);
      if (!run) return { cleared: false };
      const current = run.metadata.wait;
      if (
        run.status !== 'running' ||
        !isWorkflowWaitContext(current) ||
        current.kind === 'children' ||
        current.nodeId !== wait.nodeId ||
        current.pauseId !== wait.pauseId ||
        (current.kind === 'attention' ? current.waitingSince : current.resumeAt) !==
          (wait.kind === 'attention' ? wait.waitingSince : wait.resumeAt)
      )
        return { cleared: false };
      delete run.metadata.wait;
      const rows = waitCompletionEvents(id, completion);
      record(rows.outcome);
      record(rows.node);
      return { cleared: true, nodeEvent: rows.node };
    },
    claimWriteback: async id => {
      const run = runs.get(id);
      if (!run || run.metadata.writeback_apply_claimed != null) return { claimed: false };
      run.metadata.writeback_apply_claimed = true;
      return { claimed: true };
    },
    releaseWritebackClaim: async id => {
      const run = runs.get(id);
      if (run) delete run.metadata.writeback_apply_claimed;
    },
  };
  return store;
}
