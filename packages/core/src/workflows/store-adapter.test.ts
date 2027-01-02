// @archon-test-isolated
import { describe, test, expect, mock } from 'bun:test';
import type { DagResumeSnapshot, IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { ProviderRegistry } from '@archon/provider-contract';

// Mock DB modules before importing store-adapter
const mockCreateWorkflowRun = mock(() => Promise.resolve({ id: 'run-1' }));
const mockGetWorkflowRun = mock(() => Promise.resolve(null));
const mockFindChildRuns = mock(() => Promise.resolve([]));
const mockGetRunAncestry = mock(() => Promise.resolve([]));
const mockResumeWorkflowRun = mock(() => Promise.resolve({ id: 'run-1' }));
const mockRecoverCancelledFanOutRun = mock(() => Promise.resolve({ id: 'run-1' }));
const mockUpdateWorkflowRun = mock(() => Promise.resolve());
const mockUpdateWorkflowActivity = mock(() => Promise.resolve());
const mockGetWorkflowRunStatus = mock<(_id: string) => Promise<WorkflowRunStatus | null>>(() =>
  Promise.resolve('running')
);
const mockCompleteWorkflowRun = mock(() => Promise.resolve());
const mockFailWorkflowRun = mock(() => Promise.resolve());
const mockCancelWorkflowRun = mock(() => Promise.resolve());
const mockCancelFanOutRun = mock(() => Promise.resolve());
const mockPauseWorkflowRunForWait = mock(() => Promise.resolve());
const mockClearWorkflowWaitContext = mock(() => Promise.resolve({ cleared: true }));

mock.module('../db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  insertWorkflowRun: async (): Promise<never> => {
    throw new Error('Unexpected admission run insert');
  },
  findWorkflowRunsByIdPrefix: mock<IWorkflowStore['findWorkflowRunsByIdPrefix']>(async () => []),
  cancelResumableRunsForConversation: mock(() => Promise.resolve([])),
  listDashboardRuns: mock(() =>
    Promise.resolve({
      runs: [],
      total: 0,
      counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, pending: 0, paused: 0 },
    })
  ),
  createWorkflowRun: mockCreateWorkflowRun,
  getWorkflowRun: mockGetWorkflowRun,
  getWorkflowRunForAttention: mockGetWorkflowRun,
  findChildRuns: mockFindChildRuns,
  getRunAncestry: mockGetRunAncestry,
  resumeWorkflowRun: mockResumeWorkflowRun,
  recoverCancelledFanOutRun: mockRecoverCancelledFanOutRun,
  updateWorkflowRun: mockUpdateWorkflowRun,
  updateWorkflowRunMetadataIfRunning: mock(async () => true),
  updateWorkflowActivity: mockUpdateWorkflowActivity,
  getWorkflowRunStatus: mockGetWorkflowRunStatus,
  completeWorkflowRun: mockCompleteWorkflowRun,
  failWorkflowRun: mockFailWorkflowRun,
  cancelWorkflowRun: mockCancelWorkflowRun,
  cancelFanOutRun: mockCancelFanOutRun,
  pauseWorkflowRunForWait: mockPauseWorkflowRunForWait,
  clearWorkflowWaitContext: mockClearWorkflowWaitContext,
  claimWriteback: mock(() => Promise.resolve({ claimed: true })),
  releaseWritebackClaim: mock(() => Promise.resolve()),
}));

const mockCreateWorkflowEvent = mock(() => Promise.resolve());
const mockPersistWorkflowEvent = mock(() => Promise.resolve());
const mockPersistWorkflowEventIfRunning = mock(() => Promise.resolve({ persisted: true }));
const mockGetDagResumeSnapshot = mock<(_id: string) => Promise<DagResumeSnapshot>>(() =>
  Promise.resolve({
    completedNodeOutputs: new Map(),
    fanOutSnapshots: new Map(),
    failedNodes: new Map(),
    budget: { workUnits: 0, spendUsd: 0 },
    tokens: { input: 0, output: 0 },
    costUsd: 0,
  })
);
mock.module('../db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  insertWorkflowEvent: mock(() => Promise.resolve()),
  listWorkflowEvents: mock<IWorkflowStore['listWorkflowEvents']>(async () => []),
  listEventsForRuns: mock<IWorkflowStore['listEventsForRuns']>(async () => new Map()),
  createWorkflowEvent: mockCreateWorkflowEvent,
  persistWorkflowEvent: mockPersistWorkflowEvent,
  persistWorkflowEventIfRunning: mockPersistWorkflowEventIfRunning,
  getDagResumeSnapshot: mockGetDagResumeSnapshot,
}));

