/**
 * Shared scaffolding for the `executor.*.test.ts` files beside executor.ts, which drive
 * executeWorkflow() — the top-level orchestration the inner dag-executor tests cannot reach.
 *
 * Importing this module replaces `@archon/paths`, `@archon/git`, `./dag-executor`, `./logger`
 * and `./event-emitter` with test doubles and registers the built-in providers, so an
 * importing test file must start with `// @archon-test-isolated` (mock.module is
 * process-global and irreversible). Call `resetExecutorMocks` in each file's `beforeEach`.
 */
import { mock, type Mock } from 'bun:test';
import { join, relative } from 'path';
import * as realStorage from '@archon/paths/archon-paths';
import {
  clearRegistry,
  getProviderCapabilities,
  providerRegistry,
  registerProvider,
} from '@archon/providers';
import type { RemoteChoice } from '@archon/git';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import type { WorkflowEmitterEvent } from '../event-emitter';
import type { IWorkflowPlatform, WorkflowConfig, WorkflowDeps } from '../deps';
import { executeWorkflow, type ExecuteWorkflowOptions } from '../executor';
import { resolveWorkflow } from '../graph-plan';
import type { ResolvedWorkflow, WorkflowDefinition, WorkflowRun } from '../schemas';
import type { CheckoutObservation } from '../schemas/checkout-observation';
import type {
  CheckoutClaimedRun,
  IWorkflowStore,
  ObservabilityEventInput,
  PersistedNodeOutput,
} from '../store';
import { workflowStoreDouble } from '../test-utils';
import { substituteWorkflowVariables } from '../workflow-variables';

// --- Mock logger ---
export const mockLogFn = mock(() => undefined);
export const mockLogger = {
  info: mockLogFn,
  warn: mockLogFn,
  error: mockLogFn,
  debug: mockLogFn,
  trace: mockLogFn,
  fatal: mockLogFn,
  child: mock(() => mockLogger),
  bindings: mock(() => ({ module: 'test' })),
  isLevelEnabled: mock(() => true),
  level: 'info',
};

/** The data of every `event` the executor logged under the shared mock logger. */
export function logged(event: string): unknown[] {
  return (mockLogFn.mock.calls as unknown[][])
    .filter(call => call[1] === event)
    .map(call => call[0]);
}

// Telemetry is fire-and-forget; hoisted so tests can assert what the executor reports.
export const mockCaptureWorkflowInvoked = mock<
  typeof import('@archon/paths').captureWorkflowInvoked
>(_props => undefined);
export const mockCaptureWorkflowTerminal = mock<
  typeof import('@archon/paths').captureWorkflowTerminal
>(_props => undefined);

const realGetProjectStoragePaths = realStorage.getProjectStoragePaths;
const realGetStoragePathsForRoot = realStorage.getStoragePathsForRoot;
const realGetArchonWorkspacesPath = realStorage.getArchonWorkspacesPath;
/** Root of the fake workspace tree, this suite's ARCHON_HOME; joined so win32 separators match. */
export const WS = join('/tmp', 'ws');

function fakeGetProjectStoragePaths(
  key: realStorage.ProjectStorageKey
): ReturnType<typeof realGetStoragePathsForRoot> {
  const root = join(
    WS,
    relative(realGetArchonWorkspacesPath(), realGetProjectStoragePaths(key).root)
  );
  return realGetStoragePathsForRoot(root);
}
/** A path under the storage root of an unregistered `cwd`. */
export function cwdPath(cwd: string, ...segments: string[]): string {
  return join(fakeGetProjectStoragePaths({ kind: 'cwd', cwd }).root, ...segments);
}

mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  parseOwnerRepo: mock(realStorage.parseOwnerRepo),
  resolveRepoProjectIdentity: mock(realStorage.resolveRepoProjectIdentity),
  resolveProjectStorageKey: mock(realStorage.resolveProjectStorageKey),
  getProjectStoragePaths: mock(fakeGetProjectStoragePaths),
  getStoragePathsForRoot: mock(realGetStoragePathsForRoot),
  isInsideArchonHome: mock((candidate: string) => candidate.startsWith(WS)),
  slugifyFolderName: mock((name: string) => name),
  getScopeArtifactsPath: mock((root: string, wf: string, scope: string) =>
    join(root, 'scopes', wf, scope)
  ),
  captureWorkflowInvoked: mockCaptureWorkflowInvoked,
  captureWorkflowTerminal: mockCaptureWorkflowTerminal,
  isTelemetryDisabled: () => true,
}));

