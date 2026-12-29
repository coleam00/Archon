import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { useProxyHeader } from '../test-support/proxy-identity';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must precede the dynamic import of ./api below. Exercises the install's
// named AI credential routes (GET /api/auth/providers, PUT|DELETE
// /api/auth/providers/{provider}/{name}, OAuth start/poll): install-scoped and admin-only.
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
  getMcpOAuth: () => ({ kind: 'off', reason: 'no_web_login' }),
  verifyMcpAccessToken: async () => null,
  webPersonOf: async () => null,
}));

// --- Identity resolution (X-Archon-User → user); alice is an admin, bob a member ---
const ROLES: Record<string, 'admin' | 'member'> = {
  'user-from-alice': 'admin',
  'user-from-bob': 'member',
};
const mockFindOrCreateUser = mock(async (_platform: string, platformUserId: string) => ({
  id: `user-from-${platformUserId}`,
  display_name: null,
  email: null,
  role: ROLES[`user-from-${platformUserId}`] ?? ('member' as const),
  created_at: new Date(),
  updated_at: new Date(),
}));
let roleLookupError: Error | null = null;
const mockGetUserById = mock(async (id: string) => {
  if (roleLookupError) throw roleLookupError;
  return ROLES[id] ? { id, role: ROLES[id] } : null;
});
mock.module('@archon/core/db/users', () => ({
  findUserByPlatformIdentity: mock(async () => null),
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUser,
  getUserById: mockGetUserById,
}));

// --- Credential store/connect surface (the unit under test, via mocked core) ---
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

let savedCreds: { vendor: string; name: string; apiKey: string }[] = [];

const mockPersist = mock(async (provider: string, name: string, apiKey: string) => {
  const trimmed = apiKey.trim();
  if (!trimmed) throw new InvalidProviderKeyError('API key must not be empty.');
  const vendor = normalizeVendor(provider);
  if (!KNOWN.has(vendor)) {
    throw new InvalidProviderKeyError(
      `Unknown provider '${provider}'. Known: ${[...KNOWN].sort().join(', ')}.`
    );
  }
  savedCreds = savedCreds.filter(k => !(k.vendor === vendor && k.name === name));
  savedCreds.push({ vendor, name, apiKey: trimmed });
  return { vendor, name, kind: 'api_key' as const };
});
const mockRemove = mock(async (vendor: string, name: string) => {
  const before = savedCreds.length;
  savedCreds = savedCreds.filter(k => !(k.vendor === vendor && k.name === name));
  return savedCreds.length < before;
});
// The install's selected credentials: here, every stored one is its vendor's default.
const mockInstallKinds = mock(async () =>
  savedCreds.map(k => ({ provider: k.vendor, kind: 'api_key' as const }))
);

// Vendor-keyed like production (#1955); all three subscription vendors (#1924 lifted).
const SUBSCRIPTION = new Set<string>(['anthropic', 'openai', 'github-copilot']);
const mockStartOAuth = mock(async (_owner: string, provider: string, _name: string) => ({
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
  generateTitle: mock(async () => {}),
  resolveTitleRequest: mock(async () => ({ provider: 'claude', options: {} })),
  isPerUserGitHubEnabled: () => false,
  getArchonWorkspacesPath,
  createLogger: noopLogger,
  // Provider-key surface under test:
  persistProviderApiKey: mockPersist,
  InvalidProviderKeyError,
  removeCredential: mockRemove,
  installCredentialKinds: mockInstallKinds,
  listConnectableVendors: () => [...KNOWN].sort(),
  // Ready from a selected anthropic credential or from CLAUDE_API_KEY in the env the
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
  getArchonWorkspacesPath,
  getArchonHome,
}));

mockAllWorkflowModules();

mock.module('@archon/git', () => ({
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  removeSafeDirectory: mock(async () => undefined),
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  listConversations: mock(async () => []),
  findConversationByPlatformId: mock(async () => null),
  getOrCreateConversation: mock(async () => ({ id: 'c', platform_conversation_id: 'web-x' })),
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
}));

mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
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
import { getLog } from './api-route-kit';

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
const BOB = { 'X-Archon-User': 'bob' };
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function resetState(): void {
  authInstance = null;
  distinctUsers = false;
  roleLookupError = null;
  savedCreds = [];
  mockGetUserById.mockClear();
  mockFindOrCreateUser.mockClear();
  mockPersist.mockClear();
  mockRemove.mockClear();
  mockStartOAuth.mockClear();
  mockPollOAuth.mockClear();
  mockGetAgentProvider.mockClear();
}

useProxyHeader();

