import { WORKFLOW_NOTICE_LIMITS } from '@archon/workflows/workflow-notice';
import { createInMemoryStateDocumentStore } from './state-document-store';
import { createInMemoryResourceStartStore } from './resource-start-store';
import { resumeRefusal } from '@archon/workflows/resource-start-store';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isPathInside } from '@archon/paths';
import {
  WorkflowEventCursorError,
  WorkflowResourceBusyError,
  pauseCursorMatches,
  type IWorkflowStore,
  type WorkflowEventCursor,
  type WorkflowNodeSession,
  type WorkflowRunNodeSession,
} from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import { workflowStoreDouble } from '@archon/workflows/test-utils';
import {
  createTransactionView,
  isConversationResetTarget,
  TERMINAL_RUN_EVENT_TYPES,
  type TransactionView,
} from '@archon/workflows/file-store';
import {
  observeTerminalArtifacts,
  type TerminalArtifacts,
} from '@archon/workflows/terminal-record';
import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import type { User } from '@archon/core/schemas/user';
import type { Codebase } from '@archon/core/schemas/codebase';
import { defaultCwdKey, isSameDefaultCwd } from '@archon/core/utils/codebase-path';

const unsupported = async (): Promise<never> => {
  throw new Error('Unsupported test-store operation');
};

export function createInMemoryWorkflowHostStore(): IWorkflowHostStore {
  const codebases = new Map<string, Codebase>();
  const users = new Map<string, User>();
  const identities = new Map<string, string>();
  return {
    codebases: {
      getCodebase: async id => codebases.get(id) ?? null,
      listCodebases: async () => [...codebases.values()],
      listCodebaseClaims: async () => [...codebases.values()],
      findCodebaseByDefaultCwd: async cwd =>
        [...codebases.values()].find(row => isSameDefaultCwd(row.default_cwd, cwd)) ?? null,
      findCodebaseByPathPrefix: async cwd =>
        [...codebases.values()]
          .filter(row =>
            isPathInside(defaultCwdKey(row.default_cwd), defaultCwdKey(cwd), {
              includeRoot: true,
              lexical: true,
            })
          )
          .sort((a, b) => resolve(b.default_cwd).length - resolve(a.default_cwd).length)[0] ?? null,
      findCodebaseByName: async name =>
        [...codebases.values()].find(row => row.name === name) ?? null,
      findCodebaseByRepoUrl: async url =>
        [...codebases.values()].find(row => row.repository_url === url) ?? null,
      removeUnregisteredCheckout: unsupported,
      createCodebase: async (
        input
      ): ReturnType<IWorkflowHostStore['codebases']['createCodebase']> => {
        const row: Codebase = {
          id: randomUUID(),
          name: input.name,
          default_cwd: input.default_cwd,
          repository_url: input.repository_url ?? null,
          default_branch: input.default_branch ?? null,
          ai_assistant_type: input.ai_assistant_type ?? null,
          kind: input.kind ?? 'repo',
          commands: {},
          created_at: new Date(),
          updated_at: new Date(),
        };
        codebases.set(row.id, row);
        return structuredClone(row);
      },
      updateCodebase: async (
        target,
        input
      ): ReturnType<IWorkflowHostStore['codebases']['updateCodebase']> => {
        Object.assign(codebases.get(target.id) ?? {}, input);
      },
      getCodebaseCommands: async id => structuredClone(codebases.get(id)?.commands ?? {}),
      updateCodebaseCommands: async (
        id,
        commands
      ): ReturnType<IWorkflowHostStore['codebases']['updateCodebaseCommands']> => {
        const row = codebases.get(id);
        if (!row) throw new Error('Codebase missing');
        row.commands = structuredClone(commands);
      },
    },
    users: {
      getUserById: async id => structuredClone(users.get(id) ?? null),
      findOrCreateUserByPlatformIdentity: async (
        platform,
        id,
        displayName
      ): ReturnType<IWorkflowHostStore['users']['findOrCreateUserByPlatformIdentity']> => {
        const key = JSON.stringify([platform, id]);
        const existing = identities.get(key);
        if (existing) {
          const user = users.get(existing);
          if (!user) throw new Error('Identity names a missing user');
          return structuredClone(user);
        }
        const user: User = {
          id: randomUUID(),
          display_name: displayName ?? null,
          email: null,
          role: 'member',
          created_at: new Date(),
          updated_at: new Date(),
        };
        identities.set(key, user.id);
        users.set(user.id, user);
        return structuredClone(user);
      },
    },
    conversations: { getConversationById: unsupported, updateConversation: unsupported },
    messages: { addMessage: unsupported },
    isolation: {
      getById: unsupported,
      create: unsupported,
      updateStatus: unsupported,
      withWorktreeRegistration: unsupported,
      markWorktreeDestroyed: unsupported,
      updateMetadata: unsupported,
      countActiveByCodebase: unsupported,
      findActiveByWorkflow: unsupported,
      listByCodebase: async () => [],
      listActive: async () => [],
      findLatestByCodebaseAndWorkingPath: async () => null,
    },
  };
}