export const mockGetDefaultBranch = mock(async () => 'main');
export const mockChooseRemote = mock(
  async (): Promise<RemoteChoice> => ({ kind: 'remote', name: 'origin' })
);
mock.module('@archon/git', () => ({
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  removeSafeDirectory: mock(async () => undefined),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  isAncestor: mock(async () => false),
  getDefaultBranch: mockGetDefaultBranch,
  chooseRemote: mockChooseRemote,
  toRepoPath: mock((p: string) => p),
  // The checkout baseline of a container run probes the container through here. Tests use
  // container ids that do not exist, so answer the way a real `docker exec` would.
  execFileAsync: mock(async () => {
    throw new Error('Error response from daemon: No such container');
  }),
}));

type ExecuteDagWorkflow = typeof import('../dag-executor').executeDagWorkflow;
export const mockExecuteDagWorkflow = mock<ExecuteDagWorkflow>(async () => undefined);
mock.module('../dag-executor', () => ({ executeDagWorkflow: mockExecuteDagWorkflow }));

/** The options of the `index`th DAG execution. */
export function dagCall(index = 0): Parameters<ExecuteDagWorkflow>[0] | undefined {
  return mockExecuteDagWorkflow.mock.calls[index]?.[0];
}

mock.module('../logger', () => ({
  logNotice: mock(async () => undefined),
  logWorkflowStart: mock(async () => undefined),
  logWorkflowResume: mock(async () => undefined),
  logWorkflowError: mock(async () => undefined),
}));

export const mockEmitter = {
  registerRun: mock(() => undefined),
  unregisterRun: mock(() => undefined),
  emit: mock((_event: WorkflowEmitterEvent) => undefined),
};
mock.module('../event-emitter', () => ({ getWorkflowEventEmitter: mock(() => mockEmitter) }));

clearRegistry();
registerBuiltinProviders();
registerCommunityProviders();
// A provider with no reasoning control, as a community plugin may declare.
registerProvider({
  id: 'no-effort',
  displayName: 'no-effort',
  builtIn: false,
  capabilities: { ...getProviderCapabilities('claude'), effortControl: false },
  credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
  parseConfig: raw => raw,
  factory: () => {
    throw new Error('the executor tests mock deps.getAgentProvider');
  },
});

export function resetExecutorMocks(): void {
  mockLogFn.mockClear();
  mockEmitter.registerRun.mockClear();
  mockEmitter.unregisterRun.mockClear();
  mockEmitter.emit.mockClear();
  mockCaptureWorkflowInvoked.mockClear();
  mockCaptureWorkflowTerminal.mockClear();
  mockGetDefaultBranch.mockClear();
  mockGetDefaultBranch.mockImplementation(async () => 'main');
  mockChooseRemote.mockClear();
  mockChooseRemote.mockImplementation(async () => ({ kind: 'remote', name: 'origin' }));
  mockExecuteDagWorkflow.mockClear();
  mockExecuteDagWorkflow.mockImplementation(async () => undefined);
}

/** The mock behind a fake's method, typed for reading its calls. */
export function mocked<T extends (...args: never[]) => unknown>(fn: T): Mock<T> {
  return fn as unknown as Mock<T>;
}

const unexpected = (name: string) => () => {
  throw new Error(`Unexpected ${name}`);
};

