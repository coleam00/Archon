import { isDeepStrictEqual } from 'node:util';
import { CANCELLED_REASON_METADATA_KEY } from '../schemas/run-metadata';
import { PAUSE_CAUSE_METADATA_KEY, pauseCauseOfWait } from '../schemas/pause-cause';
import { inMemoryEventRows, unsetStoreMethods, type InMemoryStoreEvent } from '../test-utils';
import { readEventsForRuns } from './test-events';
import { foldDagResumeSnapshot } from '../dag-resume-snapshot';
import { onePath } from '../checkout-keys';
import { checkoutHolderIds, decideCheckout } from '../checkout-rule';
import type { CheckoutClaimedRun, CheckoutUse, IWorkflowStore, StoredCheckoutPath } from '../store';
import {
  CheckoutHeldError,
  cancellationMetadata,
  FAN_OUT_CANCEL_REASONS,
  runEndUsageWrite,
  runStopRequestWrite,
  waitCompletionEvents,
  WorkflowNotResumableError,
  WorkflowRunPauseConflictError,
} from '../store';
import { mergeRunMetadata } from '../file-store/merge-run-metadata';
import { resumeRun } from '../file-store/run-resume';
import { isResumableRunStatus } from '../schemas/run-status';
import type { WorkflowRun, WorkflowWaitContext } from '../schemas/workflow-run';
import { prepareWorkflowRunFailure } from '../workflow-run-failure';

// ---------------------------------------------------------------------------
// Stateful in-memory store — implements just enough of IWorkflowStore to drive
// the real run lifecycle (create / pause / resume / complete / fail / cancel),
// event log (for DAG resume snapshots), the run tree (findChildRuns /
// getRunAncestry), and the checkout rule at a pending run's claim.
// ---------------------------------------------------------------------------

// The merged interface declares the store methods the class leaves out; at runtime the
// prototype set below the class makes each of them throw `Unexpected <method>`.
export interface InMemoryStore extends IWorkflowStore {}

export class InMemoryStore {
  listSkippedItemStarts: IWorkflowStore['listSkippedItemStarts'] = async () => [];
  listWithdrawnItemStarts: IWorkflowStore['listWithdrawnItemStarts'] = async () => [];
  listUnfinishedRuns: IWorkflowStore['listUnfinishedRuns'] = async () => [];
  releasePausedRunSlot: IWorkflowStore['releasePausedRunSlot'] = async () => ({
    released: false,
  });
  listOpenItemAsks: IWorkflowStore['listOpenItemAsks'] = async () => [];
  listItemAsks: IWorkflowStore['listItemAsks'] = async () => [];
  getItemAsk: IWorkflowStore['getItemAsk'] = async () => null;
  listWorkflowEvents: IWorkflowStore['listWorkflowEvents'] = async runId =>
    inMemoryEventRows(this.events).filter(event => event.workflow_run_id === runId);
  listEventsForRuns: IWorkflowStore['listEventsForRuns'] = async (ids, types) =>
    readEventsForRuns(this.events, ids, types);
  listUsageHistories: IWorkflowStore['listUsageHistories'] = async (ids, types) =>
    readEventsForRuns(this.events, ids, types);
  listMetricRecords: IWorkflowStore['listMetricRecords'] = async () => [];
  listAttentionWaitStarts: IWorkflowStore['listAttentionWaitStarts'] = async () => [];
  listWorkflowNoticeRows: IWorkflowStore['listWorkflowNoticeRows'] = async () => [];
  findWorkflowRunsByIdPrefix: IWorkflowStore['findWorkflowRunsByIdPrefix'] = async () => [];

  runs = new Map<string, WorkflowRun>();
  events: InMemoryStoreEvent[] = [];
  private seq = 0;

  private clone(r: WorkflowRun): WorkflowRun {
    return { ...r, metadata: { ...r.metadata } };
  }

  createWorkflowRun: IWorkflowStore['createWorkflowRun'] = data => {
    const id = `run-${String(++this.seq)}`;
    const row: WorkflowRun = {
      origin: data.origin ?? null,
      id,
      workflow_name: data.workflow_name,
      conversation_id: data.origin?.conversationId ?? null,
      parent_conversation_id: data.origin?.parentConversationId ?? null,
      codebase_id: data.codebase_id ?? null,
      status: 'pending',
      outcome: null,
      completed_outcome: null,
      user_message: data.user_message,
      metadata: data.metadata ?? {},
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: new Date(),
      working_path: data.working_path ?? null,
      user_id: data.origin?.userId ?? null,
      parent_run_id: data.parent_run_id ?? null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
      adopted_from_run_id: null,
    };
    this.runs.set(id, row);
    return Promise.resolve(this.clone(row));
  };

