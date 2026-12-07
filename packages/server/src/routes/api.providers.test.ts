import { describe, test, expect, mock, spyOn, beforeEach, afterEach } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import {
  EFFORT_LADDER,
  ProviderDiagnosticError,
  type ProviderModelList,
  type ProviderModelListRequest,
} from '@archon/provider-contract';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { ConfigParseError, InvalidConfigError } from '@archon/core/config';
import * as configLoader from '@archon/core/config/config-loader';
import * as providerKeys from '@archon/core/db/user-provider-key-store';
import * as users from '@archon/core/db/users';
import { webAuthHeaderName } from '../auth/config';
import {
  makeDiscoverWorkflowsMock,
  makeLoaderMock,
  makeCommandValidationMock,
  makeListDashboardRunsMock,
} from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must be before dynamic imports
// ---------------------------------------------------------------------------

const mockLoadConfig = mock(async () => ({
  assistants: { claude: { model: 'sonnet' } },
  worktree: { baseBranch: 'main' },
}));
const mockGetDatabaseType = mock(() => 'sqlite' as const);
const mockUpdateGlobalConfig = mock(async (_updates: unknown) => {});
const mockApiWarn = mock((_bindings: unknown, _event: string) => undefined);

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: mockGetDatabaseType,
  loadConfig: mockLoadConfig,
  ProjectRegistrationError: class ProjectRegistrationError extends Error {},
  inspectProjectBaseBranch: mock(async () => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })),
  cloneRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  registerRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  ConversationNotFoundError: class ConversationNotFoundError extends Error {
    constructor(id: string) {
      super(`Conversation not found: ${id}`);
      this.name = 'ConversationNotFoundError';
    }
  },
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
  toSafeConfig: (config: unknown) => config,
  generateTitleForUser: mock(async () => {}),
  resolveTitleRequest: mock(async () => ({ provider: 'claude', options: {} })),
  updateGlobalConfig: mockUpdateGlobalConfig,
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
}));

mock.module('@archon/paths', () => ({
  canonicalizeProjectPath: async (path: string) => path,
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mockApiWarn,
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
  isDocker: mock(() => false),
}));

mock.module('@archon/workflows/workflow-discovery', makeDiscoverWorkflowsMock);
mock.module('@archon/workflows/loader', makeLoaderMock);
mock.module('@archon/workflows/command-validation', makeCommandValidationMock);
mock.module('@archon/workflows/defaults', () => ({
  BUNDLED_WORKFLOWS: {},
  BUNDLED_COMMANDS: {},
  isBinaryBuild: mock(() => false),
}));

mock.module('@archon/git', () => ({
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  findConversationByPlatformId: mock(async () => null),
  listConversations: mock(async () => []),
  getOrCreateConversation: mock(async () => null),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));
mock.module('@archon/core/db/codebases', () => ({
  listCodebases: mock(async () => []),
  getCodebase: mock(async () => null),
  deleteCodebase: mock(async () => {}),
}));
mock.module('@archon/core/db/isolation-environments', () => ({
  withCheckoutRemoval: mock(),
  listByCodebase: mock(async () => []),
  listByCodebaseWithAge: mock(async () => []),
  updateStatus: mock(async () => {}),
}));
mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  listWorkflowRuns: mock(async () => []),
  listDashboardRuns: makeListDashboardRunsMock(),
  getWorkflowRun: mock(async () => null),
  cancelWorkflowRun: mock(async () => {}),
  getWorkflowRunByWorkerPlatformId: mock(async () => null),
  getRunningWorkflows: mock(async () => []),
}));
mock.module('@archon/core/db/workflow-events', () => ({
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  listWorkflowEvents: mock(async () => []),
}));
mock.module('@archon/core/db/messages', () => ({
  addMessage: mock(async () => null),
  listMessages: mock(async () => []),
}));
mock.module('@archon/core/db/env-vars', () => ({
  getEnvVars: mock(async () => []),
  getEnvVarKeys: mock(async () => []),
  setEnvVar: mock(async () => {}),
  deleteEnvVar: mock(async () => {}),
}));
mock.module('@archon/core/utils/commands', () => ({
  findCommandFiles: mock(async () => []),
}));

// Bootstrap registry after mocks
clearRegistry();
registerBuiltinProviders();

import { registerApiRoutes } from './api';
import { providerListResponseSchema } from './schemas/provider.schemas';

type Hono = InstanceType<typeof OpenAPIHono>;