export function makeStore(overrides: Partial<IWorkflowStore> = {}): IWorkflowStore {
  return workflowStoreDouble<IWorkflowStore>(
    {
      listSkippedItemStarts: mock(async () => []),
      listWithdrawnItemStarts: mock(async () => []),
      listUnfinishedRuns: mock(async () => []),
      releasePausedRunSlot: mock(async () => ({ released: false })),
      findWorkflowRunsByIdPrefix: mock(async () => []),
      findChildRuns: mock(async () => []),
      listHolds: mock(async () => ({ holds: [], allows: [] })),
      getRunAncestry: mock(async () => []),
      createWorkflowRun: mock(async () => makeRun()),
      listCheckoutPaths: mock(async () => []),
      claimPendingWorkflowRun: mock(async () => ({ ...makeRun(), checkoutShared: false })),
      pendingRunSlotFull: mock(async () => false),
      recordWorkflowRunCheckoutBaseline: mock(
        async (_id: string, baseline: CheckoutObservation) => baseline
      ),
      updateWorkflowRunMetadataIfRunning: mock<
        IWorkflowStore['updateWorkflowRunMetadataIfRunning']
      >(async () => true),
      updateWorkflowRunMetadataIfPending: mock<
        IWorkflowStore['updateWorkflowRunMetadataIfPending']
      >(async () => true),
      recordPendingRunConversation: mock<IWorkflowStore['recordPendingRunConversation']>(
        async () => true
      ),
      updateWorkflowRun: mock(async () => undefined),
      failWorkflowRun: mock(async () => ({ failed: true })),
      getWorkflowRun: mock(async () => ({ ...makeRun(), status: 'completed' as const })),
      getWorkflowRunStatus: mock(async () => 'completed' as const),
      setToolCallAttention: mock(async () => true),
      createWorkflowEvent: mock(async () => undefined),
      persistWorkflowEvent: mock(async () => undefined),
      persistWorkflowEventIfRunning: mock(async () => ({ persisted: true })),
      listProviderEvents: mock(async () => []),
      getDagResumeSnapshot: mock(async () => ({
        completedNodeOutputs: new Map(),
        fanOutSnapshots: new Map(),
        failedNodes: new Map(),
        budget: { workUnits: 0, spendUsd: 0 },
        tokens: { input: 0, output: 0 },
        costUsd: 0,
      })),
      resumeWorkflowRun: mock(async () => makeRun()),
      recoverCancelledFanOutRun: mock(async () => makeRun()),
      getCodebase: mock(async () => null),
      getCodebaseEnvVars: mock(async () => ({})),
      updateWorkflowActivity: mock(async () => undefined),
      recordOwnerSeen: mock(async () => undefined),
      completeWorkflowRun: mock(async () => ({ startReceipts: [] })),
      pauseWorkflowRunForWait: mock(async () => undefined),
      clearWorkflowWaitContext: mock(
        async (id: string, _wait: unknown, completion: { stepName: string }) => ({
          cleared: true as const,
          nodeEvent: {
            workflow_run_id: id,
            event_type: 'node_completed' as const,
            step_name: completion.stepName,
            data: {},
          },
        })
      ),
      claimWriteback: mock(async () => ({ claimed: true })),
      releaseWritebackClaim: mock(async () => undefined),
      // A refusal cancels a pending row, which a store with no other writer always wins.
      cancelWorkflowRun: mock(async () => ({ cancelled: true })),
      cancelFanOutRun: mock(async () => ({ cancelled: false })),
      listWorkflowNodeSessions: mock(async () => []),
      listWorkflowRunNodeSessions: mock(async () => []),
      upsertWorkflowRunNodeSession: mock(async () => undefined),
      upsertWorkflowNodeSession: mock(async () => undefined),
      ...overrides,
    },
    method => mock(unexpected(method))
  );
}

/** The data of every `type` event the run wrote through `createWorkflowEvent`. */
export function recordedEvents(store: IWorkflowStore, type: string): ObservabilityEventInput[] {
  return mocked(store.createWorkflowEvent)
    .mock.calls.map(([event]) => event)
    .filter(event => event.event_type === type);
}

export function makePlatform(): IWorkflowPlatform {
  return {
    sendMessage: mock(async () => undefined),
    getPlatformType: mock(() => 'test' as const),
  } as unknown as IWorkflowPlatform;
}

/** A platform that spells commands the way the CLI adapter does. */
export function makeCliPlatform(): IWorkflowPlatform {
  return {
    ...makePlatform(),
    getPlatformType: mock(() => 'cli' as const),
    formatWorkflowCommand: (command: string) => `archon workflow ${command}`,
  } as unknown as IWorkflowPlatform;
}

export function sentMessages(platform: IWorkflowPlatform): string[] {
  return mocked(platform.sendMessage).mock.calls.map(call => String(call[1]));
}

/** The repository config `makeDeps` loads, with `overrides` on top. */
export function configWith(overrides: Partial<WorkflowConfig> = {}): WorkflowDeps['loadConfig'] {
  return mock(
    async (): Promise<WorkflowConfig> => ({
      assistant: 'claude',
      assistants: { claude: {}, codex: {} },
      baseBranch: '',
      commands: { folder: '' },
      ...overrides,
    })
  );
}

