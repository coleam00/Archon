/**
 * Supplied effects, mocks and fixtures shared by the workflow operation suites. Importing
 * it installs a module mock of `@archon/paths`, so every importer runs isolated.
 */
import type { RunActor } from '../run-authorization';
import { mock } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getRunArtifactsDirForRoot, getRunScratchDir } from '@archon/paths/archon-paths';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ListedWorkflowRun } from '../../schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowOperationsDeps } from '../workflow-operations';
import type { IIsolationStore } from '@archon/isolation';
import { DetachedRunOwnerUnavailableError } from '../../services/run-owner-stop';
// ---------------------------------------------------------------------------
// Supplied persistence and host effects
// ---------------------------------------------------------------------------

export const operator: RunActor = { kind: 'operator' };

export const mockGetWorkflowRun = mock<IWorkflowStore['getWorkflowRun']>(() =>
  Promise.resolve(null)
);
export const EMPTY_COUNTS = {
  all: 0,
  running: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
  pending: 0,
  paused: 0,
};
export const mockListWorkflowRuns = mock<IWorkflowStore['listWorkflowRuns']>(() =>
  Promise.resolve({ runs: [], total: 0, counts: EMPTY_COUNTS })
);
export const mockCancelWorkflowRun = mock<IWorkflowStore['cancelWorkflowRun']>(() =>
  Promise.resolve({ cancelled: true })
);
/** Records the request as pending, as a store does for a running run. */
export const mockRequestRunStop = mock<IWorkflowStore['requestRunStop']>(async (_id, requested) =>
  Promise.resolve(requested)
);
export const mockSetRunHold = mock<IWorkflowStore['setRunHold']>(async (runId, reason) => ({
  id: 'hold-set',
  target: { scope: 'run', runId },
  setBy: 'engine',
  setAt: '2026-12-22T00:00:00.000Z',
  reason,
  setId: 'hold-set',
  until: null,
}));
export const mockCancelResumableRunsForConversation = mock<
  IWorkflowStore['cancelResumableRunsForConversation']
>(() => Promise.resolve([]));
export const mockListResumableRunsForConversation = mock<
  IWorkflowStore['listResumableRunsForConversation']
>(() => Promise.resolve([]));
export const mockFindChildRuns = mock<IWorkflowStore['findChildRuns']>(() => Promise.resolve([]));
export const mockGetRunAncestry = mock<IWorkflowStore['getRunAncestry']>(() => Promise.resolve([]));
export const mockFailWorkflowRun = mock<IWorkflowStore['failWorkflowRun']>(() =>
  Promise.resolve({ failed: true })
);
export const mockUpdateWorkflowRun = mock<IWorkflowStore['updateWorkflowRun']>(
  async () => undefined
);

export const mockReleaseRunResources = mock<(runId: string) => Promise<void>>(
  async () => undefined
);

export const mockReclaimContainerEnv = mock<WorkflowOperationsDeps['reclaimContainerEnv']>(() =>
  Promise.resolve()
);

/** What the stop path reports when nothing listens at the run's endpoint. */
export function noOwnerAnswers(): Promise<never> {
  return Promise.reject(new DetachedRunOwnerUnavailableError('run-1', 'ENOENT', 'unreachable'));
}
export const mockRequestDetachedRunStop =
  mock<typeof import('../../services/run-owner-stop').requestDetachedRunStop>(noOwnerAnswers);

export const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
};
// The rest stays real: run scratch release loads `@archon/git`, which reads its paths here.
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  createLogger: mock(() => mockLogger),
}));

export const {
  createWorkflowOperations,
  AbandonRefusedError,
  abandonOwnerFacts,
  CancelRefusedError,
  PauseRefusedError,
  ResumeRefusedError,
  describeAbandonOwner,
  assertAnswerable,
  ChildRunRedirectError,
  expectedPauseForOccurrence,
  StalePauseAnswerError,
} = await import('../workflow-operations');
export const { isRunOwnedByThisProcess, probeRunOwner } = await import(
  '../../services/run-live-owner'
);
export const isolationStore: IIsolationStore = {
  listActive: () => {
    throw new Error('Unexpected isolation lookup');
  },
  getById: mock(async () => null),
  findActiveByWorkflow: () => {
    throw new Error('Unexpected isolation lookup');
  },
  create: () => {
    throw new Error('Unexpected isolation creation');
  },
  updateStatus: () => {
    throw new Error('Unexpected isolation update');
  },
  readCheckoutHolder: () => {
    throw new Error('Unexpected holder read');
  },
  withCheckoutRemoval: async () => {
    throw new Error('Unexpected worktree removal');
  },
  updateMetadata: () => {
    throw new Error('unused');
  },
  countActiveByCodebase: () => {
    throw new Error('Unexpected isolation count');
  },
};
export const mockPersistWorkflowEvent = mock<
  WorkflowOperationsDeps['store']['persistWorkflowEvent']
