import type { ItemStart } from '@archon/workflows/schemas/item-role';
import { createRunResourceRelease } from '../services/cleanup/run-verification-images';
/**
 * WorkflowStore adapter — bridges @archon/core DB modules to the
 * IWorkflowStore trait defined in @archon/workflows.
 */
import { createSqlStateDocumentStore } from '../db/state-documents';
import { getDatabase } from '../db/connection';
import { providerRegistry } from '@archon/providers';
import type { StoredCredentialKind } from '@archon/provider-contract';
import {
  WorkflowEventCursorError,
  type WorkflowEventCursor,
  type WorkflowEventPage,
  type IWorkflowStore,
  type WorkflowStoreKind,
} from '@archon/workflows/store';
import type { WorkflowConfig, WorkflowDeps } from '@archon/workflows/deps';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { existsSync } from 'node:fs';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type {
  HeldItemStart,
  PreparingStart,
  RefusedStart,
} from '@archon/workflows/resource-start-store';
import * as refusedStartsDb from '../db/refused-starts';
import type { MergedConfig } from '../config/config-types';
import * as itemsDb from '../db/items';
import * as itemLinksDb from '../db/item-links';
import * as itemRulingsDb from '../db/item-rulings';
import * as itemEndsDb from '../db/item-ends';
import * as itemMergesDb from '../db/item-merges';
import * as itemLandingsDb from '../db/item-landings';
import * as itemPrioritiesDb from '../db/item-priorities';
import * as itemAsksDb from '../db/item-asks';
import * as itemWaitsDb from '../db/item-waits';
import * as itemStopsDb from '../db/item-stops';
import * as workflowDb from '../db/workflows';
import { listUnfinishedRuns } from '../db/unfinished-runs';
import * as resourceStarts from '../db/resource-starts';
import { acceptStartReceipt } from '../db/start-receipt-writes';
import { createWakeMapping } from './wake-start';
import { updateWorkflowRunMetadataIfPending } from '../db/workflow-run-writes';
import * as installHold from '../db/install-hold';
import { queuedItemStarts } from '../db/item-step';
import { isOutcomeUnknownRun } from '@archon/workflows/unknown-outcome';
import { toHydratedTimestamp } from '../db/timestamps';
import * as workflowEventDb from '../db/workflow-events';
import { listMetricRecords } from '../db/workflow-metrics';
import {
  listAttentionWaitStarts,
  listAttentionOutcomeEvents,
  listWorkflowNoticeRows,
} from '../db/attention-wait-starts';
import { listDerivedAttentionFacts } from '../db/derived-attention';
import * as workflowNodeSessionDb from '../db/workflow-node-sessions';
import {
  listWorkflowRunNodeSessions,
  upsertWorkflowRunNodeSession,
} from '../db/workflow-run-node-sessions';
import * as codebaseDb from '../db/codebases';
import type { Codebase } from '../schemas/codebase';
import * as isolationEnvironmentsDb from '../db/isolation-environments';
import type { IIsolationStore } from '@archon/isolation';
import * as envVarDb from '../db/env-vars';
import { getAgentProvider } from '../services/provider-admission';
import type { WorktreeOwnershipReaders } from '../services/cleanup/run-worktree';
import { loadConfig as loadMergedConfig } from '../config/config-loader';
import { createLogger } from '@archon/paths';
import {
  createRunEndedPreflight,
  createRunEndedStarts,
  getTriggersPath,
  launchProjectKey,
  readStartFiles,
  type RunEndedStartsDependencies,
} from './run-ended';
import type { DerivedAttentionLinkedBinding } from '@archon/workflows/derived-attention-items';
import {
  createAsksCheckout,
  createAsksSettledPreflight,
  createAsksSettledStarts,
} from './asks-settled';
import { createEndedCheckout } from './ended-checkout';
import { heldStartReads } from './held-item-starts';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '../services/codebase-checkout-resolver';
import type { IGitHubAppAuthProvider } from '../github-auth/types';
import { createGitHubAppAuthProvider } from '../github-auth/auth';
import { installGitHubCliShim } from '../github-auth/gh-shim-install';
import { loadGitHubAppConfig, isPerUserGitHubEnabled } from '../github-auth/config';
import { getDecryptedAccessToken, getUserGithubAuthor } from '../db/user-github-token-store';
import { isPerUserProviderKeysEnabled } from '../credentials/config';
import { join } from 'node:path';
import {
  deliverCredential,
  buildPiAuthJson,
  PI_AUTH_JSON_RELATIVE_PATH,
  PI_AUTH_PATH_ENV,
} from '../credentials/delivery';
import {
  listUserProviderKeys,
  getDecryptedProviderCredential,
  getStoredCredentialStatus,
} from '../db/user-provider-key-store';
import { normalizeCredentialVendor } from '@archon/providers';
import { StoredCredentialDeliveryError } from '@archon/workflows/run-preflight';