export function makeDeps(store?: IWorkflowStore): WorkflowDeps {
  return {
    providers: providerRegistry,
    store: store ?? makeStore(),
    // No vendor stores a credential: providers authenticate natively unless a test selects one.
    selectRunCredential: mock(async () => ({ state: 'native' as const })),
    loadConfig: configWith(),
    getAgentProvider: mock(() => ({
      run: mock(async () => undefined),
      checkCredential: mock(async () => ({ state: 'not_checked', source: 'native' })),
    })),
  } as unknown as WorkflowDeps;
}

export function makeWorkflow(overrides: Partial<WorkflowDefinition> = {}): ResolvedWorkflow {
  return resolveWorkflow({
    name: 'test-workflow',
    description: 'Test',
    nodes: [{ id: 'node1', kind: 'agent', source: { kind: 'inline', prompt: 'Do something' } }],
    ...overrides,
  });
}

export function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id: 'run-123',
    workflow_name: 'test-workflow',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: 'test message',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    adopted_from_run_id: null,
    ...overrides,
  };
}

/** The options that continue `run` with these nodes already completed. */
export function resumeOf(
  run: CheckoutClaimedRun,
  completed: [string, PersistedNodeOutput][] = []
): { preCreatedRun: CheckoutClaimedRun; priorCompletedNodes: Map<string, PersistedNodeOutput> } {
  return { preCreatedRun: run, priorCompletedNodes: new Map(completed) };
}

export const repoCodebase = {
  id: 'cb-repo',
  name: 'acme/widget',
  repository_url: 'https://github.com/acme/widget',
  default_cwd: '/repos/widget',
  storage_key: null,
  kind: 'repo' as const,
};

/** A start in container `envId`, whose pending run records it as its caller must. */
export function containerStart(
  envId = 'env-x',
  backend = containerBackend()
): Required<Pick<ExecuteWorkflowOptions, 'preCreatedRun' | 'execContext' | 'container'>> {
  return {
    preCreatedRun: makeRun({
      status: 'pending',
      metadata: { isolation: 'container', isolation_env_id: envId },
    }),
    execContext: { kind: 'container', containerId: 'cid' },
    container: { envId, writeBack: 'approve', backend },
  };
}

export function containerBackend(): NonNullable<ExecuteWorkflowOptions['container']>['backend'] {
  return {
    suspend: mock(async () => undefined),
    prepareSuspend: mock(async () => mock(async () => undefined)),
    finalize: mock(async () => ({ requiresApproval: false })),
    finalizeForApproval: mock(async () => ({
      requiresApproval: false,
      reviewDigest: 'summary-digest',
    })),
    applyChanges: mock(async () => ({ filesApplied: 0, filesDeleted: 0, warnings: [] })),
    discardChanges: mock(async () => undefined),
    destroy: mock(async () => undefined),
  };
}

/** Arranges for the next DAG execution to report what `$ADOPTED_RUN_DIR` resolves to. */
export function captureAdoptedRunDir(): () => string {
  let substituted = '';
  mockExecuteDagWorkflow.mockImplementationOnce(async () => {
    substituted = substituteWorkflowVariables(
      'Read $ADOPTED_RUN_DIR/report.md',
      'run-123',
      'msg',
      '/artifacts',
      'main',
      'docs'
    );
    return undefined;
  });
  return () => substituted;
}

export interface StartInput {
  deps?: WorkflowDeps;
  /** The store of default deps; ignored when `deps` is given. */
  store?: IWorkflowStore;
  platform?: IWorkflowPlatform;
  conversationId?: string;
  cwd?: string;
  workflow?: ResolvedWorkflow;
  message?: string;
  origin?: Parameters<typeof executeWorkflow>[6];
  options?: ExecuteWorkflowOptions;
}

/** executeWorkflow with this suite's defaults for every argument a test does not name. */
export function startWorkflow(input: StartInput = {}): ReturnType<typeof executeWorkflow> {
  return executeWorkflow(
    input.deps ?? makeDeps(input.store),
    input.platform ?? makePlatform(),
    input.conversationId ?? 'conv-1',
    input.cwd ?? '/tmp',
    input.workflow ?? makeWorkflow(),
    input.message ?? 'msg',
    input.origin ?? { conversationId: 'db-conv-1' },
    input.options
  );
}
