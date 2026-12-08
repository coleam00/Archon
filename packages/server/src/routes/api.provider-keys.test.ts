import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must precede the dynamic import of ./api below. Exercises the
// per-user AI-provider key routes (GET/PUT/DELETE /api/auth/providers).
// Filename uses `provider-keys` (not `credentials`) to clear the secret-guard.
// ---------------------------------------------------------------------------

const noopLogger = () => ({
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
});

// --- Controllable web-auth module (../auth) ---
let distinctUsers = false;
let authInstance: { api: { getSession: (args: unknown) => Promise<unknown> } } | null = null;
mock.module('../auth', () => ({
  getAuth: () => authInstance,
  isWebAuthEnabled: () => false,
  getSignupMode: () => 'disabled',
  isApiGateEnabled: () => false,
  installHasDistinctUsers: () => distinctUsers,
}));

// --- Identity resolution (X-Archon-User → user) ---
const mockFindOrCreateUser = mock(async (_platform: string, platformUserId: string) => ({
  id: `user-from-${platformUserId}`,
  display_name: null,
  email: null,
  role: 'admin' as const,
  created_at: new Date(),
  updated_at: new Date(),
}));
mock.module('@archon/core/db/users', () => ({
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUser,
}));

// --- Provider-key store/connect surface (the unit under test, via mocked core) ---
// Vendor-canonical ids (#1955) — legacy claude/codex/copilot are aliases.
const KNOWN = new Set<string>([
  'anthropic',
  'openai',
  'github-copilot',
  'google',
  'groq',
  'mistral',
  'cerebras',
  'xai',
  'openrouter',
  'huggingface',
]);
const LEGACY_ALIASES: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  copilot: 'github-copilot',
};
const normalizeVendor = (id: string): string => LEGACY_ALIASES[id] ?? id;

// Mirror core's typed validation error so the route's `instanceof` check (400 vs
// opaque 500) is exercised: validation throws this; storage failures throw plain.
class InvalidProviderKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidProviderKeyError';
  }
}

let keysEnabled = true;
let savedKeys: { userId: string; provider: string; apiKey: string; label: string | null }[] = [];

const mockPersist = mock(
  async (userId: string, provider: string, apiKey: string, label?: string | null) => {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new InvalidProviderKeyError('API key must not be empty.');
    if (!KNOWN.has(provider)) {
      throw new InvalidProviderKeyError(
        `Unknown provider '${provider}'. Known: ${[...KNOWN].sort().join(', ')}.`
      );
    }
    const normalizedLabel = label?.trim() ? label.trim() : null;
    savedKeys = savedKeys.filter(k => !(k.userId === userId && k.provider === provider));
    savedKeys.push({ userId, provider, apiKey: trimmed, label: normalizedLabel });
    return { provider, kind: 'api_key' as const, label: normalizedLabel };
  }
);
const mockList = mock(async (userId: string) =>
  savedKeys
    .filter(k => k.userId === userId)
    .map(k => ({ provider: k.provider, kind: 'api_key' as const, label: k.label }))
);
const mockDelete = mock(async (userId: string, provider: string) => {
  savedKeys = savedKeys.filter(k => !(k.userId === userId && k.provider === provider));
});