>(async () => undefined);
export const store: WorkflowOperationsDeps['store'] = {
  persistWorkflowEvent: mockPersistWorkflowEvent,
  getCodebase: async () => null,
  getWorkflowRun: mockGetWorkflowRun,
  listWorkflowRuns: mockListWorkflowRuns,
  listUnfinishedRuns: async () => [],
  findWorkflowRunsByIdPrefix: async () => [],
  cancelWorkflowRun: mockCancelWorkflowRun,
  requestOperatorPause: async () => {
    throw new Error('Unexpected requestOperatorPause');
  },
  requestRunStop: mockRequestRunStop,
  setRunHold: mockSetRunHold,
  // The holds this file's stops set, as a store reports them.
  listHolds: async () => ({
    holds: await Promise.all(
      mockSetRunHold.mock.results.flatMap(({ type, value }) => (type === 'return' ? [value] : []))
    ),
    allows: [],
  }),
  cancelResumableRunsForConversation: mockCancelResumableRunsForConversation,
  listResumableRunsForConversation: mockListResumableRunsForConversation,
  getWorkflowRunsByIds: async () => [],
  listUsageHistories: async () => new Map(),
  findChildRuns: mockFindChildRuns,
  getRunAncestry: mockGetRunAncestry,
  answerAttentionWait: async () => {
    throw new Error('Unexpected answerAttentionWait');
  },
  failWorkflowRun: mockFailWorkflowRun,
  updateWorkflowRun: mockUpdateWorkflowRun,
};
export const operationsDeps: WorkflowOperationsDeps = {
  getUserRole: async () => undefined,
  store,
  hostStore: { isolation: isolationStore },
  requestDetachedRunStop: mockRequestDetachedRunStop,
  isRunOwnedByThisProcess,
  probeRunOwner,
  reclaimRunWorktree: async () => ({ warnings: [] }),
  reclaimContainerEnv: mockReclaimContainerEnv,
  releaseRunResources: mockReleaseRunResources,
};
export const {
  getWorkflowStatus,
  resumeWorkflow,
  abandonWorkflow,
  cancelWorkflow,
  abandonResumableRunsForConversation,
} = createWorkflowOperations(operationsDeps);
// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export function makePausedRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id: 'run-1',
    workflow_name: 'test-workflow',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: 'test',
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'review',
        kind: 'attention',
        waitingSince: '2026-01-01T00:00:00.000Z',
        message: 'Please review',
        pauseId: 'pause-1',
        form: 'approval',
      },
    },
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: '/workspace/worktree',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    ...overrides,
  };
}

/**
 * A paused run whose recorded owner is this process, which is not executing it, with a
 * scratch checkout on disk under `outputRoot`.
 */
export function makeRunWithScratch(
  outputRoot: string,
  overrides: Partial<WorkflowRun> = {}
): { run: WorkflowRun; checkout: string } {
  const run = makePausedRun({
    output_root: outputRoot,
    ...overrides,
    metadata: {
      ...makePausedRun().metadata,
      execution_owner: { host: hostname(), pid: process.pid, uid: process.getuid?.() },
      ...overrides.metadata,
    },
  });
  const checkout = join(getRunScratchDir(getRunArtifactsDirForRoot(outputRoot, run.id)), 'repro');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  return { run, checkout };
}

export function makeDashboardRun(overrides: Partial<ListedWorkflowRun> = {}): ListedWorkflowRun {
  return {
    ...makePausedRun(),
    codebase_name: 'Archon',
    item_key: null,
    item_title: null,
    start_origin: null,
    platform_type: 'cli',
    worker_platform_id: null,
    parent_platform_id: null,
    active_nodes: [],
    queued_nodes: [],
    ...overrides,
  };
}