type StoredCodebase = Awaited<ReturnType<IWorkflowStore['getCodebase']>>;
const mockGetCodebase = mock<(_id: string) => Promise<StoredCodebase>>(() => Promise.resolve(null));
mock.module('../db/codebases', () => ({
  getCodebase: mockGetCodebase,
}));

// Vendor → env-var names consumed by credentials/delivery (#1955). A realistic subset of
// the generated map (incl. HF_TOKEN, the upstream var), each in pi-ai's order: delivery
// writes to the first name.
const mockPiEnvVars: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GEMINI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  huggingface: ['HF_TOKEN'],
  'google-vertex': ['GOOGLE_CLOUD_API_KEY'],
};

const credentialCatalog = await import('../../../providers/src/credential-catalog');
const codexCredentialEnv = await import('../../../providers/src/codex/credential-env');
const { processScopedProviderSettings } = await import(
  '../../../providers/src/maintained-descriptors'
);
const { descriptorRegistration } = await import('../../../providers/src/descriptor-registration');
const { descriptor: piDescriptor } = await import('../../../providers/src/community/pi/descriptor');
// Delivery asks the registry which credentials Pi consumes; the real spec answers.
const piCredentials = descriptorRegistration(piDescriptor, () => {
  throw new Error('these tests never instantiate Pi');
}).credentials;
mock.module('@archon/providers', () => ({
  processScopedProviderSettings,
  CODEX_CREDENTIAL_ENV: codexCredentialEnv.CODEX_CREDENTIAL_ENV,
  providerRegistry: { get: () => undefined, list: () => [] } satisfies ProviderRegistry,
  LEGACY_VENDOR_ALIASES: credentialCatalog.LEGACY_VENDOR_ALIASES,
  normalizeCredentialVendor: credentialCatalog.normalizeCredentialVendor,
  getAgentProvider: mock(() => ({})),
  getRegisteredProviders: mock(() => []),
  getRegistration: mock((provider: string) => ({
    parseConfig: (raw: Record<string, unknown>): Record<string, unknown> => raw,
    ...(provider === 'pi' ? { credentials: piCredentials } : {}),
  })),
  parseProviderRunModel: mock((_provider: string, model: string): string => model),
  isRegisteredProvider: mock((): boolean => false),
  InvalidProviderRunConfigError: class InvalidProviderRunConfigError extends Error {},
  getProviderCapabilities: mock((): { effortControl: boolean } => ({ effortControl: false })),
  PI_PROVIDER_ENV_VARS: mockPiEnvVars,
  piEnvVarNames: (vendor: string): readonly string[] => mockPiEnvVars[vendor] ?? [],
  primaryPiEnvVar: (vendor: string): string | undefined => mockPiEnvVars[vendor]?.[0],
  PI_AMBIENT_VENDORS: ['amazon-bedrock', 'google-vertex'],
}));

mock.module('../config/config-loader', () => ({
  loadConfig: mock(() => Promise.resolve({ assistant: 'claude' })),
  loadRepoConfig: mock(() => Promise.resolve({})),
  loadGlobalConfig: mock(() => Promise.resolve({})),
}));

// The run credential ports are their own module (tested in run-credentials.test.ts); the
// adapter only wires them, so sentinels prove which functions the SQL host hands the engine.
const selectRunCredential = mock(async () => ({ state: 'native' as const }));
const deliverRunCredentials = mock(async () => ({ providers: {}, protectedValues: [] }));
mock.module('../credentials/run-credentials', () => ({
  selectRunCredential,
  deliverRunCredentials,
}));