  /** Every recorded run path; this store keeps no worktree records. */
  listCheckoutPaths = (): Promise<StoredCheckoutPath[]> =>
    Promise.resolve(
      [...this.runs.values()].flatMap(run =>
        run.working_path === null ? [] : [{ path: run.working_path, worktree: false }]
      )
    );

  // Prototype method (not an arrow-field) so store doubles can call it via `super`.
  async claimPendingWorkflowRun(
    id: string,
    workingPath?: string,
    use?: CheckoutUse
  ): Promise<CheckoutClaimedRun | null> {
    const row = this.runs.get(id);
    if (!row || row.status !== 'pending') return null;
    const path = row.working_path ?? workingPath;
    let checkoutShared: boolean | undefined;
    if (use?.mutatesCheckout !== false && path !== undefined) {
      const live = [...this.runs.values()].map(run => ({ ...run, admitted: false, held: false }));
      const decision = decideCheckout({
        id,
        path: onePath(path),
        holders: checkoutHolderIds(onePath(path), live, []),
        runs: this.runs,
        alreadyHolds: false,
      });
      if (decision.heldBy !== undefined) throw new CheckoutHeldError(id, decision.heldBy, path);
      checkoutShared = decision.shared;
    }
    row.status = 'running';
    row.working_path ??= workingPath ?? null;
    return { ...this.clone(row), checkoutShared };
  }

  recordWorkflowRunCheckoutBaseline: IWorkflowStore['recordWorkflowRunCheckoutBaseline'] = (
    id,
    baseline
  ) => {
    const row = this.runs.get(id);
    if (!row) return Promise.reject(new Error(`run ${id} not found`));
    row.checkout_baseline ??= baseline;
    return Promise.resolve(row.checkout_baseline);
  };

  getWorkflowRun = (id: string): Promise<WorkflowRun | null> => {
    const r = this.runs.get(id);
    return Promise.resolve(r ? this.clone(r) : null);
  };

  getWorkflowRunsByIds = (ids: readonly string[]): Promise<WorkflowRun[]> =>
    Promise.resolve(
      [...new Set(ids)].flatMap(id => {
        const r = this.runs.get(id);
        return r ? [this.clone(r)] : [];
      })
    );

  getWorkflowRunForAttention = (id: string) => this.getWorkflowRun(id);

  findChildRuns = (parentRunId: string): Promise<WorkflowRun[]> =>
    Promise.resolve(
      [...this.runs.values()].filter(r => r.parent_run_id === parentRunId).map(r => this.clone(r))
    );

  listHolds: IWorkflowStore['listHolds'] = async () => ({ holds: [], allows: [] });
  getRunAncestry = (runId: string): Promise<WorkflowRun[]> => {
    const out: WorkflowRun[] = [];
    const seen = new Set([runId]);
    let cur = this.runs.get(runId);
    while (cur?.parent_run_id && !seen.has(cur.parent_run_id)) {
      const parent = this.runs.get(cur.parent_run_id);
      if (!parent) break;
      out.push(this.clone(parent));
      seen.add(parent.id);
      cur = parent;
    }
    return Promise.resolve(out);
  };

  // Both ways back to running apply the real stores' resume transition to the map's row.
  resumeWorkflowRun = async (id: string): Promise<WorkflowRun> => {
    const r = this.runs.get(id);
    if (!r) throw new Error(`no run ${id}`);
    if (!isResumableRunStatus(r.status)) throw new WorkflowNotResumableError(id, r.status);
    return resumeRun(r, event => this.events.push(event));
  };

  recoverCancelledFanOutRun = async (id: string): Promise<WorkflowRun> => {
    const r = this.runs.get(id);
    const reason = r?.metadata[CANCELLED_REASON_METADATA_KEY];
    if (!r || r.status !== 'cancelled' || !FAN_OUT_CANCEL_REASONS.some(known => known === reason)) {
      throw new Error(`run ${id} is not recoverable`);
    }
    return resumeRun(r, event => this.events.push(event));
  };

  updateWorkflowRun: IWorkflowStore['updateWorkflowRun'] = (id, updates) => {
    const r = this.runs.get(id);
    if (r) {
      if (updates.status) r.status = updates.status;
      if (updates.metadata) r.metadata = { ...r.metadata, ...updates.metadata };
      // Write-once, mirroring the real store's COALESCE (#2200): a row must report the
      // output location it actually recorded, or a reader that resolves artifacts through
      // it (the artifact-pointer gate, #2453) sees a run that never had one.
      if (updates.output_root && !r.output_root) r.output_root = updates.output_root;
      if (updates.working_path && !r.working_path) r.working_path = updates.working_path;
    }
    return Promise.resolve();
  };

  updateWorkflowRunMetadataIfRunning: IWorkflowStore['updateWorkflowRunMetadataIfRunning'] = async (
    id,
    metadata
  ) => {
    const run = this.runs.get(id);
    if (run?.status !== 'running') return false;
    Object.assign(run.metadata, structuredClone(metadata));
    return true;
  };