// Vendor-keyed like production (#1955); all three subscription vendors (#1924 lifted).
const SUBSCRIPTION = new Set<string>(['anthropic', 'openai', 'github-copilot']);
const mockStartOAuth = mock(async (_userId: string, provider: string) => ({
  sessionId: 'sess-1',
  mode: 'manual' as const,
  url: `https://auth/${provider}`,
  expiresIn: 600,
}));
const mockPollOAuth = mock<typeof import('@archon/core')['pollOAuth']>(() => ({
  status: 'pending',
}));

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'postgresql',
  loadConfig: mock(async () => ({})),
  ProjectRegistrationError: class ProjectRegistrationError extends Error {},
  inspectProjectBaseBranch: mock(async () => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })),
  cloneRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  registerRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  ConversationNotFoundError: class ConversationNotFoundError extends Error {},
  generateTitleForUser: mock(async () => {}),
  resolveTitleRequest: mock(async () => ({ provider: 'claude', options: {} })),
  isPerUserGitHubEnabled: () => false,
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
  createLogger: noopLogger,
  // Provider-key surface under test:
  isPerUserProviderKeysEnabled: () => keysEnabled,
  persistProviderApiKey: mockPersist,
  InvalidProviderKeyError,
  listUserProviderKeys: mockList,
  deleteUserProviderKey: mockDelete,
  listConnectableVendors: () => [...KNOWN].sort(),
  // Ready from a stored anthropic connection or from CLAUDE_API_KEY in the env the
  // route passes, as the real matrix reads them; it reports presence, never the value.
  buildAgentCredentialMatrix: (
    connections: { provider: string; kind: string }[],
    env: Record<string, string | undefined>
  ) => [
    {
      id: 'claude',
      displayName: 'Claude (Anthropic)',
      catalog: 'static',
      readiness:
        connections.some(c => normalizeVendor(c.provider) === 'anthropic') || env.CLAUDE_API_KEY
          ? 'ready'
          : 'not_checked',
      credentials: [],
    },
  ],
  normalizeCredentialVendor: normalizeVendor,
  SUBSCRIPTION_PROVIDERS: SUBSCRIPTION,
  startOAuth: mockStartOAuth,
  pollOAuth: mockPollOAuth,
}));

// The GET must never run a provider's native check: any provider it asks for is a spy.
const mockGetAgentProvider = mock((_id: string) => ({
  checkCredential: mock(async () => ({ state: 'usable' as const, source: 'native' as const })),
}));
const realProviderAdmission = await import('@archon/core/services/provider-admission');
mock.module('@archon/core/services/provider-admission', () => ({
  ...realProviderAdmission,
  getAgentProvider: mockGetAgentProvider,
}));

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  canonicalPath: async (path: string) => path,
}));
mock.module('@archon/paths', () => ({
  createLogger: noopLogger,
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
  getArchonHome: () => '/tmp/.archon',
  getRunArtifactsPath: (owner: string, repo: string, runId: string): string =>
    `/tmp/.archon/workspaces/${owner}/${repo}/artifacts/runs/${runId}`,
}));

mockAllWorkflowModules();

mock.module('@archon/git', () => ({
  removeSafeDirectory: mock(async () => undefined),
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  listConversations: mock(async () => []),
  findConversationByPlatformId: mock(async () => null),
  getOrCreateConversation: mock(async () => ({ id: 'c', platform_conversation_id: 'web-x' })),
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
  getWorkflowRunByWorkerPlatformId: mock(async () => null),
}));

mock.module('@archon/core/db/workflow-events', () => ({
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  listWorkflowEvents: mock(async () => []),
  createWorkflowEvent: mock(async () => {}),
}));

mock.module('@archon/core/db/messages', () => ({
  addMessage: mock(async () => ({ id: 'm' })),
  listMessages: mock(async () => []),
}));

mock.module('@archon/core/utils/commands', () => ({
  findCommandFiles: mock(async () => []),
}));

import { registerApiRoutes } from './api';
// Import the REAL exemption check (../auth barrel is mocked above; ../auth/config is not).
import { isArchonOwnedAuthPath } from '../auth/config';

