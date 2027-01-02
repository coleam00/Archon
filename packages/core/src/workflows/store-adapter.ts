import { tellOperator } from '@archon/paths/operator-warning';
import { listCheckoutPaths } from '../db/isolation-env-users';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import { createRunFailedStarts } from './run-failed';
import { createLimitUsedUpStarts } from './limit-used-up';
import { createRunEndRelease } from '../services/cleanup/run-end-release';
/**
 * WorkflowStore adapter — bridges @archon/core DB modules to the
 * IWorkflowStore trait defined in @archon/workflows.
 */
import { createSqlStateDocumentStore } from '../db/state-documents';
// Through the namespace, so a test's mock of the module need not list every export.
import * as connection from '../db/connection';
import type { IDatabase } from '../db/adapters/types';
import { createAttentionSequenceWatcher } from '../db/attention-sequence';
import { nextAttentionDeadline } from '../db/attention-deadlines';
import { holdAttentionObserver } from '../services/attention-observer';
import type { AttentionSignal } from '@archon/workflows/store';
import { providerRegistry } from '@archon/providers';
import { readRecordedRunDefaults } from '@archon/providers/recorded-config';
import {
  WorkflowEventCursorError,
  type WorkflowEventCursor,
  type WorkflowEventPage,
  type IWorkflowStore,
  type WorkflowStoreKind,
} from '@archon/workflows/store';
import type { WorkflowConfig, WorkflowDeps } from '@archon/workflows/deps';
import { existsSync } from 'node:fs';
import { projectKeyForCodebase, storageKeyToRecord } from '@archon/paths/archon-paths';
import type {
  HeldItemStart,
  PreparingStart,
  RefusedStart,
  StartWithoutRun,
} from '@archon/workflows/resource-start-store';
import * as refusedStartsDb from '../db/refused-starts';
import { createStartWithdrawals } from '../db/withdrawn-starts';
import type { MergedConfig } from '../config/config-types';
import * as itemsDb from '../db/items';
import { sqlHoldStore } from '../db/hold-store';
import * as itemLinksDb from '../db/item-links';
import * as itemRulingsDb from '../db/item-rulings';
import * as itemEndsDb from '../db/item-ends';
import * as itemMergesDb from '../db/item-merges';
import * as itemLandingsDb from '../db/item-landings';
import * as itemRunConfigsDb from '../db/item-run-configs';
import * as itemChangesDb from '../db/item-changes';
import * as itemPrioritiesDb from '../db/item-priorities';
import * as itemAsksDb from '../db/item-asks';
import * as attentionClaimsDb from '../db/attention-claims';
import { readAttentionRule, saveAttentionRule } from '../db/attention-rules';
import * as itemWaitsDb from '../db/item-waits';
import * as workflowDb from '../db/workflows';
import {
  countDeletedRunEvents,
  countRunEventsPastRetention,
  deleteOrphanedArchivedEvents,
  deleteRunEventsPastRetention,
  listOldWorkflowRuns,
  listRunFilesRetention,
  recordOwnerSeen,
  recordPendingRunConversation,
  retireRunFiles,
  updateWorkflowRunMetadataIfPending,
} from '../db/workflow-run-writes';
import {
  countRuns,
  listEndedRuns,
  listOpenRunCandidates,
  listRuns,
} from '../db/workflow-run-lists';
import { listUnfinishedRuns } from '../db/unfinished-runs';
import * as resourceStarts from '../db/resource-starts';
import { answeredBy } from '../db/replaced-starts';
import { searchStarts } from '../db/run-search';
import { listStoredStartsWithoutRun } from '../db/starts-without-run';
import { pendingRunSlotFull } from '../db/resource-slots';
import {
  acceptStartReceipt,
  countItemStartReceipts,
  recordAnswerOwed,
  type StartProject,
} from '../db/start-receipt-writes';
import { completeHandOff } from '../db/handoff-completion';
import { createWakeMapping } from './wake-start';
import { canBeShared, getWorkflowRunItemIds } from '../db/workflow-run-reads';
import { readCheckoutRefusal } from '../db/workflow-run-resume';
import { expireAttentionWait } from '../db/workflow-run-waits';
import * as installHold from '../db/install-hold';
import { queuedItemStarts } from '../db/item-step';
import * as workflowEventDb from '../db/workflow-events';
import { listMetricRecords } from '../db/workflow-metrics';
import { listWaitStarts, listWorkflowNoticeRows } from '../db/install-event-rows';
import * as workflowNodeSessionDb from '../db/workflow-node-sessions';
import {
  listWorkflowRunNodeSessions,
  upsertWorkflowRunNodeSession,
} from '../db/workflow-run-node-sessions';
import { getProjectByKey, getProjectIdentity } from '../db/codebase-project-key';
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
  createRunEndedStarts,
  getTriggersPath,
  launchProjectKey,
  type RunEndedStartsDependencies,
} from './run-ended';
import { createAsksCheckout, createAsksSettledStarts } from './asks-settled';
import { recordedRunInputs, workflowOfRun } from './rebuild-reads';
import { createEndedCheckout, createEndedOffBranch } from './ended-checkout';
import { heldStartProjectKey, heldStartReads } from './held-item-starts';
import { startProject } from './start-project';
import type { StoredProjectIdentity } from '@archon/workflows/project-ref';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { readItemAnswers } from './item-answers';
import { listRunFailures, listStoppedItemRuns } from './listed-stops';
import { readFailureCarrier } from '../db/item-failures';
import { runsUnderRepair } from '../db/run-repairs';
import {
  oncePerCheckout,
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '../services/codebase-checkout-resolver';
import { registeredGitHubAppAuth } from '../github-auth/process-app';
import { installGitHubCliShim } from '../github-auth/gh-shim-install';
import { isPerUserGitHubEnabled } from '../github-auth/config';
import { installCredentialHelperScript } from '../github-auth/credential-helper-install';
import { getDecryptedAccessToken, getUserGithubAuthor } from '../db/user-github-token-store';
import { deliverRunCredentials, selectRunCredential } from '../credentials/run-credentials';
import { listRunModels } from '../services/provider-models';

function sqlCursor(order: string | number): WorkflowEventCursor {
  return `sql:${String(order)}` as WorkflowEventCursor;
}
function sqlCursorOrder(cursor: WorkflowEventCursor): string {
  if (!/^sql:(0|[1-9][0-9]*)$/.test(cursor)) throw new WorkflowEventCursorError();
  const order = cursor.slice(4);
  if (BigInt(order) > 9223372036854775807n) throw new WorkflowEventCursorError();
  return order;
}

import { requireUserAiPrefs } from '../db/user-ai-prefs-store';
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

const launchProjectKeyOf = launchProjectKey(cwd => registeredProjectKeyForPath(cwd, codebaseDb));
const launchProjectOf = (cwd: string) => registeredProjectForPath(cwd, codebaseDb);

/** The project recorded with a start, by its id; null once it is no longer registered. */
const registeredProjectKey = async (codebaseId: string): Promise<string | null> => {
  const project = await getProjectIdentity(codebaseId);
  return project && storageKeyToRecord(project);
};

/** The key of each start's project (`startProject`), for one read that places many. */
const startProjectKeys = () =>
  startProject(oncePerCheckout(registeredProjectKey), oncePerCheckout(launchProjectKeyOf));

// Every held-start read, so the bulk one and one item's agree on the project (`heldStartReads`).
const heldStarts = heldStartReads({
  listWaiting: itemKey => installHold.listWaitingBindings({ itemKey }),
  projectKeys: startProjectKeys,
});

/** The held binding starts on item `itemId`: those naming its key in its project. */
async function listHeldItemStarts(itemId: string): Promise<HeldItemStart[]> {
  const item = await itemsDb.getItem(itemId);
  if (!item) return [];
  return (await heldStarts.naming(item.key))
    .filter(start => start.projectKey === item.projectKey)
    .map(({ projectKey: _project, itemKey: _key, ...start }) => start);
}

/**
 * Every start on item `itemId` that has no run yet (`ItemStart`): its queued requests, and
 * its unprepared bindings, those naming its key in its project, matched as
 * `listHeldItemStarts` matches them. The one reader of an item's starts for the stop rule and
 * the starts a ruling does not reach (`unreachedBy`).
 *
 * Unprepared bindings are read before queued requests: a start moves forward from
 * unprepared to queued to run, each move in one transaction, so a start that moves forward
 * between the two reads is still seen in its later state. Read the other way, a binding
 * queued between them is in neither. One move goes back: a queued start whose trigger file
 * changed returns to pending (`returnQueuedStartToPreparation`). Landing between the two
 * reads, it is in neither for that read, and seen as unprepared on the next.
 */
async function listItemStarts(itemId: string): Promise<ItemStart[]> {
  const item = await itemsDb.getItem(itemId);
  if (!item) return [];
  const unprepared = await installHold.listUnpreparedStarts(item.key);
  const db = connection.getDatabase();
  const starts: ItemStart[] = await queuedItemStarts(db.query.bind(db), itemId);
  const projectKeyOf = startProjectKeys();
  for (const { cwd, codebaseId, ...start } of unprepared) {
    if ((await projectKeyOf({ codebaseId, cwd })) !== item.projectKey) continue;
    starts.push({ phase: 'unprepared', ...start, role: 'unprepared' });
  }
  return starts;
}

/**
 * The bindings a process is preparing, each placed in its project (`startProject`) and on its
 * item when that exists; with `itemKey`, those naming it.
 */
async function listPreparingStarts(itemKey?: string): Promise<PreparingStart[]> {
  const starts: PreparingStart[] = [];
  const projectOf = startProjects();
  for (const stored of await installHold.listPreparingBindings(itemKey)) {
    const { cwd: _cwd, codebaseId: _codebaseId, ...start } = stored;
    const codebase = await projectOf(stored);
    starts.push({ ...start, codebase, item: await itemIn(codebase, start.itemKey) });
  }
  return starts;
}

/** The project registered at `cwd`; a checkout that is gone has none. */
const projectAtPath = async (cwd: string): Promise<Codebase | null> =>
  existsSync(cwd) ? launchProjectOf(cwd) : null;

/** The project a start launched at `cwd` is recorded in, by its id and key. */
async function launchStartProject(cwd: string): Promise<StartProject | null> {
  const codebase = await projectAtPath(cwd);
  return (
    codebase && { id: codebase.id, key: projectKeyForCodebase(codebase, codebase.default_cwd) }
  );
}

/** The project a binding's checkout is registered as; one that fails to resolve has none. */
async function bindingProject(cwd: string): Promise<Codebase | null> {
  try {
    return await projectAtPath(cwd);
  } catch (error) {
    // The start is still listed, with no project.
    getLog().warn({ err: error as Error, cwd }, 'binding_start.project_unresolved');
    tellOperator(
      `The project at ${cwd} could not be resolved, so its start is listed without one: ${(error as Error).message}`
    );
    return null;
  }
}

/** Each start's project (`startProject`), for one read that places many. */
const startProjects = () =>
  startProject<StoredProjectIdentity>(
    oncePerCheckout(getProjectIdentity),
    oncePerCheckout(bindingProject)
  );

/** The item `itemKey` names in `codebase`, or null when it or the project's own key is missing. */
async function itemIn(
  codebase: StoredProjectIdentity | null,
  itemKey: string | null
): Promise<WorkflowItem | null> {
  const projectKey = codebase && storageKeyToRecord(codebase);
  return projectKey === null || itemKey === null ? null : itemsDb.findItem(projectKey, itemKey);
}

/**
 * The refused starts that still stand, each placed in its project and on its item when those
 * resolve. `refusalStanding` decides: only an `outstanding` one is listed. One whose item does not
 * resolve has no standing and is listed, as is one that names no item, which
 * `listStoredRefusedStarts` alone decides. With `itemKey`, those naming it.
 */
async function listRefusedStarts(itemKey?: string): Promise<RefusedStart[]> {
  const starts: RefusedStart[] = [];
  const projectOf = startProjects();
  for (const stored of await refusedStartsDb.listStoredRefusedStarts(itemKey)) {
    const { cwd: _cwd, codebaseId: _codebaseId, causeCodebaseId: _cause, ...start } = stored;
    const { codebase, item } = await placeStart(stored, projectOf);
    const standing =
      item === null
        ? null
        : await refusedStartsDb.refusalStanding(processDatabase.query, {
            receiptId: start.receiptId,
            bindingId: start.bindingId,
            itemId: item.id,
          });
    if (standing !== null && standing.state !== 'outstanding') continue;
    starts.push({ ...start, withdrawable: standing?.withdrawable ?? true, codebase, item });
  }
  return starts;
}

/**
 * See `IResourceStartStore.listStartsWithoutRun`: each placed in its project and on its item, where
 * a refused one is asked whether a run answers it (`answeredBy`).
 */
async function listStartsWithoutRun(search?: string): Promise<StartWithoutRun[]> {
  const projectOf = startProjects();
  const placed = await Promise.all(
    (await listStoredStartsWithoutRun()).map(async stored => {
      const { cwd: _cwd, causeCodebaseId: _cause, refusal, ...start } = stored;
      const { codebase, item } = await placeStart(stored, projectOf);
      if (
        refusal !== null &&
        item !== null &&
        (await answeredBy(processDatabase.query, refusal, item.id)) !== null
      )
        return [];
      return [{ ...start, codebaseId: codebase?.id ?? null, itemId: item?.id ?? null }];
    })
  );
  const open = placed.flat();
  return (search === undefined ? open : await searchStarts(open, search)).map(
    ({ message: _message, itemId: _itemId, ...start }) => start
  );
}

/** See `IResourceStartStore.refusedStartStanding`: the one refusal, placed as the list places it. */
async function refusedStartStanding(
  receiptId: string,
  bindingId: string
): ReturnType<IWorkflowStore['refusedStartStanding']> {
  const stored = await refusedStartsDb.readStoredRefusedStart(receiptId, bindingId);
  if (stored === null || stored.itemKey === null) return null;
  // Unlike the list, a project lookup that fails throws: read as "no project", a withdrawal
  // would drop a start that stops its item.
  const projectOf = startProject<StoredProjectIdentity>(getProjectIdentity, projectAtPath);
  const { item } = await placeStart(stored, projectOf);
  if (item === null) return null;
  const standing = await refusedStartsDb.refusalStanding(processDatabase.query, {
    receiptId,
    bindingId,
    itemId: item.id,
  });
  return { item: { id: item.id, projectKey: item.projectKey, key: item.key }, standing };
}

/**
 * The project and item a start with no run is on: its project (`startProject`), or, when that gives
 * none, its causing run's; and its item there.
 */
async function placeStart(
  start: Pick<
    refusedStartsDb.StoredRefusedStart,
    'codebaseId' | 'cwd' | 'causeCodebaseId' | 'itemKey'
  >,
  projectOf: ReturnType<typeof startProjects>
): Promise<Pick<RefusedStart, 'codebase' | 'item'>> {
  const codebase =
    (await projectOf(start)) ??
    (start.causeCodebaseId === null ? null : await getProjectIdentity(start.causeCodebaseId));
  return { codebase, item: await itemIn(codebase, start.itemKey) };
}

/** Where trigger files with `on` are read from and how a binding is placed in a project. */
function onBindingDeps(
  getItem: IWorkflowStore['getItem']
): Omit<RunEndedStartsDependencies, 'endedCheckout' | 'readItemAnswers' | 'now'> {
  return {
    triggersDirectory: getTriggersPath,
    getItem,
    projectKeyOf: launchProjectKeyOf,
  };
}

/**
 * The process's database as each read finds it, as every store read does: a process may close
 * and reopen it while a watch runs (one in-process CLI command after another), and a handle
 * kept from the watch's start would then be closed.
 */
const processDatabase: Pick<IDatabase, 'query' | 'dialect'> = {
  get dialect() {
    return connection.getDatabase().dialect;
  },
  query: <T>(sql: string, params?: unknown[]) => connection.getDatabase().query<T>(sql, params),
};

/**
 * This process's attention signal, over the process's database. Every SQL store hands it to
 * its attention waiters, so a process has one watcher however many wait, and while any wait,
 * the process contends to be its host's attention observer.
 */
const subscribeAttention: AttentionSignal = createAttentionSequenceWatcher(
  () => ({ db: processDatabase, listener: connection.getDbNotificationListener() }),
  {
    nextDeadline: nextAttentionDeadline,
    whileWatched: () => holdAttentionObserver({ store: createWorkflowStore() }),
  }
);

export function createWorkflowStore(): IWorkflowStore {
  let storeRef: IWorkflowStore;
  const limitUsedUpStarts = createLimitUsedUpStarts({
    ...onBindingDeps(itemsDb.getItem),
    endedCheckout: createEndedCheckout({
      findEnvironmentByPath: isolationEnvironmentsDb.findLatestByCodebaseAndWorkingPath,
    }),
    readItemAnswers: id => readItemAnswers(storeRef, id),
    getStartReceipt: resourceStarts.getStartReceipt,
    getWorkflowRun: workflowDb.getWorkflowRun,
    listWorkflowEvents: workflowEventDb.listWorkflowEvents,
    getItemByKey: itemsDb.findItem,
    runInputsOf: async runId => {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) return { unreadable: `run '${runId}' no longer exists` };
      return recordedRunInputs(run, {
        endedWorkflow: ended =>
          workflowOfRun(
            {
              deps: { loadConfig: loadMergedConfig, providers: providerRegistry },
              records: { codebases: codebaseDb },
            },
            ended
          ),
      });
    },
  });
  // A wake binding's carried inputs are checked against the waiting run's own definitions.
  const wakes = createWakeMapping({ loadConfig: loadMergedConfig });
  // The close that settles a set writes the starts its asks-settled bindings cause.
  const asksSettledStarts = createAsksSettledStarts({
    ...onBindingDeps(itemsDb.getItem),
    getItemAsk: itemAsksDb.getItemAsk,
    runInputsOf: async runId => {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) return { unreadable: `run '${runId}', which left the asks, no longer exists` };
      return recordedRunInputs(run, {
        endedWorkflow: ended =>
          workflowOfRun(
            {
              deps: { loadConfig: loadMergedConfig, providers: providerRegistry },
              records: { codebases: codebaseDb },
            },
            ended
          ),
      });
    },
  });
  storeRef = {
    ...createSqlStateDocumentStore(() => connection.getDatabase()),
    subscribeAttention,
    setToolCallAttention: workflowDb.setToolCallAttention,
    ...sqlHoldStore,
    listHeldStarts: () => installHold.listHeldStarts(heldStartProjectKey(startProjectKeys())),
    listStartsNotPrepared: () =>
      installHold.listStartsNotPrepared(heldStartProjectKey(startProjectKeys())),
    listHeldItemStarts,
    listAllHeldItemStarts: heldStarts.all,
    listItemStarts,
    listPreparingStarts,
    listRefusedStarts,
    listStartsWithoutRun,
    listCheckoutPaths,
    ...installHold.admissionReports,
    admitResourceStart: resourceStarts.admitResourceStart,
    admitPendingRun: resourceStarts.admitPendingRun,
    pendingRunSlotFull,
    drainResourceStarts: resourceStarts.drainResourceStarts,
    hasStartReceiptForDelivery: resourceStarts.hasStartReceiptForDelivery,
    acceptStartReceipt: (input, keep) =>
      acceptStartReceipt(input, launchStartProject, wakes, { keep }),
    acceptGrantedRetry: (input, grant) =>
      acceptStartReceipt(input, launchStartProject, wakes, { grant }),
    countItemStartReceipts,
    acceptStartReceiptIfUnmoved: (input, startsSeen) =>
      acceptStartReceipt(input, launchStartProject, wakes, { startsSeen }),
    readAttentionRule,
    saveAttentionRule,
    acceptAttentionStart: (input, attentionRule) =>
      acceptStartReceipt(input, launchStartProject, wakes, { attentionRule }),
    refusedStartStanding,
    completeHandOff,
    getStartReceipt: resourceStarts.getStartReceipt,
    findStart: resourceStarts.findStart,
    recordAnswerOwed,
    openRestarts: runIds => resourceStarts.openRestarts(runIds),
    listStartReceipts: resourceStarts.listStartReceipts,
    listPendingStartBindings: resourceStarts.listPendingStartBindings,
    getResourceStartRequest: resourceStarts.getResourceStartRequest,
    listSkippedItemStarts: resourceStarts.listSkippedItemStarts,
    listQueuedResourceStartsForHost: resourceStarts.listQueuedResourceStartsForHost,
    listResourceSlots: resourceStarts.listResourceSlots,
    listQueuedItemStarts: resourceStarts.listQueuedItemStarts,
    readItemStartLimits: resourceStarts.readItemStartLimits,
    ...createStartWithdrawals(
      heldStartProjectKey(startProject(registeredProjectKey, launchProjectKeyOf))
    ),
    listUnreadableQueuedStarts: resourceStarts.listUnreadableQueuedStarts,
    listQueuedStartsOffHosts: resourceStarts.listQueuedStartsOffHosts,
    recordHostDrain: resourceStarts.recordHostDrain,
    listFailedHostDrains: resourceStarts.listFailedHostDrains,
    claimStartBindingPreparation: resourceStarts.claimStartBindingPreparation,
    completeStartBindingPreparation: async input => {
      let receipts: Awaited<ReturnType<typeof limitUsedUpStarts>> | undefined;
      let limitUsedUpError: unknown;
      try {
        receipts = await limitUsedUpStarts({
          receiptId: input.receiptId,
          bindingId: input.bindingId,
        });
      } catch (error) {
        limitUsedUpError = error;
      }
      return resourceStarts.completeStartBindingPreparation(input, receipts, limitUsedUpError);
    },
    failStartBindingPreparation: resourceStarts.failStartBindingPreparation,
    resetStartBindingPreparation: resourceStarts.resetStartBindingPreparation,
    replaceStartBindingIntent: input =>
      resourceStarts.replaceStartBindingIntent(
        input,
        async cwd => (await bindingProject(cwd))?.id ?? null
      ),
    returnQueuedStartToPreparation: resourceStarts.returnQueuedStartToPreparation,
    cancelResumableRunsForConversation: workflowDb.cancelResumableRunsForConversation,
    listResumableRunsForConversation: workflowDb.listResumableRunsForConversation,
    deleteWorkflowNodeSessions: workflowNodeSessionDb.deleteWorkflowNodeSessions,
    listWorkflowRuns: workflowDb.listDashboardRuns,
    listEndedRuns,
    countRuns,
    listOpenRunCandidates,
    listRuns,
    getItemRuns: itemsDb.getItemRuns,
    getItem: itemsDb.getItem,
    listItemRulings: itemRulingsDb.listItemRulings,
    recordItemRuling: itemRulingsDb.recordItemRuling,
    withdrawItemRuling: itemRulingsDb.withdrawItemRuling,
    getHoldingItemEnd: itemEndsDb.getHoldingItemEnd,
    recordItemEnd: itemEndsDb.recordItemEnd,
    listItemsInWindow: itemsDb.listItemsInWindow,
    listProjectItems: itemsDb.listProjectItems,
    getItemMerge: itemMergesDb.getItemMerge,
    recordItemMerge: itemMergesDb.recordItemMerge,
    getItemLanding: itemLandingsDb.getItemLanding,
    recordItemLanding: itemLandingsDb.recordItemLanding,
    getItemRunConfig: itemRunConfigsDb.getItemRunConfig,
    recordItemRunConfigs: itemRunConfigsDb.recordItemRunConfigs,
    getItemChange: itemChangesDb.getItemChange,
    listItemPullRequests: itemChangesDb.listItemPullRequests,
    recordItemChange: itemChangesDb.recordItemChange,
    recordItemTitle: itemsDb.recordItemTitle,
    getItemPriority: itemPrioritiesDb.getItemPriority,
    listItemPriorities: itemPrioritiesDb.listItemPriorities,
    setItemPriority: itemPrioritiesDb.setItemPriority,
    withdrawItemPriority: itemPrioritiesDb.withdrawItemPriority,
    listItemLinks: itemLinksDb.listItemLinks,
    recordItemLink: itemLinksDb.recordItemLink,
    withdrawItemLink: itemLinksDb.withdrawItemLink,
    listOpenItemAsks: itemAsksDb.listOpenItemAsks,
    listItemAsks: itemAsksDb.listItemAsks,
    getItemAsk: itemAsksDb.getItemAsk,
    answerItemAsk: async input =>
      itemAsksDb.answerItemAsk(input, await asksSettledStarts(input.askId)),
    withdrawItemAsk: async input =>
      itemAsksDb.withdrawItemAsk(input, await asksSettledStarts(input.askId)),
    listAttentionClaims: attentionClaimsDb.listAttentionClaims,
    claimAttentionItem: attentionClaimsDb.claimAttentionItem,
    releaseAttentionClaim: attentionClaimsDb.releaseAttentionClaim,
    listOpenItemWaits: itemWaitsDb.listOpenItemWaits,
    withdrawItemWaits: itemWaitsDb.withdrawItemWaits,
    recordItemWaitReason: itemWaitsDb.recordItemWaitReason,
    listStoppedItemRuns: scope => listStoppedItemRuns(listItemStarts, scope),
    listRunFailures,
    readFailureCarrier,
    readRunRepair: async runId => (await runsUnderRepair()).get(runId) ?? null,
    listUnfinishedRuns,
    findAdoptingRuns: workflowDb.findAdoptingRuns,
    deleteOldWorkflowRuns: workflowDb.deleteOldWorkflowRuns,
    listOldWorkflowRuns,
    countDeletedRunEvents,
    deleteOrphanedArchivedEvents,
    listRunFilesRetention,
    retireRunFiles,
    countRunEventsPastRetention,
    deleteRunEventsPastRetention,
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
        return { cursor: sqlCursor(event.event_order), event };
      });
      return {
        events: deliveries.filter(
          ({ event }) =>
            eventTypes === undefined || eventTypes.some(type => type === event.event_type)
        ),
        next: deliveries.at(-1)?.cursor ?? after,
      };
    },
    listWorkflowEvents: workflowEventDb.listWorkflowEvents,
    listEventsForRuns: workflowEventDb.listEventsForRuns,
    listMetricRecords,
    findWorkflowRunsByIdPrefix: workflowDb.findWorkflowRunsByIdPrefix,
    createWorkflowRun: workflowDb.createWorkflowRun,
    claimPendingWorkflowRun: workflowDb.claimPendingWorkflowRun,
    recordWorkflowRunCheckoutBaseline: workflowDb.recordWorkflowRunCheckoutBaseline,
    getWorkflowRun: workflowDb.getWorkflowRun,
    getWorkflowRunsByIds: workflowDb.getWorkflowRunsByIds,
    getWorkflowRunItemIds,
    getWorkflowRunForAttention: workflowDb.getWorkflowRunForAttention,
    findChildRuns: workflowDb.findChildRuns,
    getRunAncestry: workflowDb.getRunAncestry,
    canBeShared,
    listDueWorkflowContinuations: (now, limit = 25, takes) =>
      workflowDb.listDueWorkflowContinuations(now, limit, takes),
    deferWorkflowContinuation: workflowDb.deferWorkflowContinuation,
    releaseRunForUnreadableSource: workflowDb.releaseRunForUnreadableSource,
    pauseWorkflowRunForOperator: workflowDb.pauseWorkflowRunForOperator,
    requestOperatorPause: workflowDb.requestOperatorPause,
    requestRunStop: workflowDb.requestRunStop,
    answerAttentionWait: workflowDb.answerAttentionWait,
    expireAttentionWait,
    labelAttentionWait: workflowDb.labelAttentionWait,
    listAttentionQueueRows: runIds => workflowDb.listAttentionQueueRows(undefined, runIds),
    listWaitStarts,
    listWorkflowNoticeRows,
    signalWorkflowWait: workflowDb.signalWorkflowWait,
    resumeWorkflowRun: workflowDb.resumeWorkflowRun,
    readCheckoutRefusal,
    releasePausedRunSlot: workflowDb.releasePausedRunSlot,
    recoverCancelledFanOutRun: workflowDb.recoverCancelledFanOutRun,
    updateWorkflowRun: workflowDb.updateWorkflowRun,
    updateWorkflowRunMetadataIfRunning: workflowDb.updateWorkflowRunMetadataIfRunning,
    updateWorkflowRunMetadataIfPending,
    recordPendingRunConversation,
    updateWorkflowActivity: workflowDb.updateWorkflowActivity,
    recordOwnerSeen,
    getWorkflowRunStatus: workflowDb.getWorkflowRunStatus,
    completeWorkflowRun: workflowDb.completeWorkflowRun,
    failWorkflowRun: workflowDb.failWorkflowRun,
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
    listUsageHistories: workflowEventDb.listUsageHistories,
    listProviderEvents: workflowEventDb.listProviderEvents,
    getCodebase: codebaseDb.getCodebase,
    getProjectByKey,
    getProjectIdentity,
    getCodebaseEnvVars: envVarDb.getCodebaseEnvVars,
    listWorkflowNodeSessions: workflowNodeSessionDb.listWorkflowNodeSessions,
    upsertWorkflowNodeSession: workflowNodeSessionDb.upsertWorkflowNodeSession,
    listWorkflowRunNodeSessions,
    upsertWorkflowRunNodeSession,
  };
  return storeRef;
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
    assessChildren: async (parent, children) => {
      const { cleanup, store, readers } = await load();
      return cleanup.assessChildWorktrees(parent, children, store, readers);
    },
  };
}

