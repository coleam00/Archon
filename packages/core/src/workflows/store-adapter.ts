import { listCheckoutPaths } from '../db/isolation-env-users';
import { startMovesItem, type ItemStart } from '@archon/workflows/schemas/item-role';
import { createRunFailedStarts } from './run-failed';
import { createRunResourceRelease } from '../services/cleanup/run-verification-images';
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
  type StoppedItemRunsScope,
  type WorkflowStoreKind,
} from '@archon/workflows/store';
import type { WorkflowConfig, WorkflowDeps } from '@archon/workflows/deps';
import { existsSync } from 'node:fs';
import { projectKeyForCodebase, storageKeyToRecord } from '@archon/paths/archon-paths';
import type {
  HeldItemStart,
  PreparingStart,
  RefusedStart,
} from '@archon/workflows/resource-start-store';
import * as refusedStartsDb from '../db/refused-starts';
import { createStartWithdrawals } from '../db/withdrawn-starts';
import type { MergedConfig } from '../config/config-types';
import * as itemsDb from '../db/items';
import * as holdsDb from '../db/holds';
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
import * as itemWaitsDb from '../db/item-waits';
import * as itemStopsDb from '../db/item-stops';
import * as workflowDb from '../db/workflows';
import {
  countRunEventsPastRetention,
  deleteRunEventsPastRetention,
  listOldWorkflowRuns,
  listRunFilesRetention,
  retireRunFiles,
} from '../db/workflow-run-writes';
import { listUnfinishedRuns } from '../db/unfinished-runs';
import * as resourceStarts from '../db/resource-starts';
import { pendingRunSlotFull } from '../db/resource-slots';
import {
  acceptStartReceipt,
  countItemStartReceipts,
  recordAnswerOwed,
} from '../db/start-receipt-writes';
import { completeHandOff } from '../db/handoff-completion';
import { createWakeMapping } from './wake-start';
import {
  recordPendingRunConversation,
  updateWorkflowRunMetadataIfPending,
} from '../db/workflow-run-writes';
import { getWorkflowRunItemIds } from '../db/workflow-run-reads';
import { readCheckoutRefusal } from '../db/workflow-run-resume';
import * as installHold from '../db/install-hold';
import { queuedItemStarts } from '../db/item-step';
import { isOutcomeUnknownRun } from '@archon/workflows/unknown-outcome';
import { itemStoppedMetadata, readItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowEventDb from '../db/workflow-events';
import { listMetricRecords } from '../db/workflow-metrics';
import { listAttentionWaitStarts, listWorkflowNoticeRows } from '../db/attention-wait-starts';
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
import { loadConfig as loadMergedConfig, loadGlobalConfig } from '../config/config-loader';
import { createLogger } from '@archon/paths';
import {
  createRunEndedStarts,
  getTriggersPath,
  launchProjectKey,
  type RunEndedStartsDependencies,
} from './run-ended';
import { createAsksCheckout, createAsksSettledStarts } from './asks-settled';
import { createEndedCheckout, createEndedOffBranch } from './ended-checkout';
import { heldStartProjectKey, heldStartReads } from './held-item-starts';
import { readItemAnswers } from './item-answers';
import {
  oncePerCheckout,
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '../services/codebase-checkout-resolver';
import type { IGitHubAppAuthProvider } from '../github-auth/types';
import { createGitHubAppAuthProvider } from '../github-auth/auth';
import { installGitHubCliShim } from '../github-auth/gh-shim-install';
import { loadGitHubAppConfig, isPerUserGitHubEnabled } from '../github-auth/config';
import { tokenReachFor } from '../github-auth/token-reach';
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

const listHeldStarts = (projectKeyOf = oncePerCheckout(launchProjectKeyOf)) =>
  installHold.listHeldStarts(heldStartProjectKey(projectKeyOf));

// Every held-start read, so the bulk one and one item's agree on the project (`heldStartReads`).
const heldStarts = heldStartReads({ listHeldStarts, projectKeyOf: launchProjectKeyOf });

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
 * `item end`, the stop rule, and the starts a ruling does not reach (`unreachedBy`).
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
  for (const { cwd, ...start } of unprepared) {
    if (cwd === null || (await launchProjectKeyOf(cwd)) !== item.projectKey) continue;
    starts.push({ phase: 'unprepared', ...start, role: 'unprepared' });
  }
  return starts;
}

/**
 * The runs that stopped their item (`itemStopsDb.listStoppedItemRuns`), less those held back.
 * A stop that names a refused start on its item stands by the standing of each
 * (`outstandingStop`): one that no longer stops the item leaves the stop, a completed run's
 * stop whose every refusal did so is held back, and while one still stands nothing else holds
 * the stop back.
 * Any other stop is held back by a start on the item, whoever caused it: the item waits for
 * that start, not for a decision, as its standing (`queued`) says. One that is no failure is
 * held back too while an item it depends on holds it (`dependencyHold`), the rule a refusal
 * named on a stop is held by through its standing. An unprepared start holds
 * such a stop back: it names the item and waits for preparation, so the item is one thing to
 * read, under the `held` listing, not a held start beside a stale stop. A queued start holds
 * it back when it is not an observer (`ItemStart`). Once the start's run exists, the store's
 * step rule decides. A run whose outcome is unknown is never held back: only resuming or
 * abandoning it closes it.
 *
 * The reads follow the way a start moves: the candidates, then each item's starts
 * (`listItemStarts`, unprepared before queued), then the candidates that passed, read again.
 * A start that exists at the first read and only moves forward is then seen in whatever
 * state it has reached, so a hand-off from one stage to the next does not show as a stop.
 * A queued start sent back to preparation between the starts reads can show the stop for
 * one read (`listItemStarts`). The read again only drops runs.
 */
async function listStoppedItemRuns(
  scope?: StoppedItemRunsScope
): ReturnType<IWorkflowStore['listStoppedItemRuns']> {
  const candidates = await itemStopsDb.listStoppedItemRuns(scope);
  const startsOn = new Map<string, Promise<ItemStart[]>>();
  // The runs the starts check decides on, each mapped to whether a start held it back.
  const heldBack = new Map<string, boolean>();
  // Each stop as it reads now: only its refusals that still stop the item, or null when none does.
  const shown = new Map<string, WorkflowRun | null>();
  for (const run of candidates) {
    if ('type' in run || run.item_id === null || isOutcomeUnknownRun(run)) continue;
    let read = startsOn.get(run.item_id);
    if (read === undefined) {
      read = listItemStarts(run.item_id);
      startsOn.set(run.item_id, read);
    }
    const stop = await outstandingStop(run, run.item_id);
    shown.set(run.id, stop.run);
    heldBack.set(
      run.id,
      stop.run === null ||
        (!stop.refused &&
          ((await read).some(startMovesItem) ||
            (run.status !== 'failed' &&
              (await refusedStartsDb.dependencyHold(processDatabase.query, run.item_id)) !== null)))
    );
  }
  const unheld = [...heldBack].flatMap(([id, held]) => (held ? [] : [id]));
  // A start whose run was written after the first read ends the stop by the step rule.
  const stillStopped = new Set(
    unheld.length === 0
      ? []
      : (await itemStopsDb.listStoppedItemRuns({ runs: unheld, items: [] })).map(run =>
          'type' in run ? run.runId : run.id
        )
  );
  return candidates
    .filter(run => 'type' in run || !heldBack.has(run.id) || stillStopped.has(run.id))
    .map(run => ('type' in run ? run : (shown.get(run.id) ?? run)));
}

/**
 * Run `run`'s stop as it reads now on item `itemId`: each refused start it names on that item
 * (its limit's refusal, a start refused before launch) by its own standing (`refusalStanding`).
 * One held by work on the item, or moved on from, leaves the stop; the rest stay, so one
 * refusal held by an unrelated run never hides another that still asks for a decision. `run`
 * is null when a completed run's stop named such refusals and none still stops the item: what
 * it recorded is what made it a stop. A cancelled or failed run is a stop by its status, so it
 * stays, without the answered refusals. `refused` says whether one still does. The recorded stop is left as it was written. A linked start refused
 * on another item stands there, listed as its own: it stays on the stop and decides nothing.
 */
async function outstandingStop(
  run: WorkflowRun,
  itemId: string
): Promise<{ run: WorkflowRun | null; refused: boolean }> {
  const stop = readItemStopped(run.metadata);
  if (stop === undefined) return { run, refused: false };
  const db = connection.getDatabase();
  const query = db.query.bind(db);
  let refused = false;
  const answered = async (refusal: { receiptId: string; bindingId: string; workflow: string }) => {
    const start = { ...refusal, itemId };
    if (!(await refusedStartsDb.refusedOnItem(query, start))) return false;
    const { state } = await refusedStartsDb.refusalStanding(query, start);
    const isAnswered = state === 'held' || state === 'moved_on';
    refused ||= !isAnswered;
    return isAnswered;
  };
  const { limit, refused: named = [], handOffIncomplete } = stop;
  const limitAnswered =
    limit?.receiptId !== undefined && (await answered({ ...limit, receiptId: limit.receiptId }));
  const kept = [];
  for (const refusal of named) if (!(await answered(refusal))) kept.push(refusal);
  if (!limitAnswered && kept.length === named.length) return { run, refused };
  const remaining = {
    ...(limit === undefined || limitAnswered ? {} : { limit }),
    ...(kept.length === 0 ? {} : { refused: kept }),
    ...(handOffIncomplete === undefined ? {} : { handOffIncomplete }),
  };
  if (Object.keys(remaining).length === 0 && run.status === 'completed')
    return { run: null, refused };
  const metadata = { ...run.metadata, ...itemStoppedMetadata(stop.summary, remaining) };
  return { run: { ...run, metadata }, refused };
}

/**
 * The bindings a process is preparing, each placed in the project its checkout is registered
 * as and on its item when that exists. A checkout that no longer resolves has no project.
 */
async function listPreparingStarts(): Promise<PreparingStart[]> {
  const starts: PreparingStart[] = [];
  const projectAt = oncePerCheckout(bindingProject);
  for (const { cwd, itemKey, ...start } of await installHold.listPreparingBindings()) {
    const codebase = cwd === null ? null : await projectAt(cwd);
    const item =
      codebase === null || itemKey === null
        ? null
        : await itemsDb.findItem(projectKeyForCodebase(codebase, codebase.default_cwd), itemKey);
    starts.push({ ...start, itemKey, codebase, item });
  }
  return starts;
}

/** The project registered at `cwd`; a checkout that is gone has none. */
const projectAtPath = async (cwd: string): Promise<Codebase | null> =>
  existsSync(cwd) ? launchProjectOf(cwd) : null;

/** The project a binding's checkout is registered as; one that fails to resolve has none. */
async function bindingProject(cwd: string): Promise<Codebase | null> {
  try {
    return await projectAtPath(cwd);
  } catch (error) {
    // The start is still listed, with no project; the failure is in the log.
    getLog().warn({ err: error as Error, cwd }, 'binding_start.project_unresolved');
    return null;
  }
}

/**
 * The refused starts listed on their own item that still stop it, each placed in its project
 * and on its item when those resolve. `refusalStanding` decides: only an `outstanding` one is
 * listed, not one the item moved on from, one that work on the item holds, or one an end holds
 * over. One whose item does not resolve has no standing and is listed, as is one that names no
 * item, which `listStoredRefusedStarts` alone decides. The project is the
 * binding's checkout's, or, when that gives none, its causing run's.
 */
async function listRefusedStarts(): Promise<RefusedStart[]> {
  const starts: RefusedStart[] = [];
  const projectAt = oncePerCheckout(bindingProject);
  for (const stored of await refusedStartsDb.listStoredRefusedStarts()) {
    const { cwd: _cwd, causeCodebaseId: _cause, ...start } = stored;
    const { codebase, item } = await placeRefusedStart(stored, projectAt);
    const standing =
      item === null
        ? null
        : await refusedStartsDb.refusalStanding(processDatabase.query, {
            ...start,
            itemId: item.id,
          });
    if (standing !== null && standing.state !== 'outstanding') continue;
    starts.push({ ...start, codebase, item });
  }
  return starts;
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
  const { item } = await placeRefusedStart(stored, projectAtPath);
  if (item === null) return null;
  const standing = await refusedStartsDb.refusalStanding(processDatabase.query, {
    ...stored,
    itemId: item.id,
  });
  return { item: { id: item.id, projectKey: item.projectKey, key: item.key }, standing };
}

/**
 * The project and item a refused start is on: the project its binding's checkout is
 * registered as, or, when that gives none, its causing run's; and its item there.
 */
async function placeRefusedStart(
  start: Pick<refusedStartsDb.StoredRefusedStart, 'cwd' | 'causeCodebaseId' | 'itemKey'>,
  projectAt = bindingProject
): Promise<Pick<RefusedStart, 'codebase' | 'item'>> {
  const codebase =
    (start.cwd === null ? null : await projectAt(start.cwd)) ??
    (start.causeCodebaseId === null ? null : await getProjectIdentity(start.causeCodebaseId));
  const projectKey = codebase && storageKeyToRecord(codebase);
  const item =
    projectKey === null || start.itemKey === null
      ? null
      : await itemsDb.findItem(projectKey, start.itemKey);
  return { codebase, item };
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
  // A wake binding's carried inputs are checked against the waiting run's own definitions.
  const wakes = createWakeMapping({ loadConfig: loadMergedConfig });
  // The close that settles a set writes the starts its asks-settled bindings cause.
  const asksSettledStarts = createAsksSettledStarts({
    ...onBindingDeps(itemsDb.getItem),
    getItemAsk: itemAsksDb.getItemAsk,
  });
  return {
    ...createSqlStateDocumentStore(() => connection.getDatabase()),
    subscribeAttention,
    setToolCallAttention: workflowDb.setToolCallAttention,
    listHolds: holdsDb.listHolds,
    setHold: holdsDb.setHold,
    setItemCondition: holdsDb.setItemCondition,
    liftMetHolds: holdsDb.liftMetHolds,
    setRunHold: holdsDb.setRunHold,
    allowHold: holdsDb.allowHold,
    withdrawHold: holdsDb.withdrawHold,
    holdsKeeping: holdsDb.holdsKeeping,
    listHeldStarts: () => listHeldStarts(),
    listStartsNotPrepared: () =>
      installHold.listStartsNotPrepared(heldStartProjectKey(oncePerCheckout(launchProjectKeyOf))),
    listHeldItemStarts,
    listAllHeldItemStarts: heldStarts.all,
    listItemStarts,
    listPreparingStarts,
    listRefusedStarts,
    listCheckoutPaths,
    getRunLimit: installHold.getRunLimit,
    listUsageLimitedStarts: installHold.listUsageLimitedStarts,
    admitResourceStart: resourceStarts.admitResourceStart,
    admitPendingRun: resourceStarts.admitPendingRun,
    pendingRunSlotFull,
    drainResourceStarts: resourceStarts.drainResourceStarts,
    hasStartReceiptForDelivery: resourceStarts.hasStartReceiptForDelivery,
    acceptStartReceipt: input => acceptStartReceipt(input, launchProjectKeyOf, wakes),
    acceptGrantedRetry: (input, grant) =>
      acceptStartReceipt(input, launchProjectKeyOf, wakes, { grant }),
    countItemStartReceipts,
    acceptStartReceiptIfUnmoved: (input, startsSeen) =>
      acceptStartReceipt(input, launchProjectKeyOf, wakes, { startsSeen }),
    refusedStartStanding,
    completeHandOff,
    getStartReceipt: resourceStarts.getStartReceipt,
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
    ...createStartWithdrawals(heldStartProjectKey(launchProjectKeyOf)),
    listUnreadableQueuedStarts: resourceStarts.listUnreadableQueuedStarts,
    listQueuedStartsOffHosts: resourceStarts.listQueuedStartsOffHosts,
    recordHostDrain: resourceStarts.recordHostDrain,
    listFailedHostDrains: resourceStarts.listFailedHostDrains,
    claimStartBindingPreparation: resourceStarts.claimStartBindingPreparation,
    completeStartBindingPreparation: resourceStarts.completeStartBindingPreparation,
    failStartBindingPreparation: resourceStarts.failStartBindingPreparation,
    resetStartBindingPreparation: resourceStarts.resetStartBindingPreparation,
    replaceStartBindingIntent: resourceStarts.replaceStartBindingIntent,
    returnQueuedStartToPreparation: resourceStarts.returnQueuedStartToPreparation,
    cancelResumableRunsForConversation: workflowDb.cancelResumableRunsForConversation,
    listResumableRunsForConversation: workflowDb.listResumableRunsForConversation,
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
    listProjectItems: itemsDb.listProjectItems,
    getItemMerge: itemMergesDb.getItemMerge,
    recordItemMerge: itemMergesDb.recordItemMerge,
    getItemLanding: itemLandingsDb.getItemLanding,
    recordItemLanding: itemLandingsDb.recordItemLanding,
    getItemRunConfig: itemRunConfigsDb.getItemRunConfig,
    recordItemRunConfigs: itemRunConfigsDb.recordItemRunConfigs,
    getItemChange: itemChangesDb.getItemChange,
    recordItemChange: itemChangesDb.recordItemChange,
    recordItemTitle: itemsDb.recordItemTitle,
    getItemPriority: itemPrioritiesDb.getItemPriority,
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
    listStoppedItemRuns,
    listRunFailures: itemStopsDb.listRunFailures,
    listUnfinishedRuns,
    findAdoptingRuns: workflowDb.findAdoptingRuns,
    deleteOldWorkflowRuns: workflowDb.deleteOldWorkflowRuns,
    listOldWorkflowRuns,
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
    listDueWorkflowContinuations: (now, limit = 25) =>
      workflowDb.listDueWorkflowContinuations(now, limit),
    deferWorkflowContinuation: workflowDb.deferWorkflowContinuation,
    releaseRunForUnreadableSource: workflowDb.releaseRunForUnreadableSource,
    pauseWorkflowRunForOperator: workflowDb.pauseWorkflowRunForOperator,
    requestOperatorPause: workflowDb.requestOperatorPause,
    requestRunStop: workflowDb.requestRunStop,
    answerAttentionWait: workflowDb.answerAttentionWait,
    labelAttentionWait: workflowDb.labelAttentionWait,
    listAttentionQueueRows: () => workflowDb.listAttentionQueueRows(),
    listAttentionWaitStarts,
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
}

/** One provider cache per process, shared by workflow execution and server adapters. */
let registeredGitHubAppAuthProvider: IGitHubAppAuthProvider | null = null;

export function registerGitHubAppAuthProvider(provider: IGitHubAppAuthProvider | null): void {
  registeredGitHubAppAuthProvider = provider;
}

/** This process's GitHub App provider, or null when the engine runs without App auth. */
export function registeredGitHubAppAuth(): IGitHubAppAuthProvider | null {
  return registeredGitHubAppAuthProvider;
}

export function initializeWorkflowGitHubAppAuth(
  env: NodeJS.ProcessEnv = process.env
): IGitHubAppAuthProvider | null {
  if (registeredGitHubAppAuthProvider) return registeredGitHubAppAuthProvider;
  const config = loadGitHubAppConfig(env);
  if (!config) return null;
  // Looked up on every mint in the process's loaded global config.
  const provider = createGitHubAppAuthProvider(config, async projectKey =>
    tokenReachFor((await loadGlobalConfig()).githubApp, projectKey)
  );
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
    releaseRunResources: createRunResourceRelease(store),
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
      const provider = registeredGitHubAppAuthProvider;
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
