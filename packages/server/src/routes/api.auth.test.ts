import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { Hono, type Context } from 'hono';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, User } from '@archon/core';
import type { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { matchedRoutes } from 'hono/route';
import { SSEStreamingApi } from 'hono/streaming';
import { WebAdapter } from '../adapters/web';
import { MessagePersistence } from '../adapters/web/persistence';
import { WorkflowEventBridge } from '../adapters/web/workflow-bridge';
import { DASHBOARD_STREAM, SSETransport } from '../adapters/web/transport';
import { DASHBOARD_SSE_PATH } from '../../../web/src/experiments/console/lib/sse-endpoints';
import { validationErrorHook } from './openapi-defaults';
import { useProxyHeader } from '../test-support/proxy-identity';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must precede the dynamic import of ./api below.
// Covers: GET /api/auth/status (enabled/disabled shape) and the non-enforcing
// ?mine filter on the runs list endpoint (session-first, then the X-Archon-User
// header the proxy is configured to set, threaded into the DB query as a userId filter). Conversation scoping
// lives in api.conversation-ownership.test.ts.
// ---------------------------------------------------------------------------

const mockLogger = {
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
};

// --- Controllable web-auth module (../auth) ---
let authEnabled = false;
let signupMode: 'allowlist' | 'open' | 'disabled' = 'disabled';
let apiGateEnabled = false;
/** The install has distinct users: web auth on, or a proxy identity header configured. */
let distinctUsers = false;
let authInstance: { api: { getSession: (args: unknown) => Promise<unknown> } } | null = null;

mock.module('../auth', () => ({
  getAuth: () => authInstance,
  isWebAuthEnabled: () => authEnabled,
  getSignupMode: () => signupMode,
  isApiGateEnabled: () => apiGateEnabled,
  installHasDistinctUsers: () => distinctUsers,
  // OAuth discovery has its own suite (auth/mcp-oauth.conformance.test.ts).
  getMcpOAuth: () => ({ kind: 'off', reason: 'no_web_login' }),
  verifyMcpAccessToken: async () => null,
  webPersonOf: async () => null,
}));

// --- Identity resolution ---
// Typed from the owner, so the mock cannot drift from its signature.
const mockFindOrCreateUser = mock<typeof findOrCreateUserByPlatformIdentity>(
  async (_platform, platformUserId): Promise<User> => ({
    id: `user-from-${platformUserId}`,
    display_name: null,
    email: null,
    role: 'admin',
    created_at: new Date(),
    updated_at: new Date(),
  })
);

// --- Operator tokens: each live token, its own hash here, by the name it stands for ---
const operatorTokens = new Map<string, string>();
mock.module('@archon/core/db/operator-tokens', () => ({
  OPERATOR_TOKEN_PREFIX: 'archon_op_',
  createOperatorToken: mock(async () => {
    throw new Error('not used here');
  }),
  listOperatorTokens: mock(async () => []),
  revokeOperatorToken: mock(async () => false),
  operatorTokenHash: (token: string) => token,
  operatorTokenName: async (hash: string) => operatorTokens.get(hash) ?? null,
  TURN_CREDENTIAL_PREFIX: 'archon_turn_',
  mintTurnCredential: mock(async () => {
    throw new Error('not used here');
  }),
  turnCredentialActor: mock(async () => null),
  revokeTurnCredential: mock(async () => undefined),
}));

mock.module('@archon/core/db/users', () => ({
  findUserByPlatformIdentity: mock(async () => null),
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUser,
}));

// --- List endpoints we assert the filter threading on ---
const mockListWorkflowRuns = mock(async (_opts?: { userId?: string }) => [] as unknown[]);
const mockListConversations = mock(
  async (_visibility?: unknown, _filter?: unknown) => [] as unknown[]
);

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'postgresql',
  getSchemaVersion: mock(async () => null),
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
  createLogger: () => mockLogger,
}));

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  canonicalPath: async (path: string) => path,
}));
mock.module('@archon/paths', () => ({
  createLogger: () => mockLogger,
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  getArchonWorkspacesPath,
  getArchonHome,
}));

mockAllWorkflowModules();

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
  listConversations: mockListConversations,
  findConversationByPlatformId: mock(async () => null),
  getOrCreateConversation: mock(async () => ({ id: 'c', platform_conversation_id: 'web-x' })),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));