function hydrateWorkflowEventRow(row: WorkflowEventRow): WorkflowEventRow {
  return { ...row, created_at: toHydratedTimestamp(row.created_at).toISOString() };
}

function sqlCursor(order: string | number): WorkflowEventCursor {
  return `sql:${String(order)}` as WorkflowEventCursor;
}
function sqlCursorOrder(cursor: WorkflowEventCursor): string {
  if (!/^sql:(0|[1-9][0-9]*)$/.test(cursor)) throw new WorkflowEventCursorError();
  const order = cursor.slice(4);
  if (BigInt(order) > 9223372036854775807n) throw new WorkflowEventCursorError();
  return order;
}

async function requiredCredentialRows(
  userId: string,
  vendors: readonly string[]
): Promise<{ vendor: string; provider: string; kind: StoredCredentialKind }[]> {
  const rows = await listUserProviderKeys(userId);
  return vendors.flatMap(vendor => {
    const row =
      rows.find(r => r.provider === vendor) ??
      rows.find(r => normalizeCredentialVendor(r.provider) === vendor);
    return row ? [{ vendor, provider: row.provider, kind: row.kind }] : [];
  });
}

import { getUserAiPrefs, type UserAiPrefs } from '../db/user-ai-prefs-store';
import { sealWorkflowRunConfig, unsealWorkflowRunConfig } from '../config/run-config';

// Compile-time assertion: MergedConfig must remain a structural subtype of WorkflowConfig.
// If MergedConfig drifts from WorkflowConfig, this line becomes a type error.
const assertConfigCompat: WorkflowConfig = {} as MergedConfig;
void assertConfigCompat;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.store-adapter');
  return cachedLog;
}

// The supported OAuth deliveries use access/refresh tokens, while OpenAI also
// writes its OIDC token. Other raw fields are public provider metadata.
const OAUTH_SECRET_FIELDS = ['access', 'refresh', 'id_token'] as const;

function collectOAuthCredentialValues(
  rawCreds: Record<string, unknown>,
  values: Set<string>
): void {
  for (const field of OAUTH_SECRET_FIELDS) {
    const value = rawCreds[field];
    if (typeof value === 'string' && value.length > 0) values.add(value);
  }
}

const launchProjectKeyOf = launchProjectKey(cwd => registeredProjectKeyForPath(cwd, codebaseDb));
const launchProjectOf = (cwd: string) => registeredProjectForPath(cwd, codebaseDb);

// Every held-start read, so the bulk one and one item's agree on the project (`heldStartReads`).
const heldStarts = heldStartReads({
  listHeldStarts: () => installHold.listHeldStarts(),
  projectKeyOf: launchProjectKeyOf,
});

/** The held binding starts on item `itemId`: those naming its key whose checkout is in its project. */
async function listHeldItemStarts(itemId: string): Promise<HeldItemStart[]> {
  const item = await itemsDb.getItem(itemId);
  if (!item) return [];
  return (await heldStarts.naming(item.key))
    .filter(start => start.projectKey === item.projectKey)
    .map(({ projectKey: _project, itemKey: _key, ...start }) => start);
}

/**
 * Every start on item `itemId` that has no run yet (`ItemStart`): its queued requests, and
 * its unprepared bindings, those naming its key whose checkout is in its project, matched as
 * `listHeldItemStarts` matches them. The one reader of an item's starts for the end rule,
 * `workflow end` and the stop rule.
 */
async function listItemStarts(itemId: string): Promise<ItemStart[]> {
  const item = await itemsDb.getItem(itemId);
  if (!item) return [];
  const db = getDatabase();
  const starts: ItemStart[] = await queuedItemStarts(db.query.bind(db), itemId);
  for (const { cwd, ...start } of await installHold.listUnpreparedStarts(item.key)) {
    if (cwd === null || (await launchProjectKeyOf(cwd)) !== item.projectKey) continue;
    starts.push({ phase: 'unprepared', ...start, role: 'unprepared' });
  }
  return starts;
}

