// @archon-test-isolated
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { DagResumeSnapshot, IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { CredentialStatus, ProviderRegistry } from '@archon/provider-contract';
import type { StoredCredential } from '../db/user-provider-key-store';
import type { ResolvedCredential } from '../credentials/delivery';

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
const mockPauseWorkflowRun = mock(() => Promise.resolve());
const mockPauseWorkflowRunForWait = mock(() => Promise.resolve());
const mockClearWorkflowWaitContext = mock(() => Promise.resolve({ cleared: true }));

mock.module('../db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  insertWorkflowRun: async (): Promise<never> => {
    throw new Error('Unexpected admission run insert');
  },
  findWorkflowRunsByIdPrefix: mock<IWorkflowStore['findWorkflowRunsByIdPrefix']>(async () => []),
  resolveAndCancelApprovalGate: mock(() => Promise.resolve({ resolved: true })),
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
  pauseWorkflowRun: mockPauseWorkflowRun,
  pauseWorkflowRunForWait: mockPauseWorkflowRunForWait,
  clearWorkflowWaitContext: mockClearWorkflowWaitContext,
  resolveApprovalGate: mock(() => Promise.resolve({ resolved: true })),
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
    unresolvedNodeStarts: new Set(),
    budget: { workUnits: 0, spendUsd: 0 },
    tokens: { input: 0, output: 0 },
    costUsd: 0,
  })
);
mock.module('../db/workflow-events', () => ({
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

// Per-user provider credentials mocks
const mockStoredProviderCredentials = mock<
  (_userId: string) => Promise<{ provider: string; cred: ResolvedCredential }[]>
>(async () => []);
const mockCredentialReader = mock(
  (_userId: string, _delivered: readonly unknown[]) => async (): Promise<ResolvedCredential> => {
    throw new Error('no test reads the stored credential again');
  }
);
mock.module('../db/user-provider-key-store', () => ({
  storedCredentialReader: mockCredentialReader,
  saveUserProviderKey: mock(() => Promise.resolve()),
  getUserProviderKeyRecord: mock(() => Promise.resolve(null)),
  listUserProviderKeys: mock(async (userId: string) =>
    (await mockStoredProviderCredentials(userId)).map(r => ({
      provider: r.provider,
      kind: r.cred.kind,
      label: null,
    }))
  ),
  deleteUserProviderKey: mock(() => Promise.resolve()),
  getDecryptedProviderCredential: mock(
    async (userId: string, provider: string): Promise<StoredCredential> => {
      const row = (await mockStoredProviderCredentials(userId)).find(r => r.provider === provider);
      return row
        ? { state: 'usable', source: 'archon', credential: row.cred }
        : { state: 'not_connected', source: 'archon' };
    }
  ),
  getStoredCredentialStatus: mock(
    async (): Promise<CredentialStatus> => ({ state: 'usable', source: 'archon' })
  ),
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

  describe('provider credential fields', () => {
    beforeEach(() => {
      mockStoredProviderCredentials.mockReset();
      mockStoredProviderCredentials.mockImplementation(async () => []);
    });

    test('getUserProviderCredentials refuses delivery when list query throws', async () => {
      mockStoredProviderCredentials.mockRejectedValueOnce(new Error('db gone'));
      const deps = createWorkflowDeps();
      await expect(
        deps.getUserProviderCredentials?.('u-1', ['pi'], ['openai'], [])
      ).rejects.toThrow('db gone');
    });

    // Regression guard for #2035: enabling the credential vault (auto-key on by
    // default) must be ADDITIVE. An unconnected user yields an empty env bag, so
    // their ambient ANTHROPIC_API_KEY / OPENAI_API_KEY pass through untouched —
    // there is no scrub on the AI-provider path (unlike the GitHub org-token path).
    // A future change that scrubbed ambient provider keys would fail this.
    test('getUserProviderCredentials is additive: an unconnected user gets an empty delivery (no ambient scrub)', async () => {
      mockStoredProviderCredentials.mockResolvedValue([]);
      const deps = createWorkflowDeps();
      const result = await deps.getUserProviderCredentials?.(
        'u-unconnected',
        ['pi'],
        ['openai'],
        []
      );
      expect(result).toEqual({ providers: {}, protectedValues: [] });
    });

    test('getUserProviderCredentials hands a Pi run every connected credential as request data', async () => {
      mockStoredProviderCredentials.mockResolvedValue([
        { provider: 'openrouter', cred: { kind: 'api_key', apiKey: 'or-k' } },
        { provider: 'google', cred: { kind: 'api_key', apiKey: 'g-k' } },
      ]);
      const deps = createWorkflowDeps();
      const result = await deps.getUserProviderCredentials?.(
        'u-1',
        ['pi'],
        ['openrouter', 'google', 'openai'],
        []
      );
      expect(result?.providers).toEqual({
        pi: {
          env: {},
          userCredentials: [
            { vendor: 'openrouter', kind: 'api_key', key: 'or-k' },
            { vendor: 'google', kind: 'api_key', key: 'g-k' },
          ],
          // Pi asks the key store for a grant's current value instead of refreshing it.
          current: expect.any(Function),
        },
      });
      expect(mockCredentialReader).toHaveBeenCalledWith('u-1', [
        { provider: 'openrouter', cred: { kind: 'api_key', apiKey: 'or-k' } },
        { provider: 'google', cred: { kind: 'api_key', apiKey: 'g-k' } },
      ]);
      expect(result?.protectedValues).toEqual(['or-k', 'g-k']);
    });

    test('getUserProviderCredentials protects OAuth secrets without hiding public metadata', async () => {
      mockStoredProviderCredentials.mockResolvedValue([
        {
          provider: 'openai',
          cred: {
            kind: 'oauth',
            oauthApiKey: 'derived-bearer',
            rawCreds: {
              type: 'oauth',
              access: 'access-token',
              refresh: 'refresh-token',
              id_token: 'id-token',
              accountId: 'account-id',
              enterpriseUrl: 'company.ghe.com',
              availableModelIds: ['claude-sonnet-4', 'gpt-5'],
              expires: 123,
            },
          },
        },
      ]);
      const deps = createWorkflowDeps();
      const result = await deps.getUserProviderCredentials?.(
        'u-1',
        ['pi'],
        ['openrouter', 'google', 'openai'],
        []
      );
      expect(result?.protectedValues).toEqual([
        'derived-bearer',
        'access-token',
        'refresh-token',
        'id-token',
      ]);
      expect(result?.protectedValues).not.toContain('oauth');
      expect(result?.protectedValues).not.toContain('account-id');
      expect(result?.protectedValues).not.toContain('company.ghe.com');
      expect(result?.protectedValues).not.toContain('claude-sonnet-4');
      expect(result?.protectedValues).not.toContain('gpt-5');
      // A Pi node reads the subscription as request data; nothing is env or a file.
      expect(result?.providers.pi?.env).toEqual({});
      expect(result?.providers.pi?.userCredentials).toMatchObject([
        {
          vendor: 'openai',
          kind: 'oauth',
          grant: { access: 'access-token', refresh: 'refresh-token' },
        },
      ]);
    });
  });
});

describe('required workflow credential delivery', () => {
  test('decrypts only the required vendor and prefers its canonical row over a legacy row', async () => {
    const db = await import('../db/user-provider-key-store');
    const decrypt = db.getDecryptedProviderCredential as ReturnType<typeof mock>;
    decrypt.mockClear();
    mockStoredProviderCredentials.mockResolvedValue([
      { provider: 'claude', cred: { kind: 'api_key', apiKey: 'legacy' } },
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'canonical' } },
      { provider: 'openai', cred: { kind: 'api_key', apiKey: 'unused-dead' } },
    ]);
    const result = await createWorkflowDeps().getUserProviderCredentials?.(
      'u',
      ['pi'],
      ['anthropic'],
      []
    );
    expect(decrypt.mock.calls).toEqual([['u', 'anthropic']]);
    expect(result?.providers.pi?.userCredentials).toEqual([
      { vendor: 'anthropic', kind: 'api_key', key: 'canonical' },
    ]);
    expect(result?.protectedValues).not.toContain('unused-dead');
  });

  test('checks a legacy connection when no canonical row exists', async () => {
    const db = await import('../db/user-provider-key-store');
    const status = db.getStoredCredentialStatus as ReturnType<typeof mock>;
    status.mockClear();
    mockStoredProviderCredentials.mockResolvedValue([
      { provider: 'codex', cred: { kind: 'oauth', oauthApiKey: 'legacy', rawCreds: {} } },
    ]);
    const stored = await createWorkflowDeps().getUserProviderCredential?.('u', 'openai');
    expect(stored?.kind).toBe('oauth');
    expect(status).not.toHaveBeenCalled();
    expect(await stored?.getStatus()).toEqual({ state: 'usable', source: 'archon' });
    expect(status).toHaveBeenCalledWith('u', 'codex');
  });

  test('a connection deleted between preflight and delivery refuses ambient fallback', async () => {
    mockStoredProviderCredentials.mockResolvedValue([
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'selected-key' } },
    ]);
    const deps = createWorkflowDeps();
    const stored = await deps.getUserProviderCredential?.('u', 'anthropic');
    expect(stored?.kind).toBe('api_key');
    expect(await stored?.getStatus()).toMatchObject({ state: 'usable' });
    mockStoredProviderCredentials.mockResolvedValue([]);
    await expect(
      deps.getUserProviderCredentials?.('u', ['pi'], ['anthropic'], ['anthropic'])
    ).rejects.toMatchObject({
      vendor: 'anthropic',
      status: { state: 'not_connected', source: 'archon' },
    });
  });

  test('a connection deleted during its delivery read also refuses ambient fallback', async () => {
    const db = await import('../db/user-provider-key-store');
    mockStoredProviderCredentials.mockResolvedValue([
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'selected-key' } },
    ]);
    (db.getDecryptedProviderCredential as ReturnType<typeof mock>).mockResolvedValueOnce({
      state: 'not_connected',
      source: 'archon',
    });
    await expect(
      createWorkflowDeps().getUserProviderCredentials?.('u', ['pi'], ['anthropic'], ['anthropic'])
    ).rejects.toMatchObject({
      vendor: 'anthropic',
      status: { state: 'not_connected', source: 'archon' },
    });
  });

  test('a required stored failure throws a secret-free typed refusal', async () => {
    const db = await import('../db/user-provider-key-store');
    mockStoredProviderCredentials.mockResolvedValue([
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'planted-secret' } },
    ]);
    (db.getDecryptedProviderCredential as ReturnType<typeof mock>).mockResolvedValueOnce({
      state: 'unusable',
      source: 'archon',
      evidence: 'cannot read',
    });
    const attempt = createWorkflowDeps().getUserProviderCredentials?.(
      'u',
      ['pi'],
      ['anthropic'],
      []
    );
    await expect(attempt).rejects.toMatchObject({
      vendor: 'anthropic',
      status: { state: 'unusable', evidence: 'cannot read' },
    });
    await expect(attempt).rejects.not.toThrow('planted-secret');
  });
});