const mockGetCodebase = mock(async () => null);
mock.module('@archon/core/db/codebases', () => ({
  listCodebaseClaims: mock(async () => []),
  getCodebase: mockGetCodebase,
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
  listWorkflowRuns: mockListWorkflowRuns,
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

import {
  identifyOptionalWebUser,
  resolveAuthContext,
  resolveWebUserId,
  resolveRunActor,
  requireWebUser,
} from './api-request-auth';
import { registerApiRoutes } from './api';

function makeApp(
  webAdapter?: WebAdapter,
  app = new OpenAPIHono({ defaultHook: validationErrorHook })
): OpenAPIHono {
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
  registerApiRoutes(app, webAdapter ?? mockWebAdapter, mockLockManager);
  return app;
}

describe('console dashboard SSE endpoint and disconnect lifecycle', () => {
  for (const cleanup of ['abort', 'finally'] as const) {
    test(`${cleanup} removes only the disconnected dashboard connection`, async () => {
      apiGateEnabled = false;
      const transport = new SSETransport();
      const adapter = new WebAdapter(
        transport,
        new MessagePersistence((id, event) => transport.emit(id, event)),
        new WorkflowEventBridge(transport)
      );
      const sleepers = new Map<SSEStreamingApi, (reason: Error) => void>();
      // Control the heartbeat wait so both cleanup paths run without a 30-second timer.
      const sleep = spyOn(SSEStreamingApi.prototype, 'sleep').mockImplementation(function (
        this: SSEStreamingApi
      ) {
        return new Promise<void>((_resolve, reject) => sleepers.set(this, reject));
      });
      const readers: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>[] = [];
      const decoder = new TextDecoder();
      try {
        const app = new OpenAPIHono({ defaultHook: validationErrorHook });
        app.use('*', async (c, next) => {
          await next();
          // Of the matched GET routes, the first registered answers.
          const answered = matchedRoutes(c).find(route => route.method === 'GET');
          c.header('X-Test-Route', answered?.path ?? '');
        });
        makeApp(adapter, app);
        for (let i = 0; i < 2; i++) {
          const response = await app.request(DASHBOARD_SSE_PATH);
          expect(response.status).toBe(200);
          expect(response.headers.get('content-type')).toBe('text/event-stream');
          expect(response.headers.get('X-Test-Route')).toBe(DASHBOARD_SSE_PATH);
          if (!response.body) throw new Error('Missing SSE response body');
          const reader = response.body.getReader();
          readers.push(reader);
          expect(decoder.decode((await reader.read()).value)).toContain('"heartbeat"');
        }
        const [first, second] = readers;
        if (!first || !second) throw new Error('Missing dashboard readers');
        const broadcast = adapter.emitSSE(DASHBOARD_STREAM, 'first event');
        const frames = await Promise.all([first.read(), second.read()]);
        await broadcast;
        expect(frames.map(frame => decoder.decode(frame.value))).toEqual([
          'data: first event\n\n',
          'data: first event\n\n',
        ]);
        const firstSleeper = sleepers.values().next().value;
        if (!firstSleeper) throw new Error('Heartbeat wait was not reached');
        if (cleanup === 'abort') {
          await first.cancel();
        } else {
          firstSleeper(new Error('closed'));
          expect((await first.read()).done).toBe(true);
        }
        expect(transport.hasActiveStream(DASHBOARD_STREAM)).toBe(true);
        const nextBroadcast = adapter.emitSSE(DASHBOARD_STREAM, 'second event');
        expect(decoder.decode((await second.read()).value)).toBe('data: second event\n\n');
        await nextBroadcast;
        if (cleanup === 'abort') {
          firstSleeper(new Error('aborted'));
          await first.read();
        }
        expect(transport.hasActiveStream(DASHBOARD_STREAM)).toBe(true);
        await second.cancel();
        expect(transport.hasActiveStream(DASHBOARD_STREAM)).toBe(false);
      } finally {
        await Promise.all(readers.map(reader => reader.cancel()));
        for (const reject of sleepers.values()) reject(new Error('closed'));
        sleep.mockRestore();
        transport.stop();
      }
    });
  }
});

useProxyHeader();

describe('GET /api/auth/status', () => {
  beforeEach(() => {
    authEnabled = false;
    // `disabled` is the real default posture (no allowlist + no open-signup flag).
    signupMode = 'disabled';
    authInstance = null;
  });

  test('auth disabled → { enabled: false, signup: disabled }', async () => {
    const app = makeApp();
    const res = await app.request('/api/auth/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, signup: 'disabled' });
  });

  test('enabled + no allowlist → { enabled: true, signup: disabled } (safe default)', async () => {
    authEnabled = true;
    const app = makeApp();
    const res = await app.request('/api/auth/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, signup: 'disabled' });
  });

  test('enabled + allowlist → { enabled: true, signup: allowlist }', async () => {
    authEnabled = true;
    signupMode = 'allowlist';
    const app = makeApp();
    const res = await app.request('/api/auth/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, signup: 'allowlist' });
  });
});

describe('server-side /api/* gate', () => {
  beforeEach(() => {
    authEnabled = false;
    apiGateEnabled = false;
    authInstance = null;
    mockFindOrCreateUser.mockClear();
  });
  afterEach(() => {
    apiGateEnabled = false; // don't leak the gate into other describes
  });

  test('gate off (default) → /api/conversations is reachable unauthenticated', async () => {
    const res = await makeApp().request('/api/conversations');
    expect(res.status).toBe(200);
  });

  test('gate on + no identity → 401 on a protected /api route', async () => {
    apiGateEnabled = true;
    const res = await makeApp().request('/api/conversations');
    expect(res.status).toBe(401);
  });

  test('gate on + no identity → 401 on /api/dashboard/conversations (names conversations)', async () => {
    apiGateEnabled = true;
    const res = await makeApp().request('/api/dashboard/conversations');
    expect(res.status).toBe(401);
  });

  test('gate on → /api/auth/status stays public (login surface allowlisted)', async () => {
    apiGateEnabled = true;
    authEnabled = true;
    const res = await makeApp().request('/api/auth/status');
    expect(res.status).toBe(200);
  });

  test('gate on → /api/health is never blocked by the gate', async () => {
    apiGateEnabled = true;
    const res = await makeApp().request('/api/health');
    expect(res.status).toBe(200);
  });

  test('gate on + Better Auth session → protected route passes', async () => {
    apiGateEnabled = true;
    authEnabled = true;
    authInstance = {
      api: { getSession: async () => ({ user: { id: 'sess-1', name: 'A', email: 'a@x.io' } }) },
    };
    const res = await makeApp().request('/api/conversations');
    expect(res.status).toBe(200);
  });

  test('gate on + configured proxy header → protected route passes', async () => {
    apiGateEnabled = true;
    const res = await makeApp().request('/api/conversations', {
      headers: { 'X-Archon-User': 'alice' },
    });
    expect(res.status).toBe(200);
  });

  test('gate on + X-Archon-User that nobody configured → 401 and no user is created', async () => {
    delete process.env.ARCHON_WEB_AUTH_HEADER;
    apiGateEnabled = true;
    authEnabled = true;
    authInstance = { api: { getSession: async () => null } };
    const res = await makeApp().request('/api/conversations', {
      headers: { 'X-Archon-User': 'nobody' },
    });
    expect(res.status).toBe(401);
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
  });

  // Fail-closed: a session lookup that throws (e.g. DB outage) with NO trusted
  // header must NOT admit the request, and must not read as "signed out" either.
  test('gate on + session lookup throws + no header → 503 (fails closed)', async () => {
    apiGateEnabled = true;
    authEnabled = true;
    authInstance = {
      api: {
        getSession: async () => {
          throw new Error('PG connection refused');
        },
      },
    };
    const res = await makeApp().request('/api/conversations');
    expect(res.status).toBe(503);
  });
});

describe('runs ?mine filter — non-enforcing', () => {
  beforeEach(() => {
    authEnabled = false;
    signupMode = 'open';
    authInstance = null;
    mockListWorkflowRuns.mockClear();
    mockListConversations.mockClear();
    mockFindOrCreateUser.mockClear();
  });

  test('runs: no ?mine → listWorkflowRuns called without a userId filter', async () => {
    const app = makeApp();
    const res = await app.request('/api/workflows/runs');
    expect(res.status).toBe(200);
    const opts = mockListWorkflowRuns.mock.calls[0]?.[0];
    expect(opts?.userId).toBeUndefined();
  });

  test('runs: ?mine=true with the configured proxy header → filters by resolved userId', async () => {
    const app = makeApp();
    const res = await app.request('/api/workflows/runs?mine=true', {
      headers: { 'X-Archon-User': 'alice' },
    });
    expect(res.status).toBe(200);
    expect(mockFindOrCreateUser).toHaveBeenCalledWith('web', 'alice', 'alice', undefined);
    expect(mockListWorkflowRuns.mock.calls[0]?.[0]?.userId).toBe('user-from-alice');
  });

  test('runs: ?mine=true with a Better Auth session → session wins over header', async () => {
    authEnabled = true;
    authInstance = {
      api: {
        getSession: async () => ({ user: { id: 'sess-1', name: 'Sessioned', email: 's@x.io' } }),
      },
    };
    const app = makeApp();
    const res = await app.request('/api/workflows/runs?mine=true', {
      // header present too — session must take precedence
      headers: { 'X-Archon-User': 'header-user' },
    });
    expect(res.status).toBe(200);
    expect(mockFindOrCreateUser).toHaveBeenCalledWith('web', 'sess-1', 'Sessioned', 's@x.io');
    expect(mockListWorkflowRuns.mock.calls[0]?.[0]?.userId).toBe('user-from-sess-1');
  });

  // Run reads stay open: with no resolvable identity (no session, no header)
  // ?mine degrades to listing everything — NOT to an empty/zero-result gate.
  test('runs: ?mine=true with no identity → still returns all (no userId filter)', async () => {
    const app = makeApp();
    const res = await app.request('/api/workflows/runs?mine=true');
    expect(res.status).toBe(200);
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
    expect(mockListWorkflowRuns.mock.calls[0]?.[0]?.userId).toBeUndefined();
  });

  test.each(['/api/workflows/runs?mine=true', '/api/conversations?mine=true'])(
    '%s fails when the caller cannot be looked up, instead of listing everyone',
    async path => {
      mockFindOrCreateUser.mockRejectedValueOnce(new Error('identity store unavailable'));
      const res = await makeApp().request(path, { headers: { 'X-Archon-User': 'alice' } });
      expect(res.status).toBe(500);
      expect(mockListWorkflowRuns).not.toHaveBeenCalled();
      expect(mockListConversations).not.toHaveBeenCalled();
    }
  );

  test('the project forge read is refused when the caller cannot be looked up', async () => {
    apiGateEnabled = false;
    mockGetCodebase.mockClear();
    const path = '/api/codebases/project-1/forge';
    mockFindOrCreateUser.mockRejectedValueOnce(new Error('identity store unavailable'));
    const refused = await makeApp().request(path, { headers: { 'X-Archon-User': 'alice' } });
    expect(refused.status).toBe(503);
    expect(mockGetCodebase).not.toHaveBeenCalled();
    // An anonymous caller gets as far as the project, which does not exist here.
    expect((await makeApp().request(path)).status).toBe(404);
    expect(mockGetCodebase).toHaveBeenCalledTimes(1);
  });

  // Resilience: a Better Auth session lookup that throws (e.g. DB outage) must
  // fall through to the trusted proxy header rather than dropping attribution.
  test('runs: ?mine=true — session lookup throws → falls through to header', async () => {
    authEnabled = true;
    authInstance = {
      api: {
        getSession: async () => {
          throw new Error('PG connection refused');
        },
      },
    };
    const app = makeApp();
    const res = await app.request('/api/workflows/runs?mine=true', {
      headers: { 'X-Archon-User': 'fallback-user' },
    });
    expect(res.status).toBe(200);
    expect(mockFindOrCreateUser).toHaveBeenCalledWith(
      'web',
      'fallback-user',
      'fallback-user',
      undefined
    );
    expect(mockListWorkflowRuns.mock.calls[0]?.[0]?.userId).toBe('user-from-fallback-user');
  });
});

describe('per-request auth helpers', () => {
  async function request(headers?: RequestInit['headers']): Promise<Context> {
    let context: Context | undefined;
    const app = new Hono();
    app.get('/api/auth/providers', c => {
      context = c;
      return c.text('');
    });
    await app.request('/api/auth/providers', { headers });
    if (!context) throw new Error('Request did not reach the test handler');
    return context;
  }

  beforeEach(() => {
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();
    authEnabled = false;
    distinctUsers = false;
    authInstance = null;
    mockFindOrCreateUser.mockClear();
  });

  test('run actor uses session identity before proxy identity', async () => {
    authEnabled = true;
    authInstance = { api: { getSession: async () => ({ user: { id: 'session-user' } }) } };
    expect(await resolveRunActor(await request({ 'X-Archon-User': 'proxy-user' }))).toEqual({
      kind: 'user',
      userId: 'user-from-session-user',
    });
  });

  test('run actor uses a proxy identity with web auth off', async () => {
    expect(await resolveRunActor(await request({ 'X-Archon-User': 'proxy-user' }))).toEqual({
      kind: 'user',
      userId: 'user-from-proxy-user',
    });
  });

  for (const enabled of [false, true]) {
    test(`no identity with web auth ${enabled ? 'enabled' : 'disabled'} preserves unattributed requests`, async () => {
      authEnabled = enabled;
      distinctUsers = enabled;
      if (enabled) authInstance = { api: { getSession: async () => null } };
      const c = await request();
      expect(await resolveAuthContext(c)).toBeUndefined();
      expect(await resolveWebUserId(c)).toBeUndefined();
      expect(await resolveRunActor(c)).toEqual(
        enabled ? { kind: 'unidentified' } : { kind: 'operator' }
      );
      const result = await requireWebUser(c, 'Login to manage keys');
      expect(result).toHaveProperty('error');
      if (!('error' in result)) throw new Error('Expected authentication refusal');
      expect(result.error.status).toBe(401);
      expect(await result.error.json()).toEqual({ error: 'Login to manage keys' });
      expect(mockFindOrCreateUser).not.toHaveBeenCalled();
    });
  }

  test('session identity wins over a conflicting header for all three helpers', async () => {
    authEnabled = true;
    const getSession = mock(async (_args: unknown) => ({
      user: { id: 'session-user', name: 'Session Name', email: 'session@example.test' },
    }));
    authInstance = { api: { getSession } };
    const c = await request({ 'X-Archon-User': 'another-user', Cookie: 'session=test' });
    const expected = { userId: 'user-from-session-user', role: 'admin' as const };
    expect(await resolveAuthContext(c)).toEqual(expected);
    expect(await resolveWebUserId(c)).toBe(expected.userId);
    expect(await requireWebUser(c)).toEqual(expected);
    expect(getSession).toHaveBeenCalledWith({ headers: c.req.raw.headers });
    expect(mockFindOrCreateUser.mock.calls).toEqual([
      ['web', 'session-user', 'Session Name', 'session@example.test'],
      ['web', 'session-user', 'Session Name', 'session@example.test'],
      ['web', 'session-user', 'Session Name', 'session@example.test'],
    ]);
  });

  test('configured proxy header is trimmed and works without Better Auth', async () => {
    process.env.ARCHON_WEB_AUTH_HEADER = 'X-Trusted-User';
    const c = await request({ 'X-Trusted-User': '  proxy-user  ', 'X-Archon-User': 'ignored' });
    const expected = { userId: 'user-from-proxy-user', role: 'admin' as const };
    expect(await resolveAuthContext(c)).toEqual(expected);
    expect(await resolveWebUserId(c)).toBe(expected.userId);
    expect(await requireWebUser(c)).toEqual(expected);
    expect(mockFindOrCreateUser).toHaveBeenCalledWith('web', 'proxy-user', 'proxy-user', undefined);
    expect(await resolveAuthContext(await request({ 'X-Trusted-User': '   ' }))).toBeUndefined();
  });

  test('every identity reader ignores X-Archon-User once another header is configured', async () => {
    process.env.ARCHON_WEB_AUTH_HEADER = 'X-Trusted-User';
    distinctUsers = true;
    expect(await resolveRunActor(await request({ 'X-Trusted-User': 'proxy-user' }))).toEqual({
      kind: 'user',
      userId: 'user-from-proxy-user',
    });
    mockFindOrCreateUser.mockClear();

    const otherName = await request({ 'X-Archon-User': 'forged-user' });
    expect(await resolveAuthContext(otherName)).toBeUndefined();
    // Configuring the header makes the install multi-user, so a request that does not
    // supply it acts on no run; another header must not count as a supplied identity.
    expect(await resolveRunActor(otherName)).toEqual({ kind: 'unidentified' });
    const strict = await requireWebUser(otherName);
    if (!('error' in strict)) throw new Error('Expected authentication refusal');
    expect(strict.error.status).toBe(401);
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
  });

  test.each([undefined, '', '  '])(
    'with ARCHON_WEB_AUTH_HEADER %p and no login, X-Archon-User leaves the request unattributed',
    async configured => {
      if (configured === undefined) delete process.env.ARCHON_WEB_AUTH_HEADER;
      else process.env.ARCHON_WEB_AUTH_HEADER = configured;
      const c = await request({ 'X-Archon-User': 'nobody' });
      expect(await resolveWebUserId(c)).toBeUndefined();
      expect(await resolveRunActor(c)).toEqual({ kind: 'operator' });
      expect(await requireWebUser(c)).toHaveProperty('error');
      expect(mockFindOrCreateUser).not.toHaveBeenCalled();
    }
  );

  test('missing Better Auth session falls back to the trusted proxy for all three helpers', async () => {
    authEnabled = true;
    const getSession = mock(async (_args: unknown) => null);
    authInstance = { api: { getSession } };
    process.env.ARCHON_WEB_AUTH_HEADER = 'X-Trusted-User';
    const c = await request({ 'X-Trusted-User': 'proxy-user', 'X-Archon-User': 'ignored' });
    const expected = { userId: 'user-from-proxy-user', role: 'admin' as const };
    expect(await resolveAuthContext(c)).toEqual(expected);
    expect(await resolveWebUserId(c)).toBe(expected.userId);
    expect(await requireWebUser(c)).toEqual(expected);
    expect(getSession).toHaveBeenCalledTimes(3);
    expect(getSession).toHaveBeenCalledWith({ headers: c.req.raw.headers });
    expect(mockFindOrCreateUser.mock.calls).toEqual([
      ['web', 'proxy-user', 'proxy-user', undefined],
      ['web', 'proxy-user', 'proxy-user', undefined],
      ['web', 'proxy-user', 'proxy-user', undefined],
    ]);
  });

  test('session outage permits soft proxy attribution but strict identity returns 503', async () => {
    const sessionOutage = new Error('session store unavailable');
    authInstance = {
      api: {
        getSession: async () => {
          throw sessionOutage;
        },
      },
    };
    const c = await request({ 'X-Archon-User': 'proxy-user' });
    expect(await resolveAuthContext(c)).toEqual({ userId: 'user-from-proxy-user', role: 'admin' });
    expect(await resolveWebUserId(c)).toBe('user-from-proxy-user');
    mockFindOrCreateUser.mockClear();
    const result = await requireWebUser(c);
    if (!('error' in result)) throw new Error('Expected backend refusal');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { err: sessionOutage, path: c.req.path },
      'web.session_resolve_failed'
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      { err: sessionOutage },
      'web.session_resolve_failed'
    );
    expect(result.error.status).toBe(503);
    expect(await result.error.json()).toEqual({
      error: expect.stringMatching(/^Could not verify session.*archon doctor/),
    });
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
    expect(await resolveAuthContext(await request())).toBeUndefined();
    await expect(resolveWebUserId(await request())).rejects.toBe(sessionOutage);
    expect(await resolveRunActor(await request())).toEqual({
      kind: 'unresolved',
      error: sessionOutage,
    });
  });

  for (const source of ['session', 'header']) {
    test(`${source} identity storage outage is a failed lookup, not an absent user, and 503 for strict`, async () => {
      if (source === 'session')
        authInstance = { api: { getSession: async () => ({ user: { id: 'session-user' } }) } };
      const c = await request(source === 'header' ? { 'X-Archon-User': 'proxy-user' } : undefined);
      mockLogger.warn.mockClear();
      mockLogger.error.mockClear();
      const storageOutage = new Error('identity store unavailable');
      mockFindOrCreateUser.mockRejectedValueOnce(storageOutage);
      expect(await resolveAuthContext(c)).toBeUndefined();
      mockFindOrCreateUser.mockRejectedValueOnce(storageOutage);
      await expect(resolveWebUserId(c)).rejects.toBe(storageOutage);
      mockFindOrCreateUser.mockRejectedValueOnce(storageOutage);
      expect(await resolveRunActor(c)).toEqual({ kind: 'unresolved', error: storageOutage });
      mockFindOrCreateUser.mockRejectedValueOnce(storageOutage);
      const optional = await identifyOptionalWebUser(c);
      if (!('error' in optional)) throw new Error('Expected backend refusal');
      expect(optional.error.status).toBe(503);
      mockFindOrCreateUser.mockRejectedValueOnce(storageOutage);
      const result = await requireWebUser(c);
      if (!('error' in result)) throw new Error('Expected backend refusal');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        {
          err: storageOutage,
          ...(source === 'header' ? { headerPresent: true } : {}),
          path: c.req.path,
        },
        source === 'header' ? 'web.user_resolve_failed' : 'web.session_resolve_failed'
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: storageOutage, ...(source === 'header' ? { headerPresent: true } : {}) },
        'web.user_resolve_failed'
      );
      expect(result.error.status).toBe(503);
      expect(await result.error.json()).toEqual({
        error: expect.stringMatching(/^Could not verify web identity.*archon doctor/),
      });
    });
  }
});

describe('operator tokens', () => {
  const TOKEN = 'archon_op_factory-agent-token';
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  beforeEach(() => {
    authEnabled = false;
    apiGateEnabled = false;
    distinctUsers = false;
    authInstance = null;
    operatorTokens.clear();
    operatorTokens.set(TOKEN, 'factory-agent');
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();
  });
  afterEach(() => {
    apiGateEnabled = false;
    distinctUsers = false;
  });

  test('a valid token is the operator under its name, with or without web login', async () => {
    for (const gated of [false, true]) {
      apiGateEnabled = gated;
      distinctUsers = gated;
      const res = await makeApp().request('/api/operator-token/list', { headers: bearer(TOKEN) });
      expect({ gated, status: res.status }).toEqual({ gated, status: 200 });
    }
  });

  test('an unknown or revoked token is refused 401 on every install, and the token is never logged', async () => {
    for (const gated of [false, true]) {
      apiGateEnabled = gated;
      for (const path of ['/api/conversations', '/mcp']) {
        const res = await makeApp().request(path, { headers: bearer('archon_op_revoked') });
        expect({
          gated,
          path,
          status: res.status,
          challenge: res.headers.get('www-authenticate'),
        }).toEqual({ gated, path, status: 401, challenge: 'Bearer error="invalid_token"' });
      }
    }
    const logged = JSON.stringify([...mockLogger.warn.mock.calls, ...mockLogger.error.mock.calls]);
    expect(logged).not.toContain('archon_op_');
  });

  test('/mcp without a token is refused 401 with a Bearer challenge on every install', async () => {
    for (const gated of [false, true]) {
      apiGateEnabled = gated;
      const res = await makeApp().request('/mcp', { method: 'POST' });
      expect({ gated, status: res.status, challenge: res.headers.get('www-authenticate') }).toEqual(
        { gated, status: 401, challenge: 'Bearer' }
      );
    }
  });

  test('an Authorization value that is not an operator token is ignored', async () => {
    const res = await makeApp().request('/api/conversations', {
      headers: bearer('some-proxy-credential'),
    });
    expect(res.status).toBe(200);
  });

  test('on a gated install a token reaches the operator table and run attention, and the gate refuses it on every other route', async () => {
    apiGateEnabled = true;
    authEnabled = true;
    distinctUsers = true;
    authInstance = { api: { getSession: async () => null } };
    const app = makeApp();
    const end = await app.request('/api/item/end', {
      method: 'POST',
      headers: { ...bearer(TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    // Through the gate to the operation, which refuses the empty input.
    expect(end.status).toBe(400);
    expect(await end.json()).toMatchObject({ refusal: { code: 'input_invalid' } });
    expect(
      (await app.request('/api/runs/attention?countBy=kind', { headers: bearer(TOKEN) })).status
    ).not.toBe(401);
    // Routes only the gate refuses a token on: the route itself would answer the operator.
    for (const path of ['/api/codebases', '/api/config'])
      expect({
        path,
        status: (await app.request(path, { headers: bearer(TOKEN) })).status,
      }).toEqual({ path, status: 401 });
  });
});