// Lazy for the same reason as the SQL host's abandon release: the run worktree cleanup
// loads the isolation provider.
const sqlCompletedRunWorktree = completedRunWorktreeDeps(async () => {
  const [cleanup, isolationDb, envUsersDb] = await Promise.all([
    import('../services/cleanup/run-worktree'),
    import('../db/isolation-environments'),
    import('../db/isolation-env-users'),
  ]);
  return {
    cleanup,
    store: isolationDb.createIsolationStore(),
    readers: {
      getCodebase: codebaseDb.getCodebase,
      isConversationCheckout: envUsersDb.isConversationCheckout,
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
  const onBindings = onBindingDeps(id => store.getItem(id));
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
      readItemAnswers: id => readItemAnswers(store, id),
    }),
    runFailedStarts: createRunFailedStarts({
      ...onBindings,
      endedCheckout,
      readItemAnswers: id => readItemAnswers(store, id),
    }),
    asksCheckout: createAsksCheckout({
      ...onBindings,
      endedCheckout,
      getRun: id => store.getWorkflowRun(id),
    }),
    releaseRunResources: createRunEndRelease(store),
    providers: providerRegistry,
    getAgentProvider,
    loadConfig: loadMergedConfig,
    sealRunConfig: sealWorkflowRunConfig,
    unsealRunConfig: unsealWorkflowRunConfig,
    readRecordedProviderDefaults: readRecordedRunDefaults,
    // Outside the database-only block: a file store's native runs still list with the
    // install's own login.
    listRunModels,
    // A function, not a getter: hosts spread these deps, which would freeze a getter's value.
    githubApp: () => {
      const provider = registeredGitHubAppAuth();
      if (!provider) return undefined;
      return {
        resolveInstallationToken: (owner, repo): Promise<string> =>
          provider.getInstallationToken(owner, repo),
        installCliShim: installGitHubCliShim,
        installCredentialHelper: installCredentialHelperScript,
      };
    },
    // Per-user token policy: when per-user mode is on, route a run's
    // gh/git through the originating user's personal token (decrypted, refreshed
    // on read), or scrub the org/bot token when they haven't connected.
    ...(credentialStore === 'database'
      ? {
          completedRunWorktree: sqlCompletedRunWorktree,
          endedOffBranch: createEndedOffBranch({
            findEnvironmentByPath: isolationEnvironmentsDb.findLatestByCodebaseAndWorkingPath,
          }),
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
              tellOperator(`Your GitHub connection could not be read: ${(err as Error).message}`);
              return undefined;
            }
          },
          // The credential a run spends is its project's default, else the install's.
          selectRunCredential,
          deliverRunCredentials,
          getUserAiPrefs: requireUserAiPrefs,
        }
      : // Files hold no stored credentials; providers authenticate through native configuration.
        {}),
  };
}