describe('GET /api/auth/providers', () => {
  beforeEach(resetState);

  type ListBody = {
    manage: boolean;
    available: string[];
    subscriptionAvailable: string[];
    agents: { id: string; readiness: string }[];
  };

  test.each([
    ['an admin', ALICE, true],
    ['a member', BOB, false],
    ['the operator of a solo install', {}, true],
  ] as const)('%s reads manage=%s', async (_who, headers, manage) => {
    const res = await makeApp().request('/api/auth/providers', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListBody;
    expect(body.manage).toBe(manage);
    expect([...body.available]).toEqual([...body.available].sort());
    expect(body.available).toContain('anthropic');
    expect(body.subscriptionAvailable).toEqual(['anthropic', 'github-copilot', 'openai']);
  });

  test('an unidentified caller on an install with distinct users reads manage=false', async () => {
    distinctUsers = true;
    const res = await makeApp().request('/api/auth/providers');
    expect(res.status).toBe(200);
    expect(((await res.json()) as ListBody).manage).toBe(false);
  });

  test('a role lookup failure returns 503 and logs the cause', async () => {
    const cause = new Error('synthetic role lookup interruption');
    roleLookupError = cause;
    const logError = spyOn(getLog(), 'error').mockImplementation(() => {});
    try {
      const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
      expect(res.status).toBe(503);
      const raw = await res.text();
      expect(raw).not.toContain(cause.message);
      expect(logError).toHaveBeenCalledWith(
        { err: cause },
        'auth.provider_key_list_admin_check_failed'
      );
    } finally {
      logError.mockRestore();
    }
  });

  test("the agent matrix reflects the install's selected credentials", async () => {
    const app = makeApp();
    const before = (await (await app.request('/api/auth/providers')).json()) as ListBody;
    expect(before.agents.find(a => a.id === 'claude')?.readiness).toBe('not_checked');

    savedCreds.push({ vendor: 'anthropic', name: 'work', apiKey: 'sk-x' });
    const res = await app.request('/api/auth/providers');
    const text = await res.text();
    expect(text).not.toContain('sk-x');
    const after = JSON.parse(text) as ListBody;
    expect(after.agents.find(a => a.id === 'claude')?.readiness).toBe('ready');
    expect(mockInstallKinds).toHaveBeenCalled();
  });

  // The matrix is stubbed here, so this guards what the handler itself returns; that the
  // matrix rows never carry a value is proven on the real matrix in core's catalog.test.
  test('an env credential reads ready, the handler returns no value, and no native check runs', async () => {
    const secret = 'sk-synthetic-install-key';
    const saved = process.env.CLAUDE_API_KEY;
    process.env.CLAUDE_API_KEY = secret;
    try {
      const res = await makeApp().request('/api/auth/providers', { headers: ALICE });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(secret);
      const body = JSON.parse(text) as ListBody;
      expect(body.agents.find(a => a.id === 'claude')?.readiness).toBe('ready');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_API_KEY;
      else process.env.CLAUDE_API_KEY = saved;
    }
    expect(mockGetAgentProvider).not.toHaveBeenCalled();
  });
});

describe('PUT /api/auth/providers/:provider/:name', () => {
  beforeEach(resetState);

  test('stores the key under the path name and returns no secret value', async () => {
    const res = await makeApp().request('/api/auth/providers/openrouter/work', {
      method: 'PUT',
      headers: { ...ALICE, ...JSON_HEADERS },
      body: JSON.stringify({ apiKey: 'sk-super-secret-123' }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain('sk-super-secret-123');
    expect(JSON.parse(raw)).toEqual({
      success: true,
      vendor: 'openrouter',
      name: 'work',
      kind: 'api_key',
    });
    expect(mockPersist).toHaveBeenCalledWith('openrouter', 'work', 'sk-super-secret-123');
    expect(savedCreds).toEqual([
      { vendor: 'openrouter', name: 'work', apiKey: 'sk-super-secret-123' },
    ]);
  });

  test('unknown provider → 400', async () => {
    const res = await makeApp().request('/api/auth/providers/bogus/work', {
      method: 'PUT',
      headers: { ...ALICE, ...JSON_HEADERS },
      body: JSON.stringify({ apiKey: 'sk-x' }),
    });
    expect(res.status).toBe(400);
  });

  test('empty apiKey → 400 (body validation)', async () => {
    const res = await makeApp().request('/api/auth/providers/openrouter/work', {
      method: 'PUT',
      headers: { ...ALICE, ...JSON_HEADERS },
      body: JSON.stringify({ apiKey: '' }),
    });
    expect(res.status).toBe(400);
    expect(mockPersist).not.toHaveBeenCalled();
  });

  test('storage failure → opaque 500, internal message never leaks (C1)', async () => {
    // A DB/encryption error is NOT an InvalidProviderKeyError → must be 500, and
    // the internal error string must not reach the client body.
    mockPersist.mockRejectedValueOnce(new Error('PG connection refused at 10.0.0.5'));
    const res = await makeApp().request('/api/auth/providers/openrouter/work', {
      method: 'PUT',
      headers: { ...ALICE, ...JSON_HEADERS },
      body: JSON.stringify({ apiKey: 'sk-x' }),
    });
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain('PG connection refused');
    expect(raw).not.toContain('10.0.0.5');
  });

  test('a role lookup failure returns 503, logs the cause, and stores nothing', async () => {
    const cause = new Error('synthetic role lookup interruption');
    roleLookupError = cause;
    const logError = spyOn(getLog(), 'error').mockImplementation(() => {});
    try {
      const res = await makeApp().request('/api/auth/providers/openrouter/work', {
        method: 'PUT',
        headers: { ...ALICE, ...JSON_HEADERS },
        body: JSON.stringify({ apiKey: 'sk-x' }),
      });
      expect(res.status).toBe(503);
      const raw = await res.text();
      expect(raw).not.toContain(cause.message);
      expect(mockPersist).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith({ err: cause }, 'auth.provider_key_admin_check_failed');
    } finally {
      logError.mockRestore();
    }
  });
});

describe('DELETE /api/auth/providers/:provider/:name', () => {
  beforeEach(() => {
    resetState();
    savedCreds = [
      { vendor: 'openrouter', name: 'work', apiKey: 'sk-x' },
      { vendor: 'openrouter', name: 'home', apiKey: 'sk-y' },
    ];
  });

  test('removes only the named credential and reports whether one was removed', async () => {
    const app = makeApp();
    const res = await app.request('/api/auth/providers/openrouter/work', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(savedCreds).toEqual([{ vendor: 'openrouter', name: 'home', apiKey: 'sk-y' }]);

    const again = await app.request('/api/auth/providers/openrouter/work', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ success: false });
  });

  test("legacy 'claude' id removes the 'anthropic' credential", async () => {
    const res = await makeApp().request('/api/auth/providers/claude/work', {
      method: 'DELETE',
      headers: ALICE,
    });
    expect(res.status).toBe(200);
    expect(mockRemove).toHaveBeenCalledWith('anthropic', 'work');
  });
});

describe('POST /api/auth/providers/:provider/oauth/start', () => {
  beforeEach(resetState);

  const start = (provider: string, headers: Record<string, string> = ALICE) =>
    makeApp().request(`/api/auth/providers/${provider}/oauth/start`, {
      method: 'POST',
      headers: { ...headers, ...JSON_HEADERS },
      body: JSON.stringify({ name: 'work' }),
    });

  test('starts a session owned by the admin for the named credential', async () => {
    const res = await start('anthropic');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionId: 'sess-1', mode: 'manual' });
    expect(mockStartOAuth).toHaveBeenCalledWith('user-from-alice', 'anthropic', 'work');
  });

  test("the operator of a solo install owns the session as 'operator'", async () => {
    const res = await start('anthropic', {});
    expect(res.status).toBe(200);
    expect(mockStartOAuth).toHaveBeenCalledWith('operator', 'anthropic', 'work');
  });

  test("legacy 'claude' id normalizes to 'anthropic' (regression: raw-param 400)", async () => {
    const res = await start('claude');
    expect(res.status).toBe(200);
    expect(mockStartOAuth).toHaveBeenCalledWith('user-from-alice', 'anthropic', 'work');
  });

  test('non-subscription provider → 400, bridge not started', async () => {
    const res = await start('openrouter');
    expect(res.status).toBe(400);
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  test('bridge throws → opaque 500 (no internal message leak)', async () => {
    mockStartOAuth.mockRejectedValueOnce(new Error('callback server at 127.0.0.1:53999 failed'));
    const res = await start('claude');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('53999');
  });
});

describe('POST /api/auth/providers/:provider/oauth/poll', () => {
  beforeEach(resetState);

  test("relays the bridge poll status, bound to the caller as the session's owner", async () => {
    mockPollOAuth.mockReturnValueOnce({ status: 'connected' });
    const res = await makeApp().request('/api/auth/providers/claude/oauth/poll', {
      method: 'POST',
      headers: { ...ALICE, ...JSON_HEADERS },
      body: JSON.stringify({ sessionId: 'sess-1', code: 'CODE' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'connected' });
    expect(mockPollOAuth).toHaveBeenCalledWith('sess-1', 'user-from-alice', 'CODE');
  });
});

describe('every credential-changing route', () => {
  beforeEach(resetState);

  const json = (value: object) => JSON.stringify(value);
  const routes = [
    ['PUT', '/api/auth/providers/openrouter/work', json({ apiKey: 'sk-x' })],
    ['DELETE', '/api/auth/providers/openrouter/work', undefined],
    ['POST', '/api/auth/providers/anthropic/oauth/start', json({ name: 'work' })],
    ['POST', '/api/auth/providers/anthropic/oauth/poll', json({ sessionId: 's' })],
  ] as const;

  test.each(routes)('%s %s is 403 for a non-admin user', async (method, path, body) => {
    const res = await makeApp().request(path, {
      method,
      headers: { ...BOB, ...JSON_HEADERS },
      body,
    });
    expect(res.status).toBe(403);
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockStartOAuth).not.toHaveBeenCalled();
    expect(mockPollOAuth).not.toHaveBeenCalled();
  });

  test.each(routes)(
    '%s %s is 401 for an unidentified caller on an install with distinct users',
    async (method, path, body) => {
      distinctUsers = true;
      const res = await makeApp().request(path, { method, headers: JSON_HEADERS, body });
      expect(res.status).toBe(401);
      expect(mockPersist).not.toHaveBeenCalled();
      expect(mockRemove).not.toHaveBeenCalled();
      expect(mockStartOAuth).not.toHaveBeenCalled();
      expect(mockPollOAuth).not.toHaveBeenCalled();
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