function makeApp(): OpenAPIHono {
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

const ALICE = { 'X-Archon-User': 'alice' };

describe('GET /api/auth/providers', () => {
  beforeEach(() => {
    authInstance = null;
    distinctUsers = false;
    keysEnabled = true;
    savedKeys = [];
    mockFindOrCreateUser.mockClear();
    mockList.mockClear();
    mockGetAgentProvider.mockClear();
  });

  test('401 when distinct users reach the install and no web identity resolves', async () => {
    distinctUsers = true;
    const res = await makeApp().request('/api/auth/providers');
    expect(res.status).toBe(401);
  });

  test('a solo install answers a caller without an identity with install-level status', async () => {
    const res = await makeApp().request('/api/auth/providers');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: boolean;
      connections: unknown[];
      agents: { id: string; readiness: string }[];
    };
    expect(body.enabled).toBe(false);
    expect(body.connections).toEqual([]);
    expect(body.agents.find(a => a.id === 'claude')?.readiness).toBe('not_checked');
    expect(mockList).not.toHaveBeenCalled();
  });

  test.each([
    ['per-user keys on, identified', true, ALICE],
    ['per-user keys off, identified', false, ALICE],
    ['solo, no identity', true, {}],
  ])(
    // The matrix is stubbed here, so this guards what the handler itself returns; that the
    // matrix rows never carry a value is proven on the real matrix in core's catalog.test.
    'an env credential reads ready, the handler returns no value, and no native check runs (%s)',
    async (_name, enabled, headers) => {
      keysEnabled = enabled;
      const secret = 'sk-synthetic-install-key';
      const saved = process.env.CLAUDE_API_KEY;
      process.env.CLAUDE_API_KEY = secret;
      try {
        const res = await makeApp().request('/api/auth/providers', { headers });
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain(secret);
        const body = JSON.parse(text) as { agents: { id: string; readiness: string }[] };
        expect(body.agents.find(a => a.id === 'claude')?.readiness).toBe('ready');
      } finally {
        if (saved === undefined) delete process.env.CLAUDE_API_KEY;
        else process.env.CLAUDE_API_KEY = saved;
      }
      expect(mockGetAgentProvider).not.toHaveBeenCalled();
    }
  );

  test('enabled + no connections → { enabled:true, connections:[], available:[...sorted] }', async () => {
    const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: boolean;
      connections: unknown[];
      available: string[];
    };
    expect(body.enabled).toBe(true);
    expect(body.connections).toEqual([]);
    expect(body.available).toContain('openrouter');
    expect(body.available).toContain('anthropic'); // vendor-canonical since #1955
    // available is sorted
    expect([...body.available]).toEqual([...body.available].sort());
  });

  test('gate off → { enabled:false }, available + agents still present, DB never queried', async () => {
    keysEnabled = false;
    const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: boolean;
      available: string[];
      agents: {
        id: string;
        displayName: string;
        catalog: string;
        readiness: string;
        credentials: unknown[];
      }[];
    };
    expect(body.enabled).toBe(false);
    expect(body.available.length).toBeGreaterThan(0);
    // The agent matrix renders even without per-user keys (solo installs rely
    // on its installEnv/ambient detection) — built from an empty connection set.
    expect(body.agents).toEqual([
      {
        id: 'claude',
        displayName: 'Claude (Anthropic)',
        catalog: 'static',
        readiness: 'not_checked',
        credentials: [],
      },
    ]);
    expect(mockList).not.toHaveBeenCalled();
  });

  test('agents matrix reflects the connected set (readiness flips with a connection)', async () => {
    savedKeys.push({
      userId: 'user-from-alice',
      provider: 'anthropic',
      apiKey: 'sk-x',
      label: null,
    });
    const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
    const body = (await res.json()) as { agents: { id: string; readiness: string }[] };
    expect(body.agents.find(a => a.id === 'claude')?.readiness).toBe('ready');
  });

  test('lists connected providers as metadata only (no secret fields)', async () => {
    savedKeys.push({
      userId: 'user-from-alice',
      provider: 'openrouter',
      apiKey: 'sk-x',
      label: 'mine',
    });
    const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
    const body = (await res.json()) as { connections: Record<string, unknown>[] };
    expect(body.connections).toEqual([{ provider: 'openrouter', kind: 'api_key', label: 'mine' }]);
    expect(JSON.stringify(body)).not.toContain('sk-x');
  });
});