// github-auth mocks (required by store-adapter imports)
mock.module('../github-auth/config', () => ({
  loadGitHubAppConfig: () => null,
  isPerUserGitHubEnabled: mock(() => false),
}));
const mockGetUserGithubAuthor = mock(async (_userId: string) => ({
  name: 'connected',
  email: '42+connected@users.noreply.github.com',
}));
mock.module('../db/user-github-token-store', () => ({
  getUserGithubAuthor: mockGetUserGithubAuthor,
  getDecryptedAccessToken: mock(() => Promise.resolve(undefined)),
}));
mock.module('../db/env-vars', () => ({
  getCodebaseEnvVars: mock(() => Promise.resolve({})),
  listCodebaseEnvVarNames: mock(() => Promise.resolve([])),
}));
mock.module('../db/workflow-node-sessions', () => ({
  listWorkflowNodeSessions: mock(() => Promise.resolve([])),
  upsertWorkflowNodeSession: mock(() => Promise.resolve()),
  deleteWorkflowNodeSessions: mock<IWorkflowStore['deleteWorkflowNodeSessions']>(() =>
    Promise.resolve({ deleted: 0 })
  ),
}));
mock.module(
  '../db/workflow-run-node-sessions',
  (): {
    listWorkflowRunNodeSessions: () => Promise<never[]>;
    upsertWorkflowRunNodeSession: () => Promise<void>;
  } => ({
    listWorkflowRunNodeSessions: mock((): Promise<never[]> => Promise.resolve([])),
    upsertWorkflowRunNodeSession: mock((): Promise<void> => Promise.resolve()),
  })
);

const { createWorkflowStore, createWorkflowDeps, completedRunWorktreeDeps } = await import(
  './store-adapter'
);

describe('createWorkflowStore', () => {
  test('createWorkflowEvent catches and logs unexpected throws', async () => {
    mockCreateWorkflowEvent.mockRejectedValueOnce(new Error('DB connection lost'));
    const store = createWorkflowStore();
    // Should not throw — the wrapper guarantees the non-throwing contract
    await expect(
      store.createWorkflowEvent({
        workflow_run_id: 'run-1',
        event_type: 'loop_iteration_started',
        step_index: 0,
        step_name: 'test-step',
      })
    ).resolves.toBeUndefined();
  });

  test('delegates durable workflow events to DB without swallowing failures', async () => {
    const event = {
      workflow_run_id: 'run-123',
      event_type: 'fan_out_instances' as const,
      step_name: 'fan',
      data: { instances: [] },
    };
    const store = createWorkflowStore();
    await store.persistWorkflowEvent(event);
    expect(mockPersistWorkflowEvent).toHaveBeenCalledWith(event);

    mockPersistWorkflowEvent.mockRejectedValueOnce(new Error('disk full'));
    await expect(store.persistWorkflowEvent(event)).rejects.toThrow('disk full');
  });
});

describe('createWorkflowDeps', () => {
  test('wires the initiating user author resolver', async () => {
    const deps = createWorkflowDeps();
    expect(await deps.getUserGithubAuthor?.('user-1')).toEqual({
      name: 'connected',
      email: '42+connected@users.noreply.github.com',
    });
    expect(mockGetUserGithubAuthor).toHaveBeenCalledWith('user-1');
  });
  test('SQL and file dependency composition both supply external resource cleanup', () => {
    expect(createWorkflowDeps().releaseRunResources).toEqual(expect.any(Function));
    expect(createWorkflowDeps(createWorkflowStore(), 'files').releaseRunResources).toEqual(
      expect.any(Function)
    );
  });
  test('only the SQL host gets the SQL completed-run worktree release', () => {
    expect(createWorkflowDeps().completedRunWorktree).toEqual({
      assess: expect.any(Function),
      release: expect.any(Function),
      assessChildren: expect.any(Function),
    });
    expect(createWorkflowDeps(createWorkflowStore(), 'files').completedRunWorktree).toBeUndefined();
  });
  test('a completed-run worktree loader failure is a check_failed retention', async () => {
    const worktree = completedRunWorktreeDeps(() => Promise.reject(new Error('module missing')));
    const run = { id: 'run-1' } as Parameters<typeof worktree.assess>[0];
    expect(await worktree.assess(run)).toEqual({
      disposition: 'retained',
      reason: 'check_failed',
      detail: 'module missing',
    });
  });

  test('only the SQL host wires the run credential ports; files hold no stored credentials', () => {
    const deps = createWorkflowDeps();
    expect(deps.selectRunCredential).toBe(selectRunCredential);
    expect(deps.deliverRunCredentials).toBe(deliverRunCredentials);
    const files = createWorkflowDeps(createWorkflowStore(), 'files');
    expect(files.selectRunCredential).toBeUndefined();
    expect(files.deliverRunCredentials).toBeUndefined();
  });
});
