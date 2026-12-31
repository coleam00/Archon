import { createFileAdmissionStore } from './admission';
import { FileStoreUnsupportedError } from './errors';
import {
  createAdmissionTransaction,
  readHeldRuns,
  type AdmissionTransaction,
} from './admission-transaction';
import { claimCheckout, listCheckoutPaths, type CheckoutClaim } from './checkout-claim';
import { decideStart, resumeRunHolder } from '../start-admission';
import { readCapacityWait } from '../schemas/run-metadata';
import {
  type ReusableCheckout,
  type ResourceCapacityOverride,
  resumeRefusal,
} from '../resource-start-store';
import {
  NODE_STATE_EVENT_TYPES,
  WorkflowResourceBusyError,
  foldActiveNodeIds,
  foldQueuedNodes,
  queuedNodesOf,
  pauseCursorMatches,
} from '../store';
import { createFileStateDocumentStore } from './state-documents';
import { fileStoreEventRetention } from './snapshot';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import type { IWorkflowStore } from '../store';
import { readResourceStartOrigin, startCause } from '../schemas/resource-start';
import {
  movedCheckoutRefusal,
  type CheckoutClaimedRun,
  type CheckoutUse,
} from '../store/checkout-claim';
import type { WorkflowRun } from '../schemas/workflow-run';
import {
  CheckoutHeldError,
  PendingClaimRefusedError,
  ResumeCheckoutHeldError,
  ResumeCheckoutReleasedError,
} from '../store/errors';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import {
  workflowNodeSessionSchema,
  type WorkflowNodeSession,
} from '../schemas/workflow-node-session';
import { workflowRunNodeSessionSchema } from '../schemas/workflow-run-node-session';
import { foldDagResumeSnapshot } from '../dag-resume-snapshot';
import { reportRunTerminalTelemetry } from '../run-terminal-telemetry';
import { getWorkflowEventEmitter } from '../event-emitter';
import { observeTerminalArtifacts, type TerminalArtifacts } from '../terminal-record';
import {
  createTransactionView,
  TERMINAL_RUN_EVENT_TYPES,
  type TransactionView,
} from './transaction-view';
import {
  commit,
  createFileEventFeed,
  isRunArchived,
  openFileStore,
  readJson,
  readRun,
  readRunState,
  listRuns,
  listRunSnapshots,
  recoverBeforeRead,
  runPath,
} from './commit';