type InMemoryWorkflowStore = IWorkflowStore &
  Pick<WorkflowStoreHarness, 'backdate' | 'seedPersistedWait' | 'setResourceCapacity'>;

/**
 * The file store's transaction view over in-memory maps. Every operation runs on a copy and
 * replaces the state only when it succeeds, so a throwing CAS writes nothing, as in the file
 * store. One queue serializes them, standing in for the file-store lock.
 */
export function createInMemoryWorkflowStore(
  records: IWorkflowHostStore,
  onTerminal: (id: string) => void = () => undefined
): InMemoryWorkflowStore {
  let runs = new Map<string, WorkflowRun>();
  let events: WorkflowEventRow[] = [];
  let eventOrder = 0;
  const feed: { cursor: WorkflowEventCursor; event: WorkflowEventRow }[] = [];
  const cursor = (order: number): WorkflowEventCursor => `memory:${order}` as WorkflowEventCursor;
  const sessions = new Map<string, WorkflowNodeSession>();
  const runSessions = new Map<string, WorkflowRunNodeSession>();
  const getCodebase: IWorkflowStore['getCodebase'] = id => records.codebases.getCodebase(id);
  const clearDeletedRunSessions = (nextRuns: Map<string, WorkflowRun>): void => {
    for (const id of runs.keys()) {
      if (nextRuns.has(id)) continue;
      for (const [key, session] of runSessions)
        if (session.workflow_run_id === id) runSessions.delete(key);
      for (const session of sessions.values())
        if (session.last_run_id === id) session.last_run_id = null;
    }
  };
  // Unqueued: admission calls it from inside its own queued operation.
  const apply = async <T>(
    call: (view: TransactionView) => Promise<T>,
    artifacts: TerminalArtifacts = new Map()
  ): Promise<T> => {
    const nextRuns = structuredClone(runs);
    const nextEvents = structuredClone(events);
    const result = await call(createTransactionView(nextRuns, nextEvents, getCodebase, artifacts));
    const priorIds = new Set(events.map(event => event.id));
    clearDeletedRunSessions(nextRuns);
    for (const event of nextEvents) {
      if (!priorIds.has(event.id))
        feed.push({ cursor: cursor(++eventOrder), event: structuredClone(event) });
    }
    runs = nextRuns;
    events = nextEvents;
    for (const event of nextEvents)
      if (
        !priorIds.has(event.id) &&
        TERMINAL_RUN_EVENT_TYPES.some(type => type === event.event_type)
      )
        onTerminal(event.workflow_run_id);
    return result;
  };
  let queue: Promise<void> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
  const write = <T>(call: (view: TransactionView) => Promise<T>): Promise<T> =>
    serialize(() => apply(call));
  // Terminal writes record the manifests walked beforehand, as the file store's do.
  const terminalWrite = <T>(
    targets: (run: WorkflowRun) => boolean,
    call: (view: TransactionView) => Promise<T>
  ): Promise<T> =>
    serialize(async () =>
      apply(call, await observeTerminalArtifacts([...runs.values()].filter(targets)))
    );
  const admission = createInMemoryResourceStartStore(
    input => apply(view => view.createWorkflowRun(input)),
    async id => structuredClone(runs.get(id) ?? null),
    () => [...runs.values()],
    async () =>
      (await records.isolation.listActive())
        .filter(row => row.workflow_type === 'task')
        .map(row => ({
          codebaseId: row.codebase_id,
          branch: row.workflow_id,
          workingPath: row.working_path,
        })),
    notice =>
      apply(async view => {
        const prior =
          (await view.listEventsForRuns([notice.runId], ['workflow_notice'])).get(notice.runId) ??
          [];
        if (prior.length >= WORKFLOW_NOTICE_LIMITS.perRun) return;
        await view.persistWorkflowEvent({
          workflow_run_id: notice.runId,
          event_type: 'workflow_notice',
          data: notice.data,
        });
      })
  );
  const admit =
    <Args extends unknown[], Result>(
      operation: (...args: Args) => Promise<Result>
    ): ((...args: Args) => Promise<Result>) =>
    (...args) =>
      serialize(() => operation(...args));
  return workflowStoreDouble<InMemoryWorkflowStore>({
    ...createInMemoryStateDocumentStore(id => runs.get(id)?.status ?? null),
    admitResourceStart: admit(admission.admitResourceStart.bind(admission)),
    admitPendingRun: admit(admission.admitPendingRun.bind(admission)),
    pendingRunSlotFull: admit(admission.pendingRunSlotFull.bind(admission)),
    drainResourceStarts: admit(admission.drainResourceStarts.bind(admission)),
    hasStartReceiptForDelivery: admit(admission.hasStartReceiptForDelivery.bind(admission)),
    acceptStartReceipt: admit(admission.acceptStartReceipt.bind(admission)),
    getStartReceipt: admit(admission.getStartReceipt.bind(admission)),
    listStartReceipts: admit(admission.listStartReceipts.bind(admission)),
    listPendingStartBindings: admit(admission.listPendingStartBindings.bind(admission)),
    getResourceStartRequest: admit(admission.getResourceStartRequest.bind(admission)),
    listSkippedItemStarts: admit(admission.listSkippedItemStarts.bind(admission)),
    readItemStartLimits: admit(admission.readItemStartLimits.bind(admission)),
    getInstallHold: admit(admission.getInstallHold.bind(admission)),
    getRunLimit: admit(admission.getRunLimit.bind(admission)),
    setInstallHold: admit(admission.setInstallHold.bind(admission)),
    liftInstallHold: admit(admission.liftInstallHold.bind(admission)),
    listHeldStarts: admit(admission.listHeldStarts.bind(admission)),
    listHeldItemStarts: admit(admission.listHeldItemStarts.bind(admission)),
    listItemStarts: admit(admission.listItemStarts.bind(admission)),
    listPreparingStarts: admit(admission.listPreparingStarts.bind(admission)),
    listRefusedStarts: admit(admission.listRefusedStarts.bind(admission)),
    listQueuedResourceStartsForHost: admit(
      admission.listQueuedResourceStartsForHost.bind(admission)
    ),
    listQueuedItemStarts: admit(admission.listQueuedItemStarts.bind(admission)),
    withdrawQueuedResourceStart: admit(admission.withdrawQueuedResourceStart.bind(admission)),
    listUnreadableQueuedStarts: admit(admission.listUnreadableQueuedStarts.bind(admission)),
    claimStartBindingPreparation: admit(admission.claimStartBindingPreparation.bind(admission)),
    completeStartBindingPreparation: admit(
      admission.completeStartBindingPreparation.bind(admission)
    ),
    failStartBindingPreparation: admit(admission.failStartBindingPreparation.bind(admission)),
    resetStartBindingPreparation: admit(admission.resetStartBindingPreparation.bind(admission)),
    replaceStartBindingIntent: admit(admission.replaceStartBindingIntent.bind(admission)),
    returnQueuedStartToPreparation: admit(admission.returnQueuedStartToPreparation.bind(admission)),
    setResourceCapacity: admit(admission.setResourceCapacity.bind(admission)),
    backdate: (id, dates) =>
      serialize(async () => {
        const run = runs.get(id);
        if (!run) throw new Error(`Run missing: ${id}`);
        Object.assign(run, structuredClone(dates));
      }),
    seedPersistedWait: (id, wait) =>
      serialize(async () => {
        const run = runs.get(id);
        if (!run) throw new Error(`Run missing: ${id}`);
        run.metadata.wait = structuredClone(wait);
      }),
    getCodebase,
    getCodebaseEnvVars: async () => ({}),
    createWorkflowRun: input => write(view => view.createWorkflowRun(input)),
    getWorkflowRun: id => write(view => view.getWorkflowRun(id)),
    getWorkflowRunsByIds: ids => write(view => view.getWorkflowRunsByIds(ids)),
    getWorkflowRunForAttention: id => write(view => view.getWorkflowRunForAttention(id)),
    getWorkflowRunStatus: id => write(view => view.getWorkflowRunStatus(id)),
    claimPendingWorkflowRun: (id, path) => write(view => view.claimPendingWorkflowRun(id, path)),
    updateWorkflowRun: (id, updates) => write(view => view.updateWorkflowRun(id, updates)),
    updateWorkflowRunMetadataIfRunning: (id, metadata) =>
      write(view => view.updateWorkflowRunMetadataIfRunning(id, metadata)),
    updateWorkflowRunMetadataIfPending: (id, metadata) =>
      write(view => view.updateWorkflowRunMetadataIfPending(id, metadata)),
    updateWorkflowActivity: id => write(view => view.updateWorkflowActivity(id)),
    recordWorkflowRunCheckoutBaseline: (id, baseline) =>
      write(view => view.recordWorkflowRunCheckoutBaseline(id, baseline)),
    resumeWorkflowRun: async (id, cursor) => {
      // A paused run's first refusal commits its capacity wait, so it is thrown after the write.
      const outcome = await write(async view => {
        const run = view.resumableRun(id, cursor);
        const blocker = await admission.resume(run);
        if (!blocker) return view.resumeWorkflowRun(id, cursor);
        const busy = new WorkflowResourceBusyError(id, blocker, resumeRefusal(run, cursor));
        if (busy.refusal !== 'waiting') throw busy;
        if (run.status === 'failed') {
          admission.queueResume(run, blocker);
          view.pauseAsQueuedResume(id);
        } else view.recordCapacityWait(id);
        return busy;
      });
      if (outcome instanceof WorkflowResourceBusyError) throw outcome;
      return outcome;
    },
    releasePausedRunSlot: (id, cursor) =>
      write(async view => {
        const run = await view.getWorkflowRun(id);
        if (!run || !pauseCursorMatches(run, cursor)) return { released: false };
        const released = await admission.release(id);
        if (released) view.clearCapacityWait(id);
        return { released };
      }),
    recoverCancelledFanOutRun: id => write(view => view.recoverCancelledFanOutRun(id)),
    pauseWorkflowRun: (id, approval, extra, event) =>
      write(view => view.pauseWorkflowRun(id, approval, extra, event)),
    pauseWorkflowRunForWait: (id, wait, pause) =>
      write(view => view.pauseWorkflowRunForWait(id, wait, pause)),
    releaseRunForUnreadableSource: (id, release, beforePublish) =>
      write(view => view.releaseRunForUnreadableSource(id, release, beforePublish)),
    requestOperatorPause: (id, requested) =>
      write(view => view.requestOperatorPause(id, requested)),
    pauseWorkflowRunForOperator: (id, claimId) =>
      write(view => view.pauseWorkflowRunForOperator(id, claimId)),
    clearWorkflowWaitContext: (id, wait, completion) =>
      write(view => view.clearWorkflowWaitContext(id, wait, completion)),
    resolveApprovalGate: (id, metadata, gateEvents, expected) =>
      write(view => view.resolveApprovalGate(id, metadata, gateEvents, expected)),
    resolveAndCancelApprovalGate: (id, gateEvents, cancellation, expected) =>
      terminalWrite(
        run => run.id === id,
        view => view.resolveAndCancelApprovalGate(id, gateEvents, cancellation, expected)
      ),
    completeWorkflowRun: (id, completion, metadata, result) =>
      terminalWrite(
        run => run.id === id,
        view => view.completeWorkflowRun(id, completion, metadata, result)
      ),
    failWorkflowRun: (id, error, options) =>
      terminalWrite(
        run => run.id === id,
        view => view.failWorkflowRun(id, error, options)
      ),
    cancelWorkflowRun: (id, details, options) =>
      terminalWrite(
        run => run.id === id,
        async view => {
          const result = await view.cancelWorkflowRun(id, details, options);
          if (result.cancelled) admission.withdrawQueuedRunRequest(id);
          return result;
        }
      ),
    cancelFanOutRun: (id, reason) =>
      terminalWrite(
        run => run.id === id,
        view => view.cancelFanOutRun(id, reason)
      ),
    cancelResumableRunsForConversation: (id, assertMayCancel) =>
      terminalWrite(
        run => isConversationResetTarget(run, id),
        async view => {
          const cancelled = await view.cancelResumableRunsForConversation(id, assertMayCancel);
          for (const run of cancelled) admission.withdrawQueuedRunRequest(run.id);
          return cancelled;
        }
      ),
    claimWriteback: id => write(view => view.claimWriteback(id)),
    releaseWritebackClaim: id => write(view => view.releaseWritebackClaim(id)),
    setToolCallAttention: (id, streamId, calls) =>
      write(view => view.setToolCallAttention(id, streamId, calls)),
    // The port forbids throwing here; a missing run drops the observability event.
    createWorkflowEvent: input =>
      write(view => view.createWorkflowEvent(input)).catch(() => undefined),
    persistWorkflowEvent: input => write(view => view.persistWorkflowEvent(input)),
    persistWorkflowEventIfRunning: (input, options) =>
      write(view => view.persistWorkflowEventIfRunning(input, options)),
    getWorkflowEventHead: () => serialize(async () => cursor(eventOrder)),
    readWorkflowEventsAfter: (after, { limit, eventTypes }) =>
      serialize(async () => {
        if (!/^memory:(0|[1-9][0-9]*)$/.test(after)) throw new WorkflowEventCursorError();
        const order = Number(after.slice(7));
        if (!Number.isSafeInteger(order) || order > eventOrder)
          throw new WorkflowEventCursorError();
        if (!Number.isSafeInteger(limit) || limit <= 0)
          throw new RangeError('limit must be a positive integer');
        const scanned = feed.slice(order, order + limit);
        return {
          events: structuredClone(
            scanned.filter(
              ({ event }) =>
                eventTypes === undefined || eventTypes.some(type => type === event.event_type)
            )
          ),
          next: scanned.at(-1)?.cursor ?? after,
        };
      }),
    listWorkflowEvents: (id, options) => write(view => view.listWorkflowEvents(id, options)),
    listEventsForRuns: (ids, types, options) =>
      write(view => view.listEventsForRuns(ids, types, options)),
    listMetricRecords: () => write(view => view.listMetricRecords()),
    listAttentionWaitStarts: () => write(view => view.listAttentionWaitStarts()),
    listWorkflowNoticeRows: () => write(view => view.listWorkflowNoticeRows()),
    getDagResumeSnapshot: id => write(view => view.getDagResumeSnapshot(id)),
    listProviderEvents: (id, query) => write(view => view.listProviderEvents(id, query)),
    findChildRuns: id => write(view => view.findChildRuns(id)),
    getRunAncestry: id => write(view => view.getRunAncestry(id)),
    getActiveWorkflowRunByPath: (path, self) =>
      write(view => view.getActiveWorkflowRunByPath(path, self)),
    findWorkflowRunsByIdPrefix: (prefix, codebase) =>
      write(view => view.findWorkflowRunsByIdPrefix(prefix, codebase)),
    findAdoptingRuns: id => write(view => view.findAdoptingRuns(id)),
    findOpenWorkRuns: options => write(view => view.findOpenWorkRuns(options)),
    listOpenItemAsks: async () => [],
    listItemAsks: async () => [],
    getItemAsk: async () => null,
    listOpenItemWaits: async () => [],
    listStoppedItemRuns: () => write(view => view.listStoppedItemRuns()),
    listWorkflowRuns: options => write(view => view.listWorkflowRuns(options)),
    listDueWorkflowContinuations: (now, limit) =>
      write(view => view.listDueWorkflowContinuations(now, limit)),
    deferWorkflowContinuation: (id, retry, cursor) =>
      write(view => view.deferWorkflowContinuation(id, retry, cursor)),
    answerAttentionWait: (id, answered) => write(view => view.answerAttentionWait(id, answered)),
    labelAttentionWait: (id, labelWrite) => write(view => view.labelAttentionWait(id, labelWrite)),
    listAttentionQueueRows: () => write(view => view.listAttentionQueueRows()),
    listUnfinishedRuns: () => write(view => view.listUnfinishedRuns()),
    signalWorkflowWait: (id, wait, payload) =>
      write(view => view.signalWorkflowWait(id, wait, payload)),
    deleteOldWorkflowRuns: days => write(view => view.deleteOldWorkflowRuns(days)),
    listRunFilesRetention: days => write(view => view.listRunFilesRetention(days)),
    retireRunFiles: (ids, days) => write(view => view.retireRunFiles(ids, days)),
    countRunEventsPastRetention: async () => ({ kind: 'append_only' }),
    deleteRunEventsPastRetention: async () => ({ kind: 'append_only' }),
    listWorkflowNodeSessions: async scope =>
      structuredClone(
        [...sessions.values()].filter(
          session =>
            session.workflow_name === scope.workflow_name && session.scope_key === scope.scope_key
        )
      ),
    listWorkflowRunNodeSessions: async id =>
      structuredClone(
        [...runSessions.values()]
          .filter(session => session.workflow_run_id === id)
          .sort((a, b) => a.node_id.localeCompare(b.node_id))
      ),
    upsertWorkflowRunNodeSession: input =>
      serialize(async () => {
        const key = JSON.stringify([input.workflow_run_id, input.node_id]);
        const prior = runSessions.get(key);
        runSessions.set(key, {
          ...input,
          created_at: prior?.created_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }),
    upsertWorkflowNodeSession: input =>
      serialize(async () => {
        const key = JSON.stringify([
          input.workflow_name,
          input.node_id,
          input.scope_key,
          input.provider,
        ]);
        const prior = sessions.get(key);
        sessions.set(key, {
          ...input,
          created_at: prior?.created_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }),
    deleteWorkflowNodeSessions: filter =>
      serialize(async () => {
        let deleted = 0;
        for (const [key, session] of sessions)
          if (
            session.workflow_name === filter.workflow_name &&
            (filter.scope_key === undefined || session.scope_key === filter.scope_key) &&
            (filter.node_id === undefined || session.node_id === filter.node_id)
          ) {
            sessions.delete(key);
            deleted++;
          }
        return { deleted };
      }),
  });
}
