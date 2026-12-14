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
  cancelledByNodeMetadata,
  FAN_OUT_CANCEL_REASONS,
  waitCompletionEvents,
  WorkflowRunPauseConflictError,
} from '../store';
import type { WorkflowRun, WorkflowWaitContext } from '../schemas/workflow-run';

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
      const live = [...this.runs.values()].map(run => ({ ...run, admitted: false }));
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

  resumeWorkflowRun = (id: string): Promise<WorkflowRun> => {
    const r = this.runs.get(id);
    if (!r) throw new Error(`no run ${id}`);
    r.status = 'running';
    return Promise.resolve(this.clone(r));
  };

  recoverCancelledFanOutRun = (id: string): Promise<WorkflowRun> => {
    const r = this.runs.get(id);
    const reason = r?.metadata[CANCELLED_REASON_METADATA_KEY];
    if (!r || r.status !== 'cancelled' || !FAN_OUT_CANCEL_REASONS.some(known => known === reason)) {
      throw new Error(`run ${id} is not recoverable`);
    }
    r.status = 'running';
    r.completed_at = null;
    const { [CANCELLED_REASON_METADATA_KEY]: _cancelledReason, ...metadata } = r.metadata;
    r.metadata = metadata;
    return Promise.resolve(this.clone(r));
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

  updateWorkflowActivity = (): Promise<void> => Promise.resolve();

  getWorkflowRunStatus = (id: string): Promise<WorkflowRun['status'] | null> =>
    Promise.resolve(this.runs.get(id)?.status ?? null);

  completeWorkflowRun: IWorkflowStore['completeWorkflowRun'] = (
    id,
    _completion,
    metadata,
    result
  ) => {
    const r = this.runs.get(id);
    // Mirror the real store's CAS guard (`WHERE status = 'running'`): a run cancelled
    // mid-flight (e.g. a fan-out sibling cooperatively cancelled) must NOT be flipped
    // back to completed when its own execution finishes.
    if (r && r.status === 'running') {
      r.status = 'completed';
      r.completed_at = new Date();
      if (metadata) r.metadata = { ...r.metadata, ...metadata };
      const outcome = result?.outcome;
      r.outcome = outcome?.kind === 'boolean' ? outcome.value : null;
      r.completed_outcome = outcome?.value ?? null;
    }
    return Promise.resolve({ startReceipts: [] });
  };

  failWorkflowRun = (id: string, error: string): Promise<{ failed: boolean }> => {
    const r = this.runs.get(id);
    if (r) {
      r.status = 'failed';
      r.completed_at = new Date();
      r.metadata = { ...r.metadata, error };
    }
    return Promise.resolve({ failed: r !== undefined });
  };

  pauseWorkflowRun: IWorkflowStore['pauseWorkflowRun'] = (
    id,
    approvalContext,
    extraMetadata,
    event
  ) => {
    const r = this.runs.get(id);
    if (!r || r.status !== 'running') {
      return Promise.reject(new WorkflowRunPauseConflictError(id));
    }
    if (r) {
      r.status = 'paused';
      // Mirrors the real store's write ORDER: run-level metadata is folded in first,
      // then `approval` is set wholesale — so nothing from a prior gate survives and
      // the gate context wins over a same-named extra key. Only the order; a JS
      // spread cannot model both dialects' merge depth for `extraMetadata`.
      // A gate replaces a finished wait's context, as the real stores do.
      const { wait: _wait, ...metadata } = r.metadata;
      r.metadata = {
        ...metadata,
        ...(extraMetadata ?? {}),
        approval: { ...approvalContext },
      };
    }
    if (event) this.events.push(event);
    return Promise.resolve();
  };

  pauseWorkflowRunForWait: IWorkflowStore['pauseWorkflowRunForWait'] = (id, waitContext, pause) => {
    const r = this.runs.get(id);
    if (!r || r.status !== 'running') {
      return Promise.reject(new WorkflowRunPauseConflictError(id));
    }
    r.status = 'paused';
    // Mirrors the real store: the wait replaces any earlier gate, and the node's own row
    // commits with the pause.
    const { approval: _approval, ...metadata } = r.metadata;
    r.metadata = {
      ...metadata,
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

  // Both cancels write their terminal event in the same step, as the SQL transitions do.
  cancelWorkflowRun: IWorkflowStore['cancelWorkflowRun'] = (id, event, options) => {
    const r = this.runs.get(id);
    if (
      r &&
      r.status !== 'completed' &&
      r.status !== 'cancelled' &&
      (!options?.pendingOnly || r.status === 'pending')
    ) {
      const byNode = r.status !== 'failed' ? cancelledByNodeMetadata(event) : undefined;
      r.metadata = { ...r.metadata, ...byNode };
      r.status = 'cancelled';
      r.completed_at = new Date();
      const nodeEvent = byNode ? options?.nodeEvent : undefined;
      if (nodeEvent) this.events.push(nodeEvent);
      const { step_name, ...data } = event ?? {};
      this.events.push({ workflow_run_id: id, event_type: 'workflow_cancelled', step_name, data });
      return Promise.resolve({ cancelled: true, ...(nodeEvent ? { nodeEvent } : {}) });
    }
    return Promise.resolve({ cancelled: false });
  };

  cancelFanOutRun: IWorkflowStore['cancelFanOutRun'] = (id, reason) => {
    const r = this.runs.get(id);
    if (r && r.status !== 'completed' && r.status !== 'cancelled') {
      r.status = 'cancelled';
      r.completed_at = new Date();
      r.metadata = { ...r.metadata, [CANCELLED_REASON_METADATA_KEY]: reason };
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
  /** Mimic approveWorkflow for a standard approval gate: write node_completed for
   *  the gate node + stamp approval.resolved='approved'. */
  approveGate(runId: string): void {
    const r = this.runs.get(runId);
    if (!r) throw new Error(`no run ${runId}`);
    const approval = r.metadata.approval as Record<string, unknown> | undefined;
    const nodeId = approval?.nodeId as string;
    this.events.push({
      workflow_run_id: runId,
      event_type: 'node_completed',
      step_name: nodeId,
      data: { node_output: '', approval_decision: 'approved' },
    });
    r.metadata = { ...r.metadata, approval: { ...(approval ?? {}), resolved: 'approved' } };
  }
}
Object.setPrototypeOf(InMemoryStore.prototype, unsetStoreMethods());