/**
 * The runs that stopped their item (`itemStopsDb.listStoppedItemRuns`), less those a start
 * they caused still holds back: a start on the run's own item, caused by its end, its settled
 * asks or one of its nodes, that has no run yet and is not an observer (`ItemStart`). Once
 * that start's run exists, the store's step rule decides. A run whose outcome is unknown is
 * never held back: only resuming or abandoning it closes its entry.
 */
async function listStoppedItemRuns(): ReturnType<IWorkflowStore['listStoppedItemRuns']> {
  const candidates = await itemStopsDb.listStoppedItemRuns();
  const startsOn = new Map<string, Promise<ItemStart[]>>();
  const stopped: Awaited<ReturnType<IWorkflowStore['listStoppedItemRuns']>> = [];
  for (const run of candidates) {
    if ('type' in run || run.item_id === null || isOutcomeUnknownRun(run)) {
      stopped.push(run);
      continue;
    }
    let read = startsOn.get(run.item_id);
    if (read === undefined) {
      read = listItemStarts(run.item_id);
      startsOn.set(run.item_id, read);
    }
    const heldBack = (await read).some(
      start =>
        start.role !== 'observer' &&
        start.cause !== null &&
        start.cause.kind !== 'receipt' &&
        start.cause.runId === run.id
    );
    if (!heldBack) stopped.push(run);
  }
  return stopped;
}

/**
 * The bindings a process is preparing, each placed in the project its checkout is registered
 * as and on its item when that exists. A checkout that no longer resolves has no project.
 */
async function listPreparingStarts(): Promise<PreparingStart[]> {
  const starts: PreparingStart[] = [];
  for (const { cwd, itemKey, ...start } of await installHold.listPreparingBindings()) {
    const codebase = await bindingProject(cwd);
    const item =
      codebase === null || itemKey === null
        ? null
        : await itemsDb.findItem(projectKeyForCodebase(codebase, codebase.default_cwd), itemKey);
    starts.push({ ...start, itemKey, codebase, item });
  }
  return starts;
}

/** The project a binding's checkout is registered as; one that fails to resolve has none. */
async function bindingProject(cwd: string | null): Promise<Codebase | null> {
  if (cwd === null || !existsSync(cwd)) return null;
  try {
    return await launchProjectOf(cwd);
  } catch (error) {
    // The start is still listed, with no project; the failure is in the log.
    getLog().warn({ err: error as Error, cwd }, 'binding_start.project_unresolved');
    return null;
  }
}

/**
 * The refused starts no run caused, each placed in its project and on its item when those
 * resolve, less those whose item has had a step since: the item moved on.
 */
async function listRefusedStarts(): Promise<RefusedStart[]> {
  const starts: RefusedStart[] = [];
  for (const { cwd, ...start } of await refusedStartsDb.listStoredRefusedStarts()) {
    const codebase = await bindingProject(cwd);
    const item =
      codebase === null
        ? null
        : await itemsDb.findItem(
            projectKeyForCodebase(codebase, codebase.default_cwd),
            start.itemKey
          );
    if (item !== null && (await refusedStartsDb.itemRanSince(item.id, start))) continue;
    starts.push({ ...start, codebase, item });
  }
  return starts;
}

/** Where trigger files with `on` are read from and how a binding is placed in a project. */
function onBindingDeps(
  getItem: IWorkflowStore['getItem']
): Omit<RunEndedStartsDependencies, 'endedCheckout' | 'listItemAsks' | 'now'> {
  return {
    triggersDirectory: getTriggersPath,
    getItem,
    projectKeyOf: launchProjectKeyOf,
  };
}