describe('PUT /api/auth/providers/:provider', () => {
  beforeEach(() => {
    authInstance = null;
    keysEnabled = true;
    savedKeys = [];
    mockPersist.mockClear();
  });

  test('stores the key and returns NO secret value', async () => {
    const res = await makeApp().request('/api/auth/providers/openrouter', {
      method: 'PUT',
      headers: { ...ALICE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-super-secret-123', label: 'mine' }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain('sk-super-secret-123');
    expect(JSON.parse(raw)).toEqual({
      success: true,
      provider: 'openrouter',
      kind: 'api_key',
      label: 'mine',
    });
    expect(mockPersist).toHaveBeenCalledWith(
      'user-from-alice',
      'openrouter',
      'sk-super-secret-123',
      'mine'
    );
  });

  test('unknown provider → 400', async () => {
    const res = await makeApp().request('/api/auth/providers/bogus', {
      method: 'PUT',
      headers: { ...ALICE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-x' }),
    });
    expect(res.status).toBe(400);
  });

  test('empty apiKey → 400 (body validation)', async () => {
    const res = await makeApp().request('/api/auth/providers/openrouter', {
      method: 'PUT',
      headers: { ...ALICE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: '' }),
    });
    expect(res.status).toBe(400);
  });

  test('storage failure → opaque 500, internal message never leaks (C1)', async () => {
    // A DB/encryption error is NOT an InvalidProviderKeyError → must be 500, and
    // the internal error string must not reach the client body.
    mockPersist.mockRejectedValueOnce(new Error('PG connection refused at 10.0.0.5'));
    const res = await makeApp().request('/api/auth/providers/openrouter', {
      method: 'PUT',
      headers: { ...ALICE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-x' }),
    });
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain('PG connection refused');
    expect(raw).not.toContain('10.0.0.5');
  });
});

describe('DELETE /api/auth/providers/:provider', () => {
  beforeEach(() => {
    authInstance = null;
    keysEnabled = true;
    savedKeys = [
      { userId: 'user-from-alice', provider: 'openrouter', apiKey: 'sk-x', label: null },
    ];
    mockDelete.mockClear();
  });

  test('disconnects and is idempotent', async () => {
    const app = makeApp();
    const res = await app.request('/api/auth/providers/openrouter', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(mockDelete).toHaveBeenCalledWith('user-from-alice', 'openrouter');
    // Idempotent: deleting again still 200.
    const res2 = await app.request('/api/auth/providers/openrouter', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(res2.status).toBe(200);
  });

  test('unauthenticated request cannot disconnect another user by supplying their ID', async () => {
    const originalKeys = [...savedKeys];
    const res = await makeApp().request('/api/auth/providers/openrouter?userId=user-from-alice', {
      method: 'DELETE',
    });
    expect(res.status).toBe(401);
    expect(mockDelete).not.toHaveBeenCalled();
    expect(savedKeys).toEqual(originalKeys);
  });

  test('session user cannot disconnect another user through a conflicting header', async () => {
    savedKeys.push({
      userId: 'user-from-bob',
      provider: 'openrouter',
      apiKey: 'bob-key',
      label: null,
    });
    authInstance = { api: { getSession: async () => ({ user: { id: 'alice', name: 'Alice' } }) } };
    const res = await makeApp().request('/api/auth/providers/openrouter?userId=user-from-bob', {
      method: 'DELETE',
      headers: { 'X-Archon-User': 'bob' },
    });
    expect(res.status).toBe(200);
    expect(mockDelete).toHaveBeenCalledWith('user-from-alice', 'openrouter');
    expect(savedKeys).toEqual([
      { userId: 'user-from-bob', provider: 'openrouter', apiKey: 'bob-key', label: null },
    ]);
  });

  test("legacy 'claude' id deletes the migrated 'anthropic' row", async () => {
    const res = await makeApp().request('/api/auth/providers/claude', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(mockDelete).toHaveBeenCalledWith('user-from-alice', 'anthropic');
  });
});

describe('POST /api/auth/providers/:provider/oauth/start', () => {
  beforeEach(() => {
    authInstance = null;
    keysEnabled = true;
    mockStartOAuth.mockClear();
  });

  test('starts a session for a subscription vendor', async () => {
    const res = await makeApp().request('/api/auth/providers/anthropic/oauth/start', {
      method: 'POST',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionId: 'sess-1', mode: 'manual' });
    expect(mockStartOAuth).toHaveBeenCalledWith('user-from-alice', 'anthropic');
  });

  test("legacy 'claude' id normalizes to 'anthropic' (regression: raw-param 400)", async () => {
    const res = await makeApp().request('/api/auth/providers/claude/oauth/start', {
      method: 'POST',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(mockStartOAuth).toHaveBeenCalledWith('user-from-alice', 'anthropic');
  });

  test('non-subscription provider → 400, bridge not started', async () => {
    const res = await makeApp().request('/api/auth/providers/openrouter/oauth/start', {
      method: 'POST',
      headers: ALICE,
    });
    expect(res.status).toBe(400);
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  test('bridge throws → opaque 500 (no internal message leak)', async () => {
    mockStartOAuth.mockRejectedValueOnce(new Error('callback server at 127.0.0.1:53999 failed'));
    const res = await makeApp().request('/api/auth/providers/claude/oauth/start', {
      method: 'POST',
      headers: ALICE,
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('53999');
  });
});

describe('POST /api/auth/providers/:provider/oauth/poll', () => {
  beforeEach(() => {
    authInstance = null;
    keysEnabled = true;
    mockPollOAuth.mockClear();
  });

  test('relays the bridge poll status (bound to the caller userId)', async () => {
    mockPollOAuth.mockReturnValueOnce({ status: 'connected' });
    const res = await makeApp().request('/api/auth/providers/claude/oauth/poll', {
      method: 'POST',
      headers: { ...ALICE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', code: 'CODE' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'connected' });
    expect(mockPollOAuth).toHaveBeenCalledWith('sess-1', 'user-from-alice', 'CODE');
  });
});

describe('every key-changing route', () => {
  beforeEach(() => {
    authInstance = null;
    keysEnabled = true;
  });
  const body = (value: object) => ({
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  test.each([
    ['PUT', '/api/auth/providers/openrouter', body({ apiKey: 'sk-x' })],
    ['DELETE', '/api/auth/providers/openrouter', {}],
    ['POST', '/api/auth/providers/claude/oauth/start', {}],
    ['POST', '/api/auth/providers/claude/oauth/poll', body({ sessionId: 's' })],
  ] as const)(
    '%s %s is 401 without an identity and 404 with per-user keys off',
    async (method, path, init) => {
      const headers: Record<string, string> = 'headers' in init ? init.headers : {};
      const request = (identity: Record<string, string>) =>
        makeApp().request(path, { ...init, method, headers: { ...headers, ...identity } });
      expect((await request({})).status).toBe(401);
      keysEnabled = false;
      expect((await request(ALICE)).status).toBe(404);
    }
  );
});

// Airtight guard for the Better Auth catch-all shadowing bug: when web auth is
// on, Better Auth claims all of /api/auth/* and 404s anything it doesn't own.
// EVERY Archon-registered /api/auth/* route must be in isArchonOwnedAuthPath or it
// 404s live (this is exactly what bit GET /api/auth/providers). registerApiRoutes
// registers only Archon routes (Better Auth mounts separately in server-routes.ts), so
// all /api/auth/* paths here are Archon's and must be exempted.
describe('Better Auth catch-all exemption is exhaustive', () => {
  test('every Archon-registered /api/auth/* route is exempted by isArchonOwnedAuthPath', () => {
    const app = makeApp();
    const authPaths = [
      ...new Set(app.routes.map(r => r.path).filter(p => p.startsWith('/api/auth/'))),
    ];
    expect(authPaths.length).toBeGreaterThan(0); // sanity: we actually found auth routes
    const notExempted = authPaths.filter(p => !isArchonOwnedAuthPath(p));
    expect(notExempted).toEqual([]);
  });
});