  updateWorkflowRunMetadataIfPending: IWorkflowStore['updateWorkflowRunMetadataIfPending'] = async (
    id,
    metadata
  ) => {
    const run = this.runs.get(id);
    if (run?.status !== 'pending') return false;
    Object.assign(run.metadata, structuredClone(metadata));
    return true;
  };

  claimUnownedStartForRedispatch: IWorkflowStore['claimUnownedStartForRedispatch'] = async (
    id,
    expectedStartExecutor
  ) => {
    const run = this.runs.get(id);
    if (run?.status !== 'pending') return false;
    if (expectedStartExecutor === undefined || expectedStartExecutor === null) return false;
    if (run.metadata.unowned_redispatched === true) return false;
    if (!isDeepStrictEqual(run.metadata.start_executor, expectedStartExecutor)) return false;
    run.metadata.unowned_redispatched = true;
    return true;
  };

  updateWorkflowActivity = (): Promise<void> => Promise.resolve();
  recordOwnerSeen = (): Promise<void> => Promise.resolve();

  getWorkflowRunStatus = (id: string): Promise<WorkflowRun['status'] | null> =>
    Promise.resolve(this.runs.get(id)?.status ?? null);

  completeWorkflowRun: IWorkflowStore['completeWorkflowRun'] = async (
    id,
    _completion,
    metadata,
    result
  ) => {
    const r = this.runs.get(id);
    // A run ended underneath its executor rejects the write instead of flipping to completed.
    if (r?.status !== 'running') throw new Error(`run ${id} not found or not in running state`);
    r.status = 'completed';
    r.completed_at = new Date();
    r.metadata = mergeRunMetadata(r.metadata, metadata);
    const outcome = result?.outcome;
    r.outcome = outcome?.kind === 'boolean' ? outcome.value : null;
    r.completed_outcome = outcome?.value ?? null;
    return { startReceipts: [] };
  };

  // The real stores' failure decision, applied to the map. Like the file store, a store
  // without items refuses start receipts. Async so a refusal the decision throws rejects.
  failWorkflowRun: IWorkflowStore['failWorkflowRun'] = async (id, error, options) => {
    if ((options?.startReceipts?.length ?? 0) > 0) throw new Error('InMemoryStore has no items');
    const failed = prepareWorkflowRunFailure(id, this.runs.get(id), error, options);
    if (!failed) return { failed: false };
    this.runs.set(id, { ...failed, completed_at: new Date() });
    return { failed: true };
  };

  pauseWorkflowRunForWait: IWorkflowStore['pauseWorkflowRunForWait'] = (id, waitContext, pause) => {
    const r = this.runs.get(id);
    if (!r || r.status !== 'running') {
      return Promise.reject(new WorkflowRunPauseConflictError(id));
    }
    r.status = 'paused';
    // Mirrors the real store: the node's own row commits with the pause.
    r.metadata = {
      ...r.metadata,
      wait: { ...waitContext },
      [PAUSE_CAUSE_METADATA_KEY]: pauseCauseOfWait(waitContext),
    };
    if (pause.kind === 'started' && pause.nodeEvent) this.events.push(pause.nodeEvent);
    return Promise.resolve();
  };

  clearWorkflowWaitContext: IWorkflowStore['clearWorkflowWaitContext'] = (
    id,
    waitContext,
    completion
  ) => {
    const r = this.runs.get(id);
    const wait = r?.metadata.wait as WorkflowWaitContext | undefined;
    const cursorMatches =
      wait?.kind === 'attention' && waitContext.kind === 'attention'
        ? wait.waitingSince === waitContext.waitingSince
        : wait !== undefined &&
          'resumeAt' in wait &&
          'resumeAt' in waitContext &&
          wait.resumeAt === waitContext.resumeAt;
    if (r?.status === 'running' && wait?.nodeId === waitContext.nodeId && cursorMatches) {
      const { wait: _wait, ...metadata } = r.metadata;
      r.metadata = metadata;
      // Mirror the real store: both rows land in the same transaction as the cursor
      // clear, and the node row is handed back so the caller derives its sinks from it.
      const rows = waitCompletionEvents(id, completion);
      this.events.push(rows.outcome, rows.node);
      return Promise.resolve({ cleared: true, nodeEvent: rows.node });
    }
    return Promise.resolve({ cleared: false });
  };

  claimWriteback = (): Promise<{ claimed: boolean }> => Promise.resolve({ claimed: true });
  releaseWritebackClaim = (): Promise<void> => Promise.resolve();