/** One configured `on.runEnded.linked` binding, or null when it names no usable target. */
async function configuredLinkedBinding(
  entry: unknown
): Promise<DerivedAttentionLinkedBinding | null> {
  if (typeof entry !== 'object' || entry === null || !('binding' in entry)) return null;
  const binding = (entry as { binding?: unknown }).binding;
  if (typeof binding !== 'object' || binding === null || !('runEnded' in binding)) return null;
  const trigger = binding as {
    runEnded: { linked?: unknown; workflowName: string; outcome: string };
    launch: { cwd: string; workflowName: string; inputs?: Record<string, unknown> };
    file: string;
  };
  const { runEnded } = trigger;
  const linked = runEnded.linked as
    | { kind: 'part_of' | 'depends_on' | 'duplicate_of'; holder: 'from' | 'to' }
    | undefined;
  if (linked === undefined) return null;
  if (linked.kind !== 'part_of' && linked.kind !== 'depends_on') return null;
  let projectKey: string | null = null;
  try {
    projectKey = await launchProjectKeyOf(trigger.launch.cwd);
  } catch (err) {
    getLog().warn(
      { err: err as Error, file: trigger.file },
      'derived_attention.trigger_project_unresolved'
    );
    return null;
  }
  if (projectKey === null) return null;
  return {
    projectKey,
    sourceWorkflow: runEnded.workflowName,
    outcome: runEnded.outcome,
    linkKind: linked.kind,
    holder: linked.holder,
    targetWorkflow: trigger.launch.workflowName,
    suppliesInputs: Object.keys(trigger.launch.inputs ?? {}).length > 0,
  };
}

/** Read configured `on.runEnded.linked` trigger bindings so derived ready items resolve workflows cleanly. */
async function readConfiguredLinkedBindings(): Promise<DerivedAttentionLinkedBinding[]> {
  try {
    const startFiles = await readStartFiles(getTriggersPath());
    for (const err of startFiles.unread) {
      getLog().warn({ err }, 'derived_attention.trigger_file_unreadable');
    }
    const bindings: DerivedAttentionLinkedBinding[] = [];
    for (const entries of startFiles.byStart.values()) {
      for (const entry of entries) {
        const binding = await configuredLinkedBinding(entry);
        if (binding !== null) bindings.push(binding);
      }
    }
    return bindings;
  } catch (err) {
    getLog().warn({ err: err as Error }, 'derived_attention.triggers_unreadable');
    return [];
  }
}

