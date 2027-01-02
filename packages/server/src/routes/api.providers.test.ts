import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import {
  EFFORT_LADDER,
  type CredentialStatus,
  type IAgentProvider,
  type ProviderModelCatalog,
} from '@archon/provider-contract';
import type { ProviderModelsRequest } from '@archon/core/services/provider-models';
import { ConfigParseError, InvalidConfigError } from '@archon/core/config';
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
  getArchonWorkspacesPath,
  toSafeConfig: (config: unknown) => config,
  generateTitle: mock(async () => {}),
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

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  canonicalPath: async (path: string) => path,
}));
/** Everything the route logger was handed, to prove a credential never reaches a log. */
const logged: unknown[][] = [];
const record = (...args: unknown[]): void => {
  logged.push(args);
};
mock.module('@archon/paths', () => ({
  createLogger: () => ({
    fatal: mock(record),
    error: mock(record),
    warn: mock(record),
    info: mock(record),
    debug: mock(record),
    trace: mock(record),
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
  getArchonWorkspacesPath,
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
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  isAncestor: mock(async () => false),
  removeSafeDirectory: mock(async () => undefined),
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  findConversationByPlatformId: mock(async () => null),
  listConversations: mock(async () => []),
  getOrCreateConversation: mock(async () => null),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));
mock.module('@archon/core/db/codebases', () => ({
  listCodebaseClaims: mock(async () => []),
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
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  listWorkflowRuns: mock(async () => []),
  listDashboardRuns: makeListDashboardRunsMock(),
  getWorkflowRun: mock(async () => null),
  cancelWorkflowRun: mock(async () => {}),
  getRunningWorkflows: mock(async () => []),
}));
mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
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
// Read before mocking: a mock factory that spread the module would read the mock itself.
const realProviderModels = await import('@archon/core/services/provider-models');
const mockListProviderModels = mock(
  async (_request: ProviderModelsRequest): Promise<ProviderModelCatalog> => ({
    state: 'not_connected',
  })
);
// The rest stays real on purpose: only the Settings entry point is the route's subject.
mock.module('@archon/core/services/provider-models', () => ({
  ...realProviderModels,
  listProviderModels: mockListProviderModels,
}));
const users = { ...(await import('@archon/core/db/users')) };
mock.module('@archon/core/db/users', () => ({
  ...users,
  findOrCreateUserByPlatformIdentity: mock(async (_platform: string, id: string) => ({
    id: `user-${id}`,
    role: 'member',
  })),
}));

// Bootstrap registry after mocks
clearRegistry();
registerBuiltinProviders();

import { registerApiRoutes } from './api';
import { providerListResponseSchema } from './schemas/provider.schemas';

type Hono = InstanceType<typeof OpenAPIHono>;

function makeApp(): Hono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const mockWebAdapter = {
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
      resolvedModelReporting: true,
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
// Tests: POST /api/providers/{id}/credential-check
// ---------------------------------------------------------------------------

describe('POST /api/providers/{id}/credential-check', () => {
  type CheckRequest = Parameters<IAgentProvider['checkCredential']>[0];
  let app: Hono;
  let checkCredential: (request: CheckRequest) => Promise<CredentialStatus>;
  const requests: CheckRequest[] = [];

  beforeEach(() => {
    app = makeApp();
    requests.length = 0;
    const claude = getRegistration('claude');
    clearRegistry();
    registerProvider({
      ...claude,
      factory: (): IAgentProvider => ({
        checkCredential: async request => {
          requests.push(request);
          return checkCredential(request);
        },
        listModels: () => {
          throw new Error('a credential check lists no models');
        },
        sendQuery: () => {
          throw new Error('a credential check starts no query');
        },
        getType: () => 'claude',
        getCapabilities: () => claude.capabilities,
      }),
    });
  });

  afterEach(() => {
    clearRegistry();
    registerBuiltinProviders();
  });

  async function check(id: string): Promise<Response> {
    return await app.request(`/api/providers/${id}/credential-check`, { method: 'POST' });
  }

  test("returns the provider's own answer, checked with its config and the server env", async () => {
    checkCredential = async () => ({ state: 'usable', source: 'native' });
    process.env.CREDENTIAL_CHECK_TEST_ENV = 'present';
    try {
      const res = await check('claude');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ state: 'usable', source: 'native' });
    } finally {
      delete process.env.CREDENTIAL_CHECK_TEST_ENV;
    }
    expect(requests[0]?.assistantConfig).toEqual({ model: 'sonnet' });
    expect(requests[0]?.model).toBe('sonnet');
    expect(requests[0]?.env.CREDENTIAL_CHECK_TEST_ENV).toBe('present');
  });

  test('a check that throws a credential answers check_failed, and neither the response nor the log carries it', async () => {
    const secret = 'sk-synthetic-check-secret';
    process.env.CREDENTIAL_CHECK_TEST_SECRET = secret;
    // The provider controls every field of what it throws, the name as well as the message.
    checkCredential = async request => {
      const leaked = request.env.CREDENTIAL_CHECK_TEST_SECRET;
      const error = new Error(`provider failed with ${leaked}`);
      error.name = `ProviderError ${leaked}`;
      throw error;
    };
    logged.length = 0;
    try {
      const res = await check('claude');
      expect(res.status).toBe(200);
      const body = (await res.json()) as CredentialStatus;
      expect(body).toMatchObject({ state: 'check_failed', source: 'native' });
      expect(JSON.stringify(body)).not.toContain(secret);
    } finally {
      delete process.env.CREDENTIAL_CHECK_TEST_SECRET;
    }
    expect(logged.length).toBeGreaterThan(0);
    // Every logger level is recorded. Bun.inspect prints an Error's message and name,
    // which JSON.stringify would drop.
    expect(Bun.inspect(logged)).not.toContain(secret);
  });

  test('an unknown provider id is a 404 and runs nothing', async () => {
    const res = await check('definitely-not-a-provider');
    expect(res.status).toBe(404);
    expect(requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/providers/{id}/models
// ---------------------------------------------------------------------------

describe('GET /api/providers/{id}/models', () => {
  let app: Hono;

  beforeEach(() => {
    app = makeApp();
    mockListProviderModels.mockClear();
  });

  test("returns the provider's answer for the install scope, with each model's effort levels", async () => {
    mockListProviderModels.mockResolvedValueOnce({
      state: 'models',
      models: [
        { id: 'opus', label: 'Opus', reasoningLevels: ['off', 'low', 'high'] },
        { id: 'manual', label: 'Manual' },
      ],
    });
    const res = await app.request('/api/providers/claude/models?scope=install');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      state: 'models',
      models: [
        {
          id: 'opus',
          label: 'Opus',
          reasoningLevels: ['off', 'low', 'high'],
          effortLevels: ['low', 'high'],
        },
        { id: 'manual', label: 'Manual', effortLevels: [...EFFORT_LADDER] },
      ],
    });
    expect(mockListProviderModels.mock.calls[0]?.[0]).toEqual({
      providerId: 'claude',
      scope: 'install',
      fresh: false,
    });
  });

  test('fresh=true asks the provider again', async () => {
    await app.request('/api/providers/claude/models?scope=install&fresh=true');
    expect(mockListProviderModels.mock.calls[0]?.[0]).toMatchObject({ fresh: true });
  });

  test("the user scope lists the install's chosen credentials without a web identity", async () => {
    mockListProviderModels.mockResolvedValueOnce({ state: 'failed', reason: 'key revoked' });
    const res = await app.request('/api/providers/codex/models?scope=user');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: 'failed', reason: 'key revoked' });
    const request = mockListProviderModels.mock.calls[0]?.[0];
    expect(request).toMatchObject({ providerId: 'codex', scope: 'user' });
    expect(request).not.toHaveProperty('userId');
  });

  test('an unknown provider is a 404 and a missing scope a 400; neither lists', async () => {
    expect((await app.request('/api/providers/nope/models?scope=install')).status).toBe(404);
    expect((await app.request('/api/providers/claude/models')).status).toBe(400);
    expect(mockListProviderModels).not.toHaveBeenCalled();
  });

  test('the retired unscoped Pi route answers no catalog', async () => {
    const res = await app.request('/api/providers/pi/models');
    expect(res.status).not.toBe(200);
    expect(mockListProviderModels).not.toHaveBeenCalled();
  });

  test('OpenAPI publishes the route with the discriminated catalog, and no Pi-only route', async () => {
    const doc = (await (await app.request('/api/openapi.json')).json()) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, { oneOf?: unknown[]; discriminator?: unknown }> };
    };
    expect(doc.paths['/api/providers/{id}/models']).toBeDefined();
    expect(doc.paths['/api/providers/pi/models']).toBeUndefined();
    expect(doc.components.schemas.ProviderModelCatalog?.oneOf).toHaveLength(4);
    expect(doc.components.schemas.ProviderModel).toBeDefined();
    expect(doc.components.schemas.ModelCatalogScope).toBeDefined();
  });
});

/** The effort schema's sentence, which `archon ai tier|alias set` refuses a wrong effort with too. */
const WRONG_EFFORT = `effort: Invalid option: expected one of "minimal"|"low"|`;

// ---------------------------------------------------------------------------
// Tests: PATCH /api/config/tiers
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
    expect(await res.json()).toEqual({
      error:
        "tier 'large': Unknown provider: 'definitely-not-a-provider'. Available: claude, codex",
    });
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('invalid effort for the provider → 400, no write (not silently dropped)', async () => {
    const res = await patch({ large: { provider: 'claude', model: 'opus', effort: 'extreme' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(WRONG_EFFORT);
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
      expect(await res.json()).toEqual({
        error: "Provider 'no-effort' does not support effort (tier 'large').",
      });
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

  test('works with no identity on an install without login', async () => {
    // No X-Archon-User header, web auth disabled in the harness → still 200.
    const res = await patch({ medium: { provider: 'claude', model: 'sonnet' } });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Tests: PATCH /api/config/aliases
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

  test('@ alone as alias → 400 with the shared message, no write', async () => {
    const res = await patch({ '@': { provider: 'claude', model: 'haiku' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Alias name '@' must be '@' followed by a name (e.g. '@fast')."
    );
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('an @ alias saved before the rule tightened can still be removed', async () => {
    const res = await patch({ '@': null });
    expect(res.status).toBe(200);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledWith({ aliases: { '@': null } });
  });

  test('an unset of any other bad alias name is still refused', async () => {
    for (const name of ['small', 'planner']) {
      const res = await patch({ [name]: null });
      expect(res.status).toBe(400);
    }
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('unknown provider → 400, no write', async () => {
    const res = await patch({ '@fast': { provider: 'definitely-not-a-provider', model: 'x' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        "alias '@fast': Unknown provider: 'definitely-not-a-provider'. Available: claude, codex",
    });
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  test('invalid effort for the provider → 400, no write', async () => {
    const res = await patch({ '@fast': { provider: 'claude', model: 'haiku', effort: 'extreme' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(WRONG_EFFORT);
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
        '@fast': { provider: 'no-effort', model: 'some-model', effort: 'high' },
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(
        "Provider 'no-effort' does not support effort (alias '@fast')."
      );
      expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
    } finally {
      clearRegistry();
      registerBuiltinProviders();
    }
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

  test('works with no identity on an install without login', async () => {
    const res = await patch({ '@fast': { provider: 'claude', model: 'haiku' } });
    expect(res.status).toBe(200);
  });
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