const log = createLogger('file-store');
export interface FileWorkflowStoreOptions {
  root: string;
  getCodebase?: IWorkflowStore['getCodebase'];
  getProjectByKey?: IWorkflowStore['getProjectByKey'];
  getCodebaseEnvVars?: IWorkflowStore['getCodebaseEnvVars'];
  /** Called under the commit lock; must not enter store recovery or call this store. */
  listReusableCheckouts?: () => Promise<readonly ReusableCheckout[]>;
  /** True when no record of the run's checkout is active: the checkout is gone. */
  isCheckoutReleased?: (run: WorkflowRun, workingPath?: string) => Promise<boolean>;
  /** Called under the commit lock at every resource admission. */
  resourceCapacity?: ResourceCapacityOverride;
}
export async function createFileWorkflowStore(
  options: FileWorkflowStoreOptions
): Promise<IWorkflowStore> {
  const { root } = options;
  await openFileStore(root);
  const getCodebase = options.getCodebase ?? (async (): Promise<null> => null);
  const getCodebaseEnvVars =
    options.getCodebaseEnvVars ?? (async (): Promise<Record<string, string>> => ({}));
  // The file host's records hold no removal claim, so a released checkout is gone.
  const checkoutRefusal = async (
    run: WorkflowRun,
    path?: string
  ): Promise<ResumeCheckoutReleasedError | undefined> =>
    (await options.isCheckoutReleased?.(run, path))
      ? new ResumeCheckoutReleasedError(run.id, run.status, true, run.parent_run_id)
      : undefined;
  const checkoutOf = (
    admission: AdmissionTransaction,
    ...run: [run: WorkflowRun, use?: CheckoutUse]
  ): Promise<CheckoutClaim> =>
    claimCheckout(root, admission, options.listReusableCheckouts ?? (async () => []), ...run);
  async function eventsFor(ids: readonly string[]): Promise<WorkflowEventRow[]> {
    const states = await Promise.all(ids.map(id => readRunState(root, id)));
    return states.flatMap(state => state?.events ?? []);
  }
  async function query<T>(
    ids: readonly string[] | 'all',
    call: (view: TransactionView) => Promise<T>,
    events = false
  ): Promise<T> {
    await recoverBeforeRead(root);
    const rows =
      ids === 'all' ? await listRuns(root) : await Promise.all(ids.map(id => readRun(root, id)));
    const runs = new Map(rows.flatMap(run => (run ? [[run.id, run] as const] : [])));
    return call(
      createTransactionView(
        runs,
        events ? await eventsFor([...runs.keys()]) : [],
        getCodebase,
        new Map(),
        () => readHeldRuns(root)
      )
    );
  }
  function byRun(events: readonly WorkflowEventRow[]): Map<string, WorkflowEventRow[]> {
    const grouped = new Map<string, WorkflowEventRow[]>();
    for (const event of events) {
      const rows = grouped.get(event.workflow_run_id);
      if (rows) rows.push(event);
      else grouped.set(event.workflow_run_id, [event]);
    }
    return grouped;
  }
  /**
   * Run `call` against the locked runs and commit what it changed. Writes over every run
   * hold the store lock for the whole call, so the diff indexes events by run once, and
   * `events: false` skips reading the logs when the operation never looks at them.
   * The lock covers store reads and writes only: a terminal write passes the `artifacts`
   * it walked beforehand.
   */
  async function write<T>(
    ids: readonly string[] | 'all',
    call: (
      view: TransactionView,
      admission: ReturnType<typeof createAdmissionTransaction>
    ) => Promise<T>,
    {
      events: loadEvents = true,
      artifacts = new Map(),
    }: { events?: boolean; artifacts?: TerminalArtifacts } = {}
  ): Promise<T> {
    const reports: { run: WorkflowRun; events: WorkflowEventRow[] }[] = [];
    const result = await commit(root, ids, async runs => {
      const before = structuredClone(runs);
      const events = loadEvents ? await eventsFor([...runs.keys()]) : [];
      const prior = byRun(events);
      const priorIds = new Set(events.map(event => event.id));
      const admission = createAdmissionTransaction(
        root,
        options.listReusableCheckouts,
        options.resourceCapacity
      );
      const result = await call(
        createTransactionView(runs, events, getCodebase, artifacts, admission.heldRuns),
        admission
      );
      const next = byRun(events);
      const nextIds = new Set(events.map(event => event.id));
      const changes = [];
      for (const [id, run] of runs) {
        const runEvents = next.get(id) ?? [];
        const added = runEvents.filter(event => !priorIds.has(event.id));
        const retract = (prior.get(id) ?? [])
          .filter(event => !nextIds.has(event.id))
          .map(event => event.id);
        if (!isDeepStrictEqual(before.get(id), run) || added.length || retract.length)
          changes.push({ run, events: added, retract });
        if (added.some(event => TERMINAL_RUN_EVENT_TYPES.some(type => type === event.event_type)))
          reports.push({
            run: structuredClone(run),
            events: structuredClone(runEvents),
          });
      }
      const deleted = [...before.keys()].filter(id => !runs.has(id));
      return {
        result,
        changes: {
          runs: changes,
          deleteRuns: deleted,
          documents: {
            ...(await clearDeletedSessionReferences(deleted)),
            ...(await admission.changedDocuments()),
          },
        },
      };
    });
    for (const report of reports) {
      try {
        const usage = await foldDagResumeSnapshot(report.events, report.run.id);
        reportRunTerminalTelemetry(report.run, report.events, usage);
      } catch (err) {
        log.warn({ err, runId: report.run.id }, 'file_store.terminal_telemetry_failed');
      }
    }
    return result;
  }
  /** Walk the runs' artifacts before a terminal write takes the lock. */
  async function observed(
    runs: readonly (WorkflowRun | null)[]
  ): Promise<{ artifacts: TerminalArtifacts }> {
    return { artifacts: await observeTerminalArtifacts(runs.filter(run => run !== null)) };
  }
  const observedRun = async (id: string): Promise<{ artifacts: TerminalArtifacts }> =>
    observed([await readRun(root, id)]);
  function sessionPath(scope: { workflow_name: string; scope_key: string }): string {
    return `node-sessions/${createHash('sha256')
      .update(JSON.stringify([scope.workflow_name, scope.scope_key]))
      .digest('hex')}.json`;
  }
  async function readSessions(path: string): Promise<WorkflowNodeSession[]> {
    return z.array(workflowNodeSessionSchema).parse((await readJson(join(root, path))) ?? []);
  }
  async function clearDeletedSessionReferences(ids: string[]): Promise<Record<string, unknown>> {
    const documents: Record<string, unknown> = {};
    if (!ids.length) return documents;
    let paths: string[];
    try {
      paths = await readdir(join(root, 'node-sessions'));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return documents;
      throw error;
    }
    for (const name of paths.filter(name => name.endsWith('.json'))) {
      const path = `node-sessions/${name}`;
      const rows = await readSessions(path);
      if (!rows.some(row => row.last_run_id !== null && ids.includes(row.last_run_id))) continue;
      documents[path] = rows.map(row =>
        row.last_run_id !== null && ids.includes(row.last_run_id)
          ? { ...row, last_run_id: null }
          : row
      );
    }
    return documents;
  }
  /**
   * The runs among `due` that wait for their slot and may not take it back now: the resume
   * claim's own rule (`resumeRunHolder`). The slots are read only when a run waits, and nothing
   * is committed. When they cannot be read, none is kept: one bad record must not stop every
   * continuation, so the claim decides each run, and one that fails on that record backs off as
   * any failure does.
   */
  async function keptFromSlot(due: readonly WorkflowRun[]): Promise<ReadonlySet<string>> {
    const kept = new Set<string>();
    const waiting = due.filter(run => readCapacityWait(run.metadata) !== undefined);
    if (waiting.length === 0) return kept;
    try {
      const admission = createAdmissionTransaction(
        root,
        options.listReusableCheckouts,
        options.resourceCapacity
      );
      const runs = await listRunSnapshots(root);
      for (const { id, status, metadata } of waiting) {
        const request = await admission.request(id);
        if (status !== 'paused' || request?.status !== 'admitted') continue;
        const slot = await admission.slotRoom(request.resource, runs);
        if (resumeRunHolder(slot, { id, status, metadata })) kept.add(id);
      }
      return kept;
    } catch (error) {
      log.warn({ err: error }, 'file_store.continuation_slots_unreadable');
      return new Set();
    }
  }
  const store: IWorkflowStore = {
    ...createFileEventFeed(root),
    getCodebase,
    // The host's codebase document is validated whole, so this read has no laxer form.
    getProjectIdentity: getCodebase,
    getProjectByKey: options.getProjectByKey ?? (async () => null),
    getCodebaseEnvVars,
    listCheckoutPaths: () =>
      listCheckoutPaths(
        root,
        createAdmissionTransaction(root, options.listReusableCheckouts),
        options.listReusableCheckouts ?? (async () => [])
      ),
    createWorkflowRun: data => {
      const input = { ...data, id: data.id ?? crypto.randomUUID() };
      return write([input.id], async view => {
        if (await isRunArchived(root, input.id)) throw new Error('Duplicate run');
        return view.createWorkflowRun(input);
      });
    },
    getWorkflowRun: id => readRun(root, id),
    getWorkflowRunsByIds: ids => query([...new Set(ids)], view => view.getWorkflowRunsByIds(ids)),
    // This store holds no items, so no run belongs to one.
    getWorkflowRunItemIds: async () => [],
    getWorkflowRunForAttention: id => readRun(root, id),
    getWorkflowRunStatus: async id => (await readRun(root, id))?.status ?? null,
    claimPendingWorkflowRun: (id, path, use) =>
      write([id], async (view, admission) => {
        const run = await view.getWorkflowRun(id);
        if (!run) return null;
        // A still-pending run refused by its own state: the claimant that tried fails it with
        // the reason. Any other run is the view's compare-and-set to refuse.
        let checkout: Pick<CheckoutClaimedRun, 'checkoutShared'> = {};
        if (run.status === 'pending') {
          const moved = movedCheckoutRefusal(run, path, use);
          if (moved) throw moved;
          if (await options.isCheckoutReleased?.(run, path))
            throw new PendingClaimRefusedError(id, 'checkout_released');
          if (!(await admission.canClaim(id)))
            throw new PendingClaimRefusedError(id, 'admission_revoked');
          // This store has no install hold, items or run limit: the checkout decides.
          const { heldBy, ...claimed } = await checkoutOf(admission, run, {
            ...use,
            workingPath: path,
          });
          if (heldBy && decideStart({ checkoutHolder: heldBy.runId }))
            throw new CheckoutHeldError(id, heldBy.runId, heldBy.path, heldBy.heldByCaller);
          checkout = claimed;
        }
        const claimed = await view.claimPendingWorkflowRun(id, path);
        return claimed && { ...claimed, ...checkout };
      }),
    updateWorkflowRun: (id, updates) => write([id], view => view.updateWorkflowRun(id, updates)),
    updateWorkflowRunMetadataIfRunning: (id, metadata) =>
      write([id], view => view.updateWorkflowRunMetadataIfRunning(id, metadata)),
    updateWorkflowRunMetadataIfPending: (id, metadata) =>
      write([id], view => view.updateWorkflowRunMetadataIfPending(id, metadata)),
    claimUnownedStartForRedispatch: (id, expectedStartExecutor) =>
      write([id], view => view.claimUnownedStartForRedispatch(id, expectedStartExecutor)),
    recordPendingRunConversation: (id, conversations) =>
      write([id], view => view.recordPendingRunConversation(id, conversations)),
    updateWorkflowActivity: id => write([id], view => view.updateWorkflowActivity(id)),
    recordOwnerSeen: id => write([id], view => view.recordOwnerSeen(id)),
    recordWorkflowRunCheckoutBaseline: (id, baseline) =>
      write([id], view => view.recordWorkflowRunCheckoutBaseline(id, baseline)),
    resumeWorkflowRun: async (id, cursor, use) => {
      // Repeated waiting refusals must also commit restored historical admission membership.
      const outcome = await write([id], async (view, admission) => {
        const run = view.resumableRun(id, cursor);
        // As in the database store, every start onto a checkout reads whether it is released.
        const path = use?.workingPath;
        const refusal = movedCheckoutRefusal(run, path, use) ?? (await checkoutRefusal(run, path));
        if (refusal) throw refusal;
        const { heldBy, ...checkout } = await checkoutOf(admission, run, use);
        const blocker = await admission.resume(run, heldBy?.runId);
        if (!blocker) return { ...(await view.resumeWorkflowRun(id, cursor, use)), ...checkout };
        if (blocker.holds === 'checkout')
          throw new ResumeCheckoutHeldError(run.id, run.status, blocker.id);
        const busy = new WorkflowResourceBusyError(
          id,
          { kind: blocker.kind, id: blocker.id },
          resumeRefusal(run, cursor)
        );
        if (busy.refusal !== 'waiting') throw busy;
        view.recordCapacityWait(id);
        return busy;
      });
      if (outcome instanceof WorkflowResourceBusyError) throw outcome;
      return outcome;
    },
    releasePausedRunSlot: (id, cursor) =>
      write([id], async (view, admission) => {
        const run = await view.getWorkflowRun(id);
        if (!run || !pauseCursorMatches(run, cursor)) return { released: false };
        const released = await admission.release(id);
        if (released) view.clearCapacityWait(id);
        return { released };
      }),
    readCheckoutRefusal: id =>
      query([id], async view => {
        const run = await view.getWorkflowRun(id);
        return run ? checkoutRefusal(run) : undefined;
      }),
    recoverCancelledFanOutRun: (id, use) =>
      write([id], async (view, admission) => {
        const run = await view.getWorkflowRun(id);
        const released = run ? await checkoutRefusal(run) : undefined;
        if (released) throw released;
        // First, so a run that cannot be recovered says so; a refusal commits nothing.
        const recovered = await view.recoverCancelledFanOutRun(id);
        if (!run) return recovered;
        const { heldBy, ...checkout } = await checkoutOf(admission, run, use);
        const held = decideStart({ checkoutHolder: heldBy?.runId });
        if (held) throw new ResumeCheckoutHeldError(run.id, run.status, held.id);
        return { ...recovered, ...checkout };
      }),
    pauseWorkflowRunForWait: (id, wait, pause) =>
      write([id], view => view.pauseWorkflowRunForWait(id, wait, pause)),
    releaseRunForUnreadableSource: (id, release, beforePublish) =>
      write([id], view => view.releaseRunForUnreadableSource(id, release, beforePublish)),
    requestOperatorPause: (id, requested) =>
      write([id], view => view.requestOperatorPause(id, requested)),
    requestRunStop: (id, requested) => write([id], view => view.requestRunStop(id, requested)),
    pauseWorkflowRunForOperator: (id, claimId) =>
      write([id], view => view.pauseWorkflowRunForOperator(id, claimId)),
    clearWorkflowWaitContext: (id, wait, completion) =>
      write([id], view => view.clearWorkflowWaitContext(id, wait, completion)),
    completeWorkflowRun: async (id, completion, metadata, result) =>
      write(
        [id],
        view => view.completeWorkflowRun(id, completion, metadata, result),
        await observedRun(id)
      ),
    failWorkflowRun: async (id, error, options) =>
      write([id], view => view.failWorkflowRun(id, error, options), await observedRun(id)),
    cancelWorkflowRun: async (id, event, options) =>
      write([id], view => view.cancelWorkflowRun(id, event, options), await observedRun(id)),
    cancelFanOutRun: async (id, reason, options) =>
      write([id], view => view.cancelFanOutRun(id, reason, options), await observedRun(id)),
    listResumableRunsForConversation: id =>
      query('all', view => view.listResumableRunsForConversation(id)),
    cancelResumableRunsForConversation: async (id, assertMayCancel, usage) =>
      write(
        'all',
        view => view.cancelResumableRunsForConversation(id, assertMayCancel, usage),
        await observed(await store.listResumableRunsForConversation(id))
      ),
    claimWriteback: id => write([id], view => view.claimWriteback(id)),
    releaseWritebackClaim: async id => {
      try {
        await write([id], view => view.releaseWritebackClaim(id));
      } catch (err) {
        log.warn({ err, runId: id }, 'file_store.writeback_release_failed');
      }
    },
    setToolCallAttention: async (id, streamId, calls) => {
      const changed = await write([id], view => view.setToolCallAttention(id, streamId, calls));
      if (changed)
        getWorkflowEventEmitter().emit({
          type: 'run_attention_changed',
          runId: id,
          streamId,
          hasAttention: calls.length > 0,
        });
      return changed;
    },
    createWorkflowEvent: async input => {
      try {
        await store.persistWorkflowEvent(input);
      } catch (err) {
        log.error(
          { err, runId: input.workflow_run_id, eventType: input.event_type },
          'file_store.event_dropped'
        );
      }
    },
    persistWorkflowEvent: input =>
      write([input.workflow_run_id], view => view.persistWorkflowEvent(input)),
    persistWorkflowEventIfRunning: (input, options) =>
      write([input.workflow_run_id], view => view.persistWorkflowEventIfRunning(input, options)),
    listWorkflowEvents: (id, options) =>
      query([id], view => view.listWorkflowEvents(id, options), true),
    listEventsForRuns: (ids, types, options) =>
      query(ids, view => view.listEventsForRuns(ids, types, options), true),
    listMetricRecords: () => query('all', view => view.listMetricRecords(), true),
    listAttentionWaitStarts: () => query('all', view => view.listAttentionWaitStarts(), true),
    listWorkflowNoticeRows: () => query('all', view => view.listWorkflowNoticeRows(), true),
    getDagResumeSnapshot: id => query([id], view => view.getDagResumeSnapshot(id), true),
    listUsageHistories: (ids, types) =>
      query(ids, view => view.listUsageHistories(ids, types), true),
    listProviderEvents: (id, queryOptions) =>
      query([id], view => view.listProviderEvents(id, queryOptions), true),
    findChildRuns: id => query('all', view => view.findChildRuns(id)),
    getRunAncestry: id => query('all', view => view.getRunAncestry(id)),
    findWorkflowRunsByIdPrefix: (prefix, codebase) =>
      query('all', view => view.findWorkflowRunsByIdPrefix(prefix, codebase)),
    findAdoptingRuns: id => query('all', view => view.findAdoptingRuns(id)),
    findOpenWorkRuns: options => query('all', view => view.findOpenWorkRuns(options)),
    getItemRuns: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItem: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    listItemRulings: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemRuling: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    withdrawItemRuling: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    // An end belongs to an item: none holds here, and none can be recorded.
    getHoldingItemEnd: async () => null,
    recordItemEnd: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    listItemsInWindow: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItemMerge: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemMerge: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItemLanding: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemLanding: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItemRunConfig: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemRunConfigs: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    listProjectItems: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItemChange: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemChange: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemTitle: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    getItemPriority: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    setItemPriority: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    withdrawItemPriority: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    listItemLinks: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    recordItemLink: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    withdrawItemLink: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    // An ask belongs to an item, and this store holds none, so it holds no asks: the
    // readers see an empty set rather than a failure that would break every queue read.
    listOpenItemAsks: async () => [],
    listItemAsks: async () => [],
    getItemAsk: async () => null,
    answerItemAsk: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    withdrawItemAsk: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    // This store keeps no claims: a claim write is refused, so none is ever held and every
    // answer passes as it does for a lone operator.
    listAttentionClaims: async () => new Map(),
    claimAttentionItem: async () => {
      throw new FileStoreUnsupportedError('attention claims');
    },
    releaseAttentionClaim: async () => {
      throw new FileStoreUnsupportedError('attention claims');
    },
    // A wait belongs to an item too: none are open, and none can be withdrawn.
    listOpenItemWaits: async () => [],
    withdrawItemWaits: async () => ({ kind: 'not_found' }),
    // A scoped read opens only the named runs' files, so it costs what the scope does.
    listStoppedItemRuns: async scope =>
      scope?.runs.length === 0
        ? []
        : query(scope?.runs ?? 'all', view => view.listStoppedItemRuns(scope)),
    // Nothing observes an item in a store that holds none.
    listRunFailures: async () => [],
    listWorkflowRuns: async options => {
      const result = await query('all', view => view.listWorkflowRuns(options));
      // Reads receipt documents only, not the bindings and requests `getStartReceipt` inspects.
      const admission = createAdmissionTransaction(root);
      result.runs = await Promise.all(
        result.runs.map(async run => {
          const events = await eventsFor([run.id]);
          const active = new Set<string>();
          const queued = new Map<string, string>();
          for (const event of events) {
            const type = NODE_STATE_EVENT_TYPES.find(type => type === event.event_type);
            if (type) foldActiveNodeIds(active, event.step_name, type);
            foldQueuedNodes(queued, event.step_name, event.event_type, event.data);
          }
          // The receipt stays the one owner of why a start happened; this only reads it.
          const origin = readResourceStartOrigin(run.metadata);
          const receipt = origin ? await admission.receipt(origin.receiptId) : null;
          return {
            ...run,
            start_origin: origin
              ? { bindingId: origin.bindingId, cause: receipt ? startCause(receipt) : null }
              : null,
            active_nodes: [...active],
            queued_nodes: queuedNodesOf(queued, active),
          };
        })
      );
      return result;
    },
    listDueWorkflowContinuations: async (now, limit = 25) => {
      const due = await query('all', view => view.listDueWorkflowContinuations(now));
      const kept = await keptFromSlot(due);
      return due.filter(run => !kept.has(run.id)).slice(0, limit);
    },
    deferWorkflowContinuation: (id, retry, cursor) =>
      write([id], view => view.deferWorkflowContinuation(id, retry, cursor)),
    answerAttentionWait: (id, answered) =>
      write([id], view => view.answerAttentionWait(id, answered)),
    expireAttentionWait: (id, pauseId, now) =>
      write([id], view => view.expireAttentionWait(id, pauseId, now)),
    labelAttentionWait: (id, labelWrite) =>
      write([id], view => view.labelAttentionWait(id, labelWrite)),
    listAttentionQueueRows: () => query('all', view => view.listAttentionQueueRows()),
    listEndedRuns: ended => query('all', view => view.listEndedRuns(ended)),
    listUnfinishedRuns: () => query('all', view => view.listUnfinishedRuns()),
    signalWorkflowWait: (id, wait, payload) =>
      write([id], view => view.signalWorkflowWait(id, wait, payload)),
    // Cleanup archives logs without hydrating current-state events.
    deleteOldWorkflowRuns: days =>
      write('all', view => view.deleteOldWorkflowRuns(days), { events: false }),
    listOldWorkflowRuns: days => query('all', view => view.listOldWorkflowRuns(days)),
    listRunFilesRetention: days => query('all', view => view.listRunFilesRetention(days)),
    retireRunFiles: (ids, days) =>
      write('all', view => view.retireRunFiles(ids, days), { events: false }),
    countRunEventsPastRetention: fileStoreEventRetention,
    deleteRunEventsPastRetention: fileStoreEventRetention,
    listWorkflowNodeSessions: async scope => {
      await recoverBeforeRead(root);
      return readSessions(sessionPath(scope));
    },
    upsertWorkflowNodeSession: input =>
      commit(root, [], async () => {
        const path = sessionPath(input);
        const rows = await readSessions(path);
        const prior = rows.find(
          row => row.node_id === input.node_id && row.provider === input.provider
        );
        const next = {
          ...input,
          created_at: prior?.created_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        return {
          result: undefined,
          changes: { documents: { [path]: [...rows.filter(row => row !== prior), next] } },
        };
      }),
    deleteWorkflowNodeSessions: filter =>
      commit(root, [], async () => {
        let paths: string[];
        try {
          paths = await readdir(join(root, 'node-sessions'));
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') paths = [];
          else throw error;
        }
        let deleted = 0;
        const documents: Record<string, unknown> = {};
        for (const name of paths.filter(name => name.endsWith('.json'))) {
          const path = `node-sessions/${name}`;
          const rows = await readSessions(path);
          const kept = rows.filter(
            row =>
              !(
                row.workflow_name === filter.workflow_name &&
                (filter.scope_key === undefined || row.scope_key === filter.scope_key) &&
                (filter.node_id === undefined || row.node_id === filter.node_id)
              )
          );
          if (kept.length !== rows.length) {
            deleted += rows.length - kept.length;
            documents[path] = kept;
          }
        }
        return { result: { deleted }, changes: { documents } };
      }),
    listWorkflowRunNodeSessions: async id => {
      await recoverBeforeRead(root);
      return z
        .array(workflowRunNodeSessionSchema)
        .parse((await readJson(join(runPath(root, id), 'node-sessions.json'))) ?? []);
    },
    upsertWorkflowRunNodeSession: input =>
      commit(root, [input.workflow_run_id], async runs => {
        if (!runs.has(input.workflow_run_id)) throw new Error('Run missing');
        const path = `runs/${input.workflow_run_id}/node-sessions.json`;
        const rows = z
          .array(workflowRunNodeSessionSchema)
          .parse((await readJson(join(root, path))) ?? []);
        const prior = rows.find(row => row.node_id === input.node_id);
        const next = {
          ...input,
          created_at: prior?.created_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        return {
          result: undefined,
          changes: { documents: { [path]: [...rows.filter(row => row !== prior), next] } },
        };
      }),
    ...createFileAdmissionStore(root, options.listReusableCheckouts, options.resourceCapacity),
    ...createFileStateDocumentStore(root),
  };
  return store;
}