export function createWorkflowStore(): IWorkflowStore {
  // A wake binding's carried inputs are checked against the waiting run's own definitions.
  const wakes = createWakeMapping({ loadConfig: loadMergedConfig, providers: providerRegistry });
  // The close that settles a set writes the starts its asks-settled bindings cause.
  const asksSettledStarts = createAsksSettledStarts({
    ...onBindingDeps(itemsDb.getItem),
    getItemAsk: itemAsksDb.getItemAsk,
  });
  return {
    ...createSqlStateDocumentStore(getDatabase),
    setToolCallAttention: workflowDb.setToolCallAttention,
    getInstallHold: installHold.getInstallHold,
    setInstallHold: installHold.setInstallHold,
    liftInstallHold: installHold.liftInstallHold,
    listHeldStarts: installHold.listHeldStarts,
    listHeldItemStarts,
    listAllHeldItemStarts: heldStarts.all,
    listItemStarts,
    listPreparingStarts,
    listRefusedStarts,
    getRunLimit: installHold.getRunLimit,
    admitResourceStart: resourceStarts.admitResourceStart,
    admitPendingRun: resourceStarts.admitPendingRun,
    drainResourceStarts: resourceStarts.drainResourceStarts,
    hasStartReceiptForDelivery: resourceStarts.hasStartReceiptForDelivery,
    acceptStartReceipt: input => acceptStartReceipt(input, launchProjectKeyOf, wakes),
    getStartReceipt: resourceStarts.getStartReceipt,
    listStartReceipts: resourceStarts.listStartReceipts,
    listPendingStartBindings: resourceStarts.listPendingStartBindings,
    getResourceStartRequest: resourceStarts.getResourceStartRequest,
    listSkippedItemStarts: resourceStarts.listSkippedItemStarts,
    listQueuedResourceStartsForHost: resourceStarts.listQueuedResourceStartsForHost,
    listQueuedItemStarts: resourceStarts.listQueuedItemStarts,
    readItemStartLimits: resourceStarts.readItemStartLimits,
    withdrawQueuedResourceStart: resourceStarts.withdrawQueuedResourceStart,
    listUnreadableQueuedStarts: resourceStarts.listUnreadableQueuedStarts,
    claimStartBindingPreparation: resourceStarts.claimStartBindingPreparation,
    completeStartBindingPreparation: resourceStarts.completeStartBindingPreparation,
    failStartBindingPreparation: resourceStarts.failStartBindingPreparation,
    resetStartBindingPreparation: resourceStarts.resetStartBindingPreparation,
    replaceStartBindingIntent: resourceStarts.replaceStartBindingIntent,
    returnQueuedStartToPreparation: resourceStarts.returnQueuedStartToPreparation,
    resolveApprovalGate: workflowDb.resolveApprovalGate,
    resolveAndCancelApprovalGate: workflowDb.resolveAndCancelApprovalGate,
    cancelResumableRunsForConversation: workflowDb.cancelResumableRunsForConversation,
    deleteWorkflowNodeSessions: workflowNodeSessionDb.deleteWorkflowNodeSessions,
    listWorkflowRuns: workflowDb.listDashboardRuns,
    findOpenWorkRuns: workflowDb.findOpenWorkRuns,
    getItemRuns: itemsDb.getItemRuns,
    getItem: itemsDb.getItem,
    listItemRulings: itemRulingsDb.listItemRulings,
    recordItemRuling: itemRulingsDb.recordItemRuling,
    withdrawItemRuling: itemRulingsDb.withdrawItemRuling,
    getHoldingItemEnd: itemEndsDb.getHoldingItemEnd,
    recordItemEnd: itemEndsDb.recordItemEnd,
    listItemsInWindow: itemsDb.listItemsInWindow,
    getItemMerge: itemMergesDb.getItemMerge,
    recordItemMerge: itemMergesDb.recordItemMerge,
    getItemLanding: itemLandingsDb.getItemLanding,
    recordItemLanding: itemLandingsDb.recordItemLanding,
    recordItemTitle: itemsDb.recordItemTitle,
    getItemPriority: itemPrioritiesDb.getItemPriority,
    setItemPriority: itemPrioritiesDb.setItemPriority,
    clearItemPriority: itemPrioritiesDb.clearItemPriority,
    listItemLinks: itemLinksDb.listItemLinks,
    recordItemLink: itemLinksDb.recordItemLink,
    endItemLink: itemLinksDb.endItemLink,
    listOpenItemAsks: itemAsksDb.listOpenItemAsks,
    listAnsweredItemAsks: itemAsksDb.listAnsweredItemAsks,
    listItemAsks: itemAsksDb.listItemAsks,
    getItemAsk: itemAsksDb.getItemAsk,
    answerItemAsk: async input =>
      itemAsksDb.answerItemAsk(input, await asksSettledStarts(input.askId)),
    withdrawItemAsk: async input =>
      itemAsksDb.withdrawItemAsk(input, await asksSettledStarts(input.askId)),
    listOpenItemWaits: itemWaitsDb.listOpenItemWaits,
    withdrawItemWaits: itemWaitsDb.withdrawItemWaits,
    listDerivedAttentionFacts: () =>
      listDerivedAttentionFacts({ readLinkedBindings: readConfiguredLinkedBindings }),
    listStoppedItemRuns,
    listUnfinishedRuns,
    findAdoptingRuns: workflowDb.findAdoptingRuns,
    deleteOldWorkflowRuns: workflowDb.deleteOldWorkflowRuns,
    getWorkflowEventHead: async () => sqlCursor(await workflowEventDb.getWorkflowEventHead()),
    readWorkflowEventsAfter: async (after, { limit, eventTypes }): Promise<WorkflowEventPage> => {
      const order = sqlCursorOrder(after);
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new RangeError('limit must be a positive integer');
      const rows = await workflowEventDb.readWorkflowEventsAfter(order, limit);
      // A returned row proves the cursor is behind the head; only an empty page can hide
      // a cursor this install never issued (another database, a restored backup).
      if (rows.length === 0 && BigInt(order) > BigInt(await workflowEventDb.getWorkflowEventHead()))
        throw new WorkflowEventCursorError();
      const deliveries = rows.map(event => {
        if (event.event_order == null) throw new Error('Feed row has no event order');
        return { cursor: sqlCursor(event.event_order), event: hydrateWorkflowEventRow(event) };
      });
      return {
        events: deliveries.filter(
          ({ event }) =>
            eventTypes === undefined || eventTypes.some(type => type === event.event_type)
        ),
        next: deliveries.at(-1)?.cursor ?? after,
      };
    },
    listWorkflowEvents: async (...args) =>
      (await workflowEventDb.listWorkflowEvents(...args)).map(hydrateWorkflowEventRow),
    listEventsForRuns: async (...args) =>
      new Map(
        [...(await workflowEventDb.listEventsForRuns(...args))].map(([id, rows]) => [
          id,
          rows.map(hydrateWorkflowEventRow),
        ])
      ),
    listMetricRecords,
    findWorkflowRunsByIdPrefix: workflowDb.findWorkflowRunsByIdPrefix,
    createWorkflowRun: workflowDb.createWorkflowRun,
    claimPendingWorkflowRun: workflowDb.claimPendingWorkflowRun,
    recordWorkflowRunCheckoutBaseline: workflowDb.recordWorkflowRunCheckoutBaseline,
    getWorkflowRun: workflowDb.getWorkflowRun,
    getWorkflowRunsByIds: workflowDb.getWorkflowRunsByIds,
    getWorkflowRunForAttention: workflowDb.getWorkflowRunForAttention,
    findChildRuns: workflowDb.findChildRuns,
    getRunAncestry: workflowDb.getRunAncestry,
    getActiveWorkflowRunByPath: workflowDb.getActiveWorkflowRunByPath,
    listDueWorkflowContinuations: (now, limit = 25) =>
      workflowDb.listDueWorkflowContinuations(now, limit),
    deferWorkflowContinuation: workflowDb.deferWorkflowContinuation,
    releaseRunForUnreadableSource: workflowDb.releaseRunForUnreadableSource,
    pauseWorkflowRunForOperator: workflowDb.pauseWorkflowRunForOperator,
    requestOperatorPause: workflowDb.requestOperatorPause,
    answerAttentionWait: workflowDb.answerAttentionWait,
    labelAttentionWait: workflowDb.labelAttentionWait,
    listAttentionQueueRows: () => workflowDb.listAttentionQueueRows(),
    listAttentionWaitStarts,
    listWorkflowNoticeRows,
    listAttentionOutcomeEvents,
    signalWorkflowWait: workflowDb.signalWorkflowWait,
    resumeWorkflowRun: workflowDb.resumeWorkflowRun,
    releasePausedRunSlot: workflowDb.releasePausedRunSlot,
    recoverCancelledFanOutRun: workflowDb.recoverCancelledFanOutRun,
    updateWorkflowRun: workflowDb.updateWorkflowRun,
    updateWorkflowRunMetadataIfRunning: workflowDb.updateWorkflowRunMetadataIfRunning,
    updateWorkflowRunMetadataIfPending,
    updateWorkflowActivity: workflowDb.updateWorkflowActivity,
    getWorkflowRunStatus: workflowDb.getWorkflowRunStatus,
    completeWorkflowRun: workflowDb.completeWorkflowRun,
    failWorkflowRun: workflowDb.failWorkflowRun,
    pauseWorkflowRun: workflowDb.pauseWorkflowRun,
    pauseWorkflowRunForWait: workflowDb.pauseWorkflowRunForWait,
    clearWorkflowWaitContext: workflowDb.clearWorkflowWaitContext,
    claimWriteback: workflowDb.claimWriteback,
    releaseWritebackClaim: workflowDb.releaseWritebackClaim,
    cancelWorkflowRun: workflowDb.cancelWorkflowRun,
    cancelFanOutRun: workflowDb.cancelFanOutRun,
    createWorkflowEvent: async (data): Promise<void> => {
      try {
        await workflowEventDb.createWorkflowEvent(data);
      } catch (err) {
        // Belt-and-suspenders: workflowEventDb.createWorkflowEvent already catches internally,
        // but this wrapper guarantees the IWorkflowStore non-throwing contract at the boundary.
        getLog().error(
          { err: err as Error, eventType: data.event_type, runId: data.workflow_run_id },
          'workflow_event_create_unexpected_throw'
        );
      }
    },
    persistWorkflowEvent: workflowEventDb.persistWorkflowEvent,
    persistWorkflowEventIfRunning: workflowEventDb.persistWorkflowEventIfRunning,
    getDagResumeSnapshot: workflowEventDb.getDagResumeSnapshot,
    listProviderEvents: workflowEventDb.listProviderEvents,
    getCodebase: codebaseDb.getCodebase,
    getCodebaseEnvVars: envVarDb.getCodebaseEnvVars,
    listWorkflowNodeSessions: workflowNodeSessionDb.listWorkflowNodeSessions,
    upsertWorkflowNodeSession: workflowNodeSessionDb.upsertWorkflowNodeSession,
    listWorkflowRunNodeSessions,
    upsertWorkflowRunNodeSession,
  };
}