  requestRunStop: IWorkflowStore['requestRunStop'] = async (id, requested) => {
    const r = this.runs.get(id);
    const write = r && runStopRequestWrite(r, requested);
    if (r && write?.metadata) r.metadata = { ...r.metadata, ...write.metadata };
    return write?.request;
  };

  // Both cancels write their terminal event in the same step, as the SQL transitions do.
  cancelWorkflowRun: IWorkflowStore['cancelWorkflowRun'] = (id, event, options) => {
    const r = this.runs.get(id);
    if (
      r &&
      r.status !== 'completed' &&
      r.status !== 'cancelled' &&
      (!options?.pendingOnly || r.status === 'pending')
    ) {
      const recorded = r.status !== 'failed' ? cancellationMetadata(event) : undefined;
      const spent = runEndUsageWrite(r, options?.usage);
      r.metadata = mergeRunMetadata(r.metadata, { ...spent?.metadata, ...recorded });
      r.status = 'cancelled';
      r.completed_at = new Date();
      this.events.push(...(spent?.rows ?? []));
      const nodeEvent = recorded ? options?.nodeEvent : undefined;
      if (nodeEvent) this.events.push(nodeEvent);
      const { step_name, ...data } = event ?? {};
      this.events.push({ workflow_run_id: id, event_type: 'workflow_cancelled', step_name, data });
      return Promise.resolve({ cancelled: true, ...(nodeEvent ? { nodeEvent } : {}) });
    }
    return Promise.resolve({ cancelled: false });
  };

  cancelFanOutRun: IWorkflowStore['cancelFanOutRun'] = (id, reason, options) => {
    const r = this.runs.get(id);
    if (r && r.status !== 'completed' && r.status !== 'cancelled') {
      const spent = runEndUsageWrite(r, options?.usage);
      r.status = 'cancelled';
      r.completed_at = new Date();
      r.metadata = mergeRunMetadata(r.metadata, {
        ...spent?.metadata,
        [CANCELLED_REASON_METADATA_KEY]: reason,
      });
      this.events.push(...(spent?.rows ?? []));
      this.events.push({
        workflow_run_id: id,
        event_type: 'workflow_cancelled',
        data: { reason, cancel_reason: 'fan_out' },
      });
      return Promise.resolve({ cancelled: true });
    }
    return Promise.resolve({ cancelled: false });
  };

  private recordWorkflowEvent: IWorkflowStore['persistWorkflowEvent'] = data => {
    this.events.push(data);
    return Promise.resolve();
  };

  setToolCallAttention: IWorkflowStore['setToolCallAttention'] = async () => true;

  createWorkflowEvent: IWorkflowStore['createWorkflowEvent'] = data =>
    this.recordWorkflowEvent(data);

  persistWorkflowEvent: IWorkflowStore['persistWorkflowEvent'] = data =>
    this.recordWorkflowEvent(data);

  persistWorkflowEventIfRunning: IWorkflowStore['persistWorkflowEventIfRunning'] = data => {
    const run = this.runs.get(data.workflow_run_id);
    if (run?.status !== 'running') return Promise.resolve({ persisted: false });
    this.events.push(data);
    return Promise.resolve({ persisted: true });
  };

  listProviderEvents: IWorkflowStore['listProviderEvents'] = () => Promise.resolve([]);

  getDagResumeSnapshot: IWorkflowStore['getDagResumeSnapshot'] = workflowRunId =>
    foldDagResumeSnapshot(
      this.events.filter(event => event.workflow_run_id === workflowRunId),
      workflowRunId
    );

  getCodebase = (): Promise<null> => Promise.resolve(null);
  getCodebaseEnvVars = (): Promise<Record<string, string>> => Promise.resolve({});
  listWorkflowNodeSessions: IWorkflowStore['listWorkflowNodeSessions'] = () => Promise.resolve([]);
  listWorkflowRunNodeSessions: IWorkflowStore['listWorkflowRunNodeSessions'] = () =>
    Promise.resolve([]);
  upsertWorkflowRunNodeSession: IWorkflowStore['upsertWorkflowRunNodeSession'] = () =>
    Promise.resolve();
  upsertWorkflowNodeSession = (): Promise<void> => Promise.resolve();

  // --- test helpers ---
  /** Answer the attention wait the run is paused at, as `workflow answer --ref` does. */
  answerWait(runId: string, decision = 'approve'): void {
    const r = this.runs.get(runId);
    const wait = r?.metadata.wait as WorkflowWaitContext | undefined;
    if (!r || wait?.kind !== 'attention')
      throw new Error(`run ${runId} is not at an attention wait`);
    r.metadata = {
      ...r.metadata,
      wait: {
        ...wait,
        answer: { decision, text: '' },
        answeredVia: 'cli',
        answeredAt: new Date().toISOString(),
      },
    };
  }
}
Object.setPrototypeOf(InMemoryStore.prototype, unsetStoreMethods());
