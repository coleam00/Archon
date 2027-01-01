/**
 * The SQL workflow host the commands run on, over the faked DB layer, with an
 * in-memory committed event feed.
 */
import { mock } from 'bun:test';
import { mockWorkflowRun } from '@archon/core/test/mocks/workflow-run';
import type { IWorkflowStore, WorkflowEventCursor } from '@archon/workflows/store';
import { noRunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import type { ListedRunRead, ListedRunRow } from '@archon/workflows/run-list';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/core/schemas/workflow-event';
import { mockCreateWorkflowEvent, mockPersistWorkflowEvent } from './workflow-harness-core';
import {
  mockProbeRunOwner,
  mockReclaimContainerEnv,
  mockRequestDetachedRunStop,
} from './workflow-harness-run-owner';
// The host reads the DB modules, so their fakes must be registered first.
import './workflow-harness-db';

/**
 * The committed event feed behind every test host: rows a mocked executor commits with
 * `commitTestEvent` are what the foreground's run subscription reads and renders.
 */
let committedTestEvents: WorkflowEventRow[] = [];
export function resetCommittedTestEvents(): void {
  committedTestEvents = [];
}
export const testRunParents = new Map<string, string>();
let failTestFeedReads = false;
export function setFailTestFeedReads(value: boolean): void {
  failTestFeedReads = value;
}
export function commitTestEvent(
  row: Omit<WorkflowEventRow, 'id' | 'created_at' | 'step_index'>
): void {
  committedTestEvents.push({
    id: `event-${String(committedTestEvents.length + 1)}`,
    step_index: null,
    created_at: '2026-10-14T00:00:00.000Z',
    ...row,
  });
}
const testFeedCursor = (position: number): WorkflowEventCursor =>
  `test:${String(position)}` as WorkflowEventCursor;

const { createWorkflowOperations } = await import('@archon/core/operations/workflow-operations');
const operationWorkflowDb = await import('@archon/core/db/workflows');
const operationIsolationDb = await import('@archon/core/db/isolation-environments');
const operationHoldsDb = await import('@archon/core/db/holds');
const hostCodebases = await import('@archon/core/db/codebases');
const hostUsers = await import('@archon/core/db/users');
const hostConversations = await import('@archon/core/db/conversations');
const hostMessages = await import('@archon/core/db/messages');
const realCreateSqlWorkflowHost = (await import('@archon/core/workflows/sql-host'))
  .createSqlWorkflowHost;
mock.module('@archon/core/workflows/sql-host', () => ({
  createSqlWorkflowHost: realCreateSqlWorkflowHost,
  createWorkflowHostStore: () => ({
    codebases: hostCodebases,
    users: hostUsers,
    conversations: hostConversations,
    messages: hostMessages,
    isolation: { ...operationIsolationDb.createIsolationStore(), ...operationIsolationDb },
  }),
  createSqlWorkflowOperations: () =>
    createWorkflowOperations({
      getUserRole: async () => undefined,
      store: {
        persistWorkflowEvent: mockPersistWorkflowEvent,
        canBeShared: () => false,
        getCodebase: async () => null,
        getWorkflowRun: (...args) => operationWorkflowDb.getWorkflowRun(...args),
        getWorkflowRunsByIds: (...args) => operationWorkflowDb.getWorkflowRunsByIds(...args),
        listUnfinishedRuns: async () => [],
        listUsageHistories: async () => new Map(),
        findChildRuns: (...args) => operationWorkflowDb.findChildRuns(...args),
        getRunAncestry: (...args) => operationWorkflowDb.getRunAncestry(...args),
        cancelWorkflowRun: (...args) => operationWorkflowDb.cancelWorkflowRun(...args),
        requestOperatorPause: (...args) => operationWorkflowDb.requestOperatorPause(...args),
        requestRunStop: (...args) => operationWorkflowDb.requestRunStop(...args),
        listHolds: async () => ({ holds: [], allows: [] }),
        setRunHold: (...args) => operationHoldsDb.setRunHold(...args),
        answerAttentionWait: (...args) => operationWorkflowDb.answerAttentionWait(...args),
        cancelResumableRunsForConversation: (...args) =>
          operationWorkflowDb.cancelResumableRunsForConversation(...args),
        listResumableRunsForConversation: (...args) =>
          operationWorkflowDb.listResumableRunsForConversation(...args),
        findWorkflowRunsByIdPrefix: operationWorkflowDb.findWorkflowRunsByIdPrefix,
        listWorkflowRuns: (...args) => operationWorkflowDb.listDashboardRuns(...args),
        failWorkflowRun: (...args) => operationWorkflowDb.failWorkflowRun(...args),
        updateWorkflowRun: (...args) => operationWorkflowDb.updateWorkflowRun(...args),
      },
      hostStore: {
        isolation: {
          ...operationIsolationDb.createIsolationStore(),
          getById: (...args) => operationIsolationDb.getById(...args),
        },
      },
      requestDetachedRunStop: mockRequestDetachedRunStop,
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: mockProbeRunOwner,
      reclaimRunWorktree: async () => ({ warnings: [] }),
      reclaimContainerEnv: mockReclaimContainerEnv,
    }),
}));

const { createSqlWorkflowHost } = await import('@archon/core/workflows/sql-host');
const coreCapabilities = await import('@archon/core');
const { createSqlWorkflowOperations } = await import('@archon/core/workflows/sql-host');
export const listedRow = (run: WorkflowRun): ListedRunRow => ({
  ...mockWorkflowRun,
  ...run,
  codebase_name: null,
  item_key: null,
  item_project_key: null,
  item_pull_request: null,
  item_title: null,
  platform_type: null,
  worker_platform_id: null,
  parent_platform_id: null,
  active_nodes: [],
  queued_nodes: [],
  start_origin: null,
});
/** The next page of runs a command lists; a read by id takes the faked row instead. */
export const mockListRuns = mock<IWorkflowStore['listRuns']>(async () => []);
/** A page of `runs`, each a stored row with what a fixture leaves out filled in. */
export const statusRuns = (runs: Partial<ListedRunRow>[]): ListedRunRead[] =>
  runs.map(run => {
    const row = { ...listedRow(mockWorkflowRun), codebase_id: null, ...run };
    return { position: { startedAt: '', id: row.id }, run: row };
  });
export function createTestWorkflowHost(): import('@archon/core/workflows/host-store').WorkflowHost {
  const host = createSqlWorkflowHost();
  host.deps.store.pruneStateRevisions = mock(async () => ({ count: 0 }));
  host.deps.store.listHolds = async () => ({ holds: [], allows: [] });
  host.deps.store.readCheckoutRefusal = async () => undefined;
  // Nothing does a failed run's work again.
  host.deps.store.readRunRepair = async () => null;
  // Nor did a later run of the same work fail.
  host.deps.store.readFailureCarrier = async () => null;
  // No run here is in a registered project, so what it needs names none.
  host.deps.store.getProjectIdentity = async () => null;
  // No start is queued, so an id with no run names nothing (`queueStart` queues one).
  host.deps.store.getResourceStartRequest = async () => null;
  host.deps.store.findStart = async () => null;
  // The run list shows a faked row as its last read by id gave it, with nothing joined to it.
  const rows = new Map<string, WorkflowRun>();
  host.deps.store.getWorkflowRun = async id => {
    const run = await operationWorkflowDb.getWorkflowRun(id);
    if (run !== null) rows.set(run.id, run);
    return run;
  };
  host.deps.store.listRuns = async query =>
    'ids' in query
      ? query.ids.flatMap(id => {
          const run = rows.get(id);
          return run === undefined
            ? []
            : [{ position: { startedAt: '', id }, run: listedRow(run) }];
        })
      : mockListRuns(query);
  host.deps.store.countRuns = async () => noRunCounts();
  host.deps.store.listAttentionClaims = async () => new Map();
  // No database to watch: waits fall back to their own poll over the faked rows.
  host.deps.store.subscribeAttention = undefined;
  host.deps.store.createWorkflowEvent = mockCreateWorkflowEvent;
  host.deps.store.persistWorkflowEvent = mockPersistWorkflowEvent;
  host.deps.store.getWorkflowEventHead = async () => testFeedCursor(committedTestEvents.length);
  host.deps.store.readWorkflowEventsAfter = async (after, { limit }) => {
    if (failTestFeedReads) throw new Error('event feed unavailable');
    const start = Number(after.slice('test:'.length));
    const page = committedTestEvents.slice(start, start + limit);
    return {
      events: page.map((event, index) => ({ cursor: testFeedCursor(start + index + 1), event })),
      next: testFeedCursor(start + page.length),
    };
  };
  host.deps.store.getRunAncestry = async id => {
    const parent = testRunParents.get(id);
    return parent === undefined ? [] : [{ id: parent } as WorkflowRun];
  };
  host.deps.loadConfig = coreCapabilities.loadConfig;
  host.deps.getUserAiPrefs = coreCapabilities.getUserAiPrefs;
  host.deps.isPerUserGitHubEnabled = coreCapabilities.isPerUserGitHubEnabled;
  // The install stores no credential, so every vendor runs on the provider's own login;
  // tests that need a stored or refused selection set this port.
  host.deps.selectRunCredential = async () => ({ state: 'native' });
  host.deps.getUserGithubToken = async id =>
    (await coreCapabilities.getDecryptedAccessToken(id)) ?? undefined;
  host.operations = createSqlWorkflowOperations();
  return host;
}