/** One provider cache per process, shared by workflow execution and server adapters. */
let registeredGitHubAppAuthProvider: IGitHubAppAuthProvider | null = null;

export function registerGitHubAppAuthProvider(provider: IGitHubAppAuthProvider | null): void {
  registeredGitHubAppAuthProvider = provider;
}

export function initializeWorkflowGitHubAppAuth(
  env: NodeJS.ProcessEnv = process.env
): IGitHubAppAuthProvider | null {
  if (registeredGitHubAppAuthProvider) return registeredGitHubAppAuthProvider;
  const config = loadGitHubAppConfig(env);
  if (!config) return null;
  const provider = createGitHubAppAuthProvider(config);
  registerGitHubAppAuthProvider(provider);
  return provider;
}

export interface CompletedRunWorktreeTools {
  cleanup: typeof import('../services/cleanup/run-worktree');
  store: IIsolationStore;
  readers: WorktreeOwnershipReaders;
}

/**
 * Wire a host's completed-run worktree release. A failed load is reported as a
 * `check_failed` retention like any other failed check: it runs before the assessment's
 * own catch, and `assess` must not throw.
 */
export function completedRunWorktreeDeps(
  load: () => Promise<CompletedRunWorktreeTools>
): NonNullable<WorkflowDeps['completedRunWorktree']> {
  return {
    assess: async run => {
      let tools: CompletedRunWorktreeTools;
      try {
        tools = await load();
      } catch (err) {
        getLog().warn({ err, workflowRunId: run.id }, 'completed_worktree_load_failed');
        return { disposition: 'retained', reason: 'check_failed', detail: (err as Error).message };
      }
      return tools.cleanup.assessCompletedRunWorktree(run, tools.store, tools.readers);
    },
    release: async run => {
      const { cleanup, store, readers } = await load();
      await cleanup.releaseCompletedRunWorktree(run, store, readers);
    },
  };
}