function makeApp(): Hono {
  const app = new OpenAPIHono();
  const mockWebAdapter = {
    setConversationDbId: mock(() => {}),
    emitSSE: mock(async () => {}),
    emitLockEvent: mock(async () => {}),
  } as unknown as WebAdapter;
  const mockLockManager = {
    acquireLock: mock(async (_id: string, fn: () => Promise<void>) => {
      await fn();
      return { status: 'started' };
    }),
    getStats: mock(makeIdleLockStats),
  } as unknown as ConversationLockManager;
  registerApiRoutes(app, mockWebAdapter, mockLockManager);
  return app;
}

describe('GET /api/providers/{providerId}/model-catalog', () => {
  const listModels = mock(
    async (_request: ProviderModelListRequest): Promise<ProviderModelList> => ({ models: [] })
  );

  beforeEach(() => {
    listModels.mockReset();
    listModels.mockResolvedValue({ models: [] });
    mockApiWarn.mockClear();
    const original = getRegistration('codex');
    const { modelCatalogContext: _context, ...capabilities } = original.capabilities;
    registerProvider({
      ...original,
      id: 'catalog-test',
      capabilities,
      factory: () => ({ ...original.factory(), listModels }),
    });
  });

  afterEach(() => {
    clearRegistry();
    registerBuiltinProviders();
  });

  test('returns install catalog metadata on a solo install without allowing response caching', async () => {
    listModels.mockResolvedValue({ models: [{ id: 'gpt-6.2-sol', effortLevels: ['high'] }] });
    const response = await makeApp().request(
      '/api/providers/catalog-test/model-catalog?scope=install'
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      status: 'ready',
      source: 'catalog',
      credentialScope: 'install',
      models: [{ id: 'gpt-6.2-sol', effortLevels: ['high'] }],
    });
  });

  test('checks identity for the personal catalog before asking the provider', async () => {
    const response = await makeApp().request(
      '/api/providers/catalog-test/model-catalog?scope=user'
    );
    expect(response.status).toBe(401);
    expect(listModels).not.toHaveBeenCalled();
  });

  test('returns a distinct catalog for an authenticated user and reports an unusable personal credential', async () => {
    const original = getRegistration('codex');
    registerProvider({
      ...original,
      id: 'scoped-catalog-test',
      factory: () => ({ ...original.factory(), listModels }),
    });
    const config = spyOn(configLoader, 'loadConfig').mockResolvedValue({
      botName: 'Archon',
      assistant: undefined,
      assistants: { claude: {}, codex: {} },
      streaming: {},
      attentionNotices: [],
      concurrency: { maxConversations: 10 },
      workflows: { autoResumeOnQuotaReset: true },
      commands: { autoLoad: true },
      defaults: { loadDefaultCommands: true, loadDefaultWorkflows: true },
    });
    const user = spyOn(users, 'findOrCreateUserByPlatformIdentity').mockResolvedValue({
      id: 'catalog-user',
      display_name: null,
      email: null,
      role: 'member',
      created_at: new Date(0),
      updated_at: new Date(0),
    });
    const connections = spyOn(providerKeys, 'listUserProviderKeys').mockResolvedValue([
      { provider: 'openai', kind: 'api_key', label: null },
    ]);
    const credential = spyOn(providerKeys, 'getDecryptedProviderCredential').mockResolvedValue({
      state: 'usable',
      source: 'archon',
      credential: { kind: 'api_key', apiKey: 'personal-catalog-key' },
    });
    listModels.mockImplementation(async request => ({
      source: 'runtime',
      models: [
        { id: request.env?.CODEX_API_KEY === 'personal-catalog-key' ? 'personal' : 'install' },
      ],
    }));
    try {
      const app = makeApp();
      const headers = { [webAuthHeaderName()]: 'caller-identity' };
      const catalog = '/api/providers/scoped-catalog-test/model-catalog';
      for (const [scope, id] of [
        ['user', 'personal'],
        ['install', 'install'],
      ] as const) {
        const response = await app.request(`${catalog}?scope=${scope}`, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          status: 'ready',
          source: 'runtime',
          credentialScope: scope,
          models: [{ id }],
        });
      }
      expect(credential.mock.calls).toEqual([['catalog-user', 'openai']]);

      credential.mockResolvedValueOnce({
        state: 'unusable',
        source: 'archon',
        evidence: 'private evidence',
      });
      const failure = await app.request(`${catalog}?scope=user`, { headers });
      expect(failure.status).toBe(200);
      expect(await failure.json()).toEqual({
        status: 'unavailable',
        reason: 'query_failed',
      });
      expect(listModels).toHaveBeenCalledTimes(2);
    } finally {
      config.mockRestore();
      user.mockRestore();
      connections.mockRestore();
      credential.mockRestore();
    }
  });

  test.each([
    { error: new Error('vendor returned sample-secret'), diagnostic: {} },
    {
      error: new ProviderDiagnosticError('binary_not_executable', 'sample-secret'),
      diagnostic: { diagnosticCode: 'binary_not_executable' },
    },
    {
      error: new PluginRemoteError(-32603, 'sample-secret', { detail: 'sample-secret' }),
      diagnostic: { rpcCode: -32603 },
    },
  ])('logs only safe catalog failure evidence for $error.name', async ({ error, diagnostic }) => {
    listModels.mockRejectedValueOnce(error);
    const response = await makeApp().request(
      '/api/providers/catalog-test/model-catalog?scope=install'
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'unavailable', reason: 'query_failed' });
    expect(mockApiWarn).toHaveBeenCalledWith(
      { providerId: 'catalog-test', scope: 'install', reason: 'query_failed', ...diagnostic },
      'providers.model_catalog_failed'
    );
    expect(JSON.stringify(mockApiWarn.mock.calls)).not.toContain('sample-secret');
  });

  test('cancels the HTTP wait while the underlying provider finishes cleanup', async () => {
    const controller = new AbortController();
    const querying = Promise.withResolvers<ProviderModelListRequest>();
    const cleanup = Promise.withResolvers<ProviderModelList>();
    listModels.mockImplementationOnce(request => {
      querying.resolve(request);
      return cleanup.promise;
    });
    const response = makeApp().request('/api/providers/catalog-test/model-catalog?scope=install', {
      signal: controller.signal,
    });
    const request = await querying.promise;
    try {
      controller.abort();
      expect(await (await response).json()).toEqual({
        status: 'unavailable',
        reason: 'query_failed',
      });
      expect(request.signal.aborted).toBe(true);
    } finally {
      cleanup.resolve({ models: [] });
    }
  });

  test('refuses unregistered providers and invalid scopes', async () => {
    const app = makeApp();
    expect((await app.request('/api/providers/missing/model-catalog?scope=install')).status).toBe(
      404
    );
    expect(
      (await app.request('/api/providers/catalog-test/model-catalog?scope=other')).status
    ).toBe(400);
    expect(listModels).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/providers
// ---------------------------------------------------------------------------

describe('GET /api/providers', () => {
  let app: Hono;

  beforeEach(() => {
    app = makeApp();
  });

  test('includes built-in providers', async () => {
    const response = await app.request('/api/providers');
    const body = (await response.json()) as {
      providers: { id: string; builtIn: boolean }[];
    };
    const ids = body.providers.map(p => p.id);
    expect(ids).toContain('claude');
    expect(ids).toContain('codex');
    expect(body.providers.every(p => p.builtIn)).toBe(true);
  });

  test('returns the shared effort ladder for effort-capable providers', async () => {
    const response = await app.request('/api/providers');
    const body = (await response.json()) as {
      providers: { id: string; effortLevels?: string[] }[];
    };
    expect(body.providers.find(provider => provider.id === 'codex')?.effortLevels).toEqual([
      ...EFFORT_LADDER,
    ]);
  });

  test('returns correct shape per provider (no factory or isModelCompatible)', async () => {
    const response = await app.request('/api/providers');
    const body = (await response.json()) as {
      providers: Record<string, unknown>[];
    };
    for (const provider of body.providers) {
      expect(provider).toHaveProperty('id');
      expect(provider).toHaveProperty('displayName');
      expect(provider).toHaveProperty('capabilities');
      expect(provider).toHaveProperty('builtIn');
      // Non-serializable fields must NOT leak
      expect(provider).not.toHaveProperty('factory');
      expect(provider).not.toHaveProperty('isModelCompatible');
    }
  });

  test('preserves absent reporting declarations from older providers', async () => {
    const existing = getRegistration('claude');
    const capabilities = { ...existing.capabilities };
    delete capabilities.tokenReporting;
    delete capabilities.stopReasonReporting;
    delete capabilities.turnCountReporting;
    delete capabilities.resolvedModelReporting;
    registerProvider({ ...existing, id: 'legacy-reporting', capabilities });
    try {
      const response = await app.request('/api/providers');
      const body: unknown = await response.json();
      const parsed = providerListResponseSchema.safeParse(body);
      expect(parsed.success).toBe(true);
      if (!parsed.success) throw parsed.error;
      const legacy = parsed.data.providers.find(provider => provider.id === 'legacy-reporting');
      if (!legacy) throw new Error('Legacy provider missing from response');
      expect(capabilities).toEqual(legacy.capabilities);
      expect(legacy?.capabilities).not.toHaveProperty('tokenReporting');
      expect(legacy?.capabilities).not.toHaveProperty('stopReasonReporting');
      expect(legacy?.capabilities).not.toHaveProperty('turnCountReporting');
      expect(legacy?.capabilities).not.toHaveProperty('resolvedModelReporting');
    } finally {
      clearRegistry();
      registerBuiltinProviders();
    }
  });

  test('reports the different execution metrics available from each provider', async () => {
    const response = await app.request('/api/providers');
    const body = (await response.json()) as {
      providers: { id: string; capabilities: Record<string, unknown> }[];
    };
    expect(body.providers.find(provider => provider.id === 'claude')?.capabilities).toMatchObject({
      tokenReporting: true,
      costReporting: true,
      stopReasonReporting: true,
      turnCountReporting: true,
      resolvedModelReporting: true,
    });
    expect(body.providers.find(provider => provider.id === 'codex')?.capabilities).toMatchObject({
      tokenReporting: true,
      costReporting: false,
      stopReasonReporting: false,
      turnCountReporting: false,
      resolvedModelReporting: false,
    });
  });

  test('capabilities have expected boolean fields', async () => {
    const response = await app.request('/api/providers');
    const body = (await response.json()) as {
      providers: {
        capabilities: Record<string, boolean> & {
          structuredOutput: 'enforced' | 'best-effort' | false;
        };
      }[];
    };
    const caps = body.providers[0].capabilities;
    expect(typeof caps.sessionResume).toBe('boolean');
    expect(typeof caps.mcp).toBe('boolean');
    expect(typeof caps.hooks).toBe('boolean');
    expect(typeof caps.costReporting).toBe('boolean');
    // structuredOutput is the tiered union, not a boolean.
    expect(['enforced', 'best-effort', false]).toContain(caps.structuredOutput);
  });
});

// ---------------------------------------------------------------------------
// Tests: PATCH /api/config/tiers (ungated — solo-OK)
// ---------------------------------------------------------------------------

describe('PATCH /api/config/tiers', () => {
  let app: Hono;

  beforeEach(() => {
    app = makeApp();
    mockUpdateGlobalConfig.mockClear();
  });

  async function patch(tiers: unknown): Promise<Response> {
    return await app.request('/api/config/tiers', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tiers }),
    });
  }

  test('sets a tier → 200 and calls updateGlobalConfig with a clean RawAliasEntry', async () => {
    const res = await patch({ large: { provider: 'claude', model: 'opus', effort: 'high' } });
    expect(res.status).toBe(200);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledTimes(1);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { tiers: Record<string, unknown> };
    expect(arg.tiers.large).toEqual({ provider: 'claude', model: 'opus', effort: 'high' });
  });

  test('unknown provider → 400, no write', async () => {
    const res = await patch({ large: { provider: 'definitely-not-a-provider', model: 'x' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('invalid effort for the provider → 400, no write (not silently dropped)', async () => {
    const res = await patch({ large: { provider: 'claude', model: 'opus', effort: 'extreme' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('effort for a provider without reasoning control → 400, no write', async () => {
    const claude = getRegistration('claude');
    registerProvider({
      ...claude,
      id: 'no-effort',
      capabilities: { ...claude.capabilities, effortControl: false },
    });
    try {
      const res = await patch({
        large: { provider: 'no-effort', model: 'some-model', effort: 'high' },
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Provider 'no-effort' does not support effort");
      expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
    } finally {
      clearRegistry();
      registerBuiltinProviders();
    }
  });

  test('null tier value unsets (passes null through)', async () => {
    const res = await patch({ large: null });
    expect(res.status).toBe(200);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { tiers: Record<string, unknown> };
    expect(arg.tiers.large).toBeNull();
  });

  test('rejects retired thinking config and names effort', async () => {
    const res = await patch({
      small: { provider: 'claude', model: 'haiku', thinking: { level: 'high' } },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('effort:');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('is ungated — succeeds with no auth identity', async () => {
    // No X-Archon-User header, web auth disabled in the harness → still 200.
    const res = await patch({ medium: { provider: 'claude', model: 'sonnet' } });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Tests: PATCH /api/config/aliases (ungated — solo-OK; mirrors /tiers)
// ---------------------------------------------------------------------------

describe('PATCH /api/config/aliases', () => {
  let app: Hono;

  beforeEach(() => {
    app = makeApp();
    mockUpdateGlobalConfig.mockClear();
  });

  async function patch(aliases: unknown): Promise<Response> {
    return await app.request('/api/config/aliases', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliases }),
    });
  }

  test('sets an alias → 200 and calls updateGlobalConfig with a clean entry', async () => {
    const res = await patch({ '@fast': { provider: 'claude', model: 'haiku', effort: 'low' } });
    expect(res.status).toBe(200);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledTimes(1);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { aliases: Record<string, unknown> };
    expect(arg.aliases['@fast']).toEqual({ provider: 'claude', model: 'haiku', effort: 'low' });
  });

  test('reserved tier name as alias → 400, no write', async () => {
    const res = await patch({ large: { provider: 'claude', model: 'opus' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('alias without @ prefix → 400, no write', async () => {
    const res = await patch({ fast: { provider: 'claude', model: 'haiku' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('unknown provider → 400, no write', async () => {
    const res = await patch({ '@fast': { provider: 'definitely-not-a-provider', model: 'x' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('invalid effort for the provider → 400, no write', async () => {
    const res = await patch({ '@fast': { provider: 'claude', model: 'haiku', effort: 'extreme' } });
    expect(res.status).toBe(400);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('null alias value unsets (passes null through)', async () => {
    const res = await patch({ '@fast': null });
    expect(res.status).toBe(200);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { aliases: Record<string, unknown> };
    expect(arg.aliases['@fast']).toBeNull();
  });

  test('rejects retired thinking config and names effort', async () => {
    const res = await patch({
      '@deep': { provider: 'claude', model: 'opus', thinking: { level: 'high' } },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('effort:');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('is ungated — succeeds with no auth identity', async () => {
    const res = await patch({ '@fast': { provider: 'claude', model: 'haiku' } });
    expect(res.status).toBe(200);
  });
});

test('PATCH /api/config/assistants passes an explicit Codex effort clear to the config writer', async () => {
  mockUpdateGlobalConfig.mockClear();
  const body = { assistants: { codex: { modelReasoningEffort: null } } };
  const response = await makeApp().request('/api/config/assistants', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  expect(mockUpdateGlobalConfig).toHaveBeenCalledWith(body, undefined);
});

// ---------------------------------------------------------------------------
// Tests: a config write the loader refuses reaches the caller as a 400
// ---------------------------------------------------------------------------

describe('PATCH /api/config/* refused by config validation', () => {
  let app: Hono;
  const refused = new InvalidConfigError(
    'Invalid model binding config',
    '/home/operator/.archon/config.yaml',
    'tiers.large.model: Required'
  );

  beforeEach(() => {
    app = makeApp();
    mockUpdateGlobalConfig.mockClear();
  });

  afterEach(() => {
    mockUpdateGlobalConfig.mockImplementation(async () => {});
  });

  async function patch(path: string, body: unknown): Promise<Response> {
    return await app.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test.each([
    ['/api/config/assistants', { assistants: { codex: { model: 'gpt-5.6-sol' } } }],
    ['/api/config/tiers', { tiers: { small: { provider: 'claude', model: 'haiku' } } }],
    ['/api/config/aliases', { aliases: { '@fast': { provider: 'claude', model: 'haiku' } } }],
  ])('%s → 400 naming the refused key, without the server path', async (path, body) => {
    mockUpdateGlobalConfig.mockImplementation(async () => {
      throw refused;
    });

    const res = await patch(path, body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Invalid model binding config: tiers.large.model: Required',
    });
  });

  test('a config file the save cannot be made to → 400 saying why, without the server path', async () => {
    mockUpdateGlobalConfig.mockImplementation(async () => {
      throw new ConfigParseError(
        'Global config',
        '/home/operator/.archon/config.yaml',
        'cannot take this change in place.'
      );
    });

    const res = await patch('/api/config/tiers', { tiers: { large: null } });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Global config cannot take this change in place.' });
  });

  test('a genuine write failure stays a 500', async () => {
    mockUpdateGlobalConfig.mockImplementation(async () => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    });

    const res = await patch('/api/config/tiers', {
      tiers: { small: { provider: 'claude', model: 'haiku' } },
    });

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('Permission denied');
  });
});