// Lazy for the same reason as the SQL host's abandon release: the run worktree cleanup
// loads the isolation provider.
const sqlCompletedRunWorktree = completedRunWorktreeDeps(async () => {
  const [cleanup, isolationDb] = await Promise.all([
    import('../services/cleanup/run-worktree'),
    import('../db/isolation-environments'),
  ]);
  return {
    cleanup,
    store: isolationDb.createIsolationStore(),
    readers: {
      getCodebase: codebaseDb.getCodebase,
      getLiveRunOwningEnv: isolationDb.getLiveRunOwningEnv,
    },
  };
});

/**
 * Create the canonical WorkflowDeps for the workflow engine.
 * Single construction point — avoids duplicating the wiring across callers.
 */
export function createWorkflowDeps(
  store: IWorkflowStore = createWorkflowStore(),
  credentialStore: WorkflowStoreKind = 'database'
): Omit<WorkflowDeps, 'loadConfig'> & {
  loadConfig: typeof loadMergedConfig;
} {
  const provider = registeredGitHubAppAuthProvider;
  const onBindings = {
    ...onBindingDeps(id => store.getItem(id)),
    loadConfig: loadMergedConfig,
    providers: providerRegistry,
    projectOf: launchProjectOf,
  };
  const runEndedPreflight = createRunEndedPreflight(onBindings);
  const asksSettledPreflight = createAsksSettledPreflight(onBindings);
  // Only the SQL store records items, so only its runs reach this.
  const endedCheckout = createEndedCheckout({
    findEnvironmentByPath: isolationEnvironmentsDb.findLatestByCodebaseAndWorkingPath,
  });
  return {
    store,
    credentialStore,
    runEndedStarts: createRunEndedStarts({
      ...onBindings,
      endedCheckout,
      listItemAsks: id => store.listItemAsks(id),
    }),
    asksCheckout: createAsksCheckout({
      ...onBindings,
      endedCheckout,
      getRun: id => store.getWorkflowRun(id),
    }),
    // A run is refused before it starts for a broken binding its end or its asks could fire.
    checkRunEndedBindings: async run => {
      await runEndedPreflight(run);
      await asksSettledPreflight(run);
    },
    releaseRunResources: createRunResourceRelease(store),
    providers: providerRegistry,
    getAgentProvider,
    loadConfig: loadMergedConfig,
    sealRunConfig: sealWorkflowRunConfig,
    unsealRunConfig: unsealWorkflowRunConfig,
    // App mode: resolve fresh installation tokens for subprocess env. PAT mode:
    // undefined → engine falls back to env inheritance, preserving legacy
    // behaviour for solo installs.
    githubApp: provider
      ? {
          resolveInstallationToken: (owner, repo): Promise<string> =>
            provider.getInstallationToken(owner, repo),
          installCliShim: installGitHubCliShim,
        }
      : undefined,
    // Per-user token policy (PR-C): when per-user mode is on, route a run's
    // gh/git through the originating user's personal token (decrypted, refreshed
    // on read), or scrub the org/bot token when they haven't connected.
    ...(credentialStore === 'database'
      ? {
          completedRunWorktree: sqlCompletedRunWorktree,
          isPerUserGitHubEnabled: () => isPerUserGitHubEnabled(),
          getUserGithubAuthor,
          getUserGithubToken: async (userId: string): Promise<string | undefined> => {
            try {
              return (await getDecryptedAccessToken(userId)) ?? undefined;
            } catch (err) {
              getLog().warn(
                { err: err as Error, userId },
                'workflow_deps.user_token_resolve_failed'
              );
              return undefined;
            }
          },
          // Deliver only this graph's vendors. A failed connected credential must not
          // disappear and allow the provider to use another account.
          // Exact decrypted values travel
          // beside that bag only so the workflow subprocess boundary can scrub echoed
          // file-delivered credentials without knowing provider-specific file shapes.
          isPerUserProviderKeysEnabled: () => isPerUserProviderKeysEnabled(),
          getUserProviderCredential: async (userId, vendor) => {
            const [row] = await requiredCredentialRows(userId, [vendor]);
            return row
              ? { kind: row.kind, getStatus: () => getStoredCredentialStatus(userId, row.provider) }
              : undefined;
          },
          getUserProviderEnv: async (
            userId: string,
            artifactsDir: string,
            vendors: readonly string[],
            connectedVendors: readonly string[]
          ): Promise<{
            env: Record<string, string>;
            files: { path: string; contents: string }[];
            protectedValues: string[];
          }> => {
            const rows = await requiredCredentialRows(userId, vendors);
            for (const vendor of connectedVendors) {
              if (!rows.some(row => row.vendor === vendor)) {
                throw new StoredCredentialDeliveryError(vendor, {
                  state: 'not_connected',
                  source: 'archon',
                });
              }
            }
            const creds = [];
            for (const { vendor, provider } of rows) {
              const stored = await getDecryptedProviderCredential(userId, provider);
              if (stored.state === 'usable') creds.push({ provider, cred: stored.credential });
              else throw new StoredCredentialDeliveryError(vendor, stored);
            }
            const env: Record<string, string> = {};
            const files: { path: string; contents: string }[] = [];
            const protectedValues = new Set<string>();
            for (const { provider, cred } of creds) {
              Object.assign(env, deliverCredential(provider, cred).env);
              if (cred.kind === 'api_key') {
                protectedValues.add(cred.apiKey);
              } else {
                protectedValues.add(cred.oauthApiKey);
                collectOAuthCredentialValues(cred.rawCreds, protectedValues);
              }
            }
            // Aggregate Pi auth.json (the keys + subscriptions Pi consumes) so a `pi` node
            // consumes them via AuthStorage(authPath) without moving Pi's home. Needs
            // a real artifactsDir (file delivery); the chat path is env-only.
            if (artifactsDir) {
              const piAuthJson = buildPiAuthJson(creds);
              if (piAuthJson) {
                const piAuthPath = join(artifactsDir, PI_AUTH_JSON_RELATIVE_PATH);
                files.push({ path: piAuthPath, contents: piAuthJson });
                env[PI_AUTH_PATH_ENV] = piAuthPath;
              }
            }
            return { env, files, protectedValues: [...protectedValues] };
          },
          // Per-user AI prefs (Phase 3): personal tiers/aliases/default-provider,
          // folded into buildAiProfile as the highest-precedence layer. Non-throwing —
          // a DB failure means the run falls back to install-wide config.
          getUserAiPrefs: async (userId: string): Promise<UserAiPrefs> => {
            try {
              return await getUserAiPrefs(userId);
            } catch (err) {
              getLog().warn(
                { err: err as Error, userId },
                'workflow_deps.user_ai_prefs_resolve_failed'
              );
              return {};
            }
          },
        }
      : // Files hold no stored credentials; providers authenticate through native configuration.
        { isPerUserProviderKeysEnabled: () => isPerUserProviderKeysEnabled() }),
  };
}
