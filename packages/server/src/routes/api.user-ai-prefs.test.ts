import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { useProxyHeader } from '../test-support/proxy-identity';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, DroppedUserAiPrefs } from '@archon/core';
import type { StoredAiPrefProblem } from '@archon/core/schemas/stored-ai-pref-problem';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must precede the dynamic import of ./api below. Exercises the
// per-user AI-preferences routes (GET/PATCH /api/auth/me/ai-prefs*).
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
mock.module('../auth', () => ({
  getAuth: () => null,
  isWebAuthEnabled: () => false,
  getSignupMode: () => 'disabled',
  isApiGateEnabled: () => false,
  installHasDistinctUsers: () => false,
  getMcpOAuth: () => ({ kind: 'off', reason: 'no_web_login' }),
  verifyMcpAccessToken: async () => null,
  webPersonOf: async () => null,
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
  findUserByPlatformIdentity: mock(async () => null),
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUser,
}));

// --- In-memory per-user prefs store (the unit under test, via mocked core) ---
type Entry = { provider: string; model: string; effort?: string };
type Prefs = {
  tiers?: Record<string, Entry>;
  aliases?: Record<string, Entry>;
  defaultProvider?: string;
  defaultModel?: string;
};
let prefsByUser: Record<string, Prefs> = {};

function applyPatch(
  current: Record<string, Entry>,
  patch: Record<string, Entry | null | undefined>
): Record<string, Entry> {
  const merged: Record<string, Entry> = {};
  for (const [k, v] of Object.entries(current)) {
    if (patch[k] !== null) merged[k] = v;
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== null && v !== undefined) merged[k] = v;
  }
  return merged;
}

/** What the store reports a write removed. */
let storeDrops: DroppedUserAiPrefs | undefined;

/** What the store reports cannot be used. */
let storeProblems: StoredAiPrefProblem[] | undefined;

const mockGetPrefs = mock(async (userId: string): Promise<Prefs> => prefsByUser[userId] ?? {});
const mockSetTiers = mock(async (userId: string, patch: Record<string, Entry | null>) => {
  const cur = prefsByUser[userId] ?? {};
  const tiers = applyPatch(cur.tiers ?? {}, patch);
  prefsByUser[userId] = {
    ...cur,
    ...(Object.keys(tiers).length ? { tiers } : { tiers: undefined }),
  };
  return storeDrops;
});
const mockSetAliases = mock(async (userId: string, patch: Record<string, Entry | null>) => {
  const cur = prefsByUser[userId] ?? {};
  const aliases = applyPatch(cur.aliases ?? {}, patch);
  prefsByUser[userId] = {
    ...cur,
    ...(Object.keys(aliases).length ? { aliases } : { aliases: undefined }),
  };
  return storeDrops;
});
const mockSetDefault = mock(
  async (userId: string, provider: string | null, model: string | null) => {
    const cur = prefsByUser[userId] ?? {};
    prefsByUser[userId] = {
      ...cur,
      defaultProvider: provider ?? undefined,
      defaultModel: model ?? undefined,
    };
  }
);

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
  persistProviderApiKey: mock(async () => ({})),
  InvalidProviderKeyError: class InvalidProviderKeyError extends Error {},
  removeCredential: mock(async () => false),
  installCredentialKinds: mock(async () => []),
  listConnectableVendors: () => ['anthropic'],
  buildAgentCredentialMatrix: () => [],
  normalizeCredentialVendor: (id: string) => id,
  SUBSCRIPTION_PROVIDERS: new Set<string>(['anthropic']),
  startOAuth: mock(async () => ({})),
  pollOAuth: mock(() => ({ status: 'pending' })),
}));

// The per-user AI prefs surface under test.
mock.module('@archon/core/db/user-ai-prefs-store', () => ({
  getUserAiPrefs: mockGetPrefs,
  getUserAiPrefsWithProblems: async (userId: string) => ({
    ...(await mockGetPrefs(userId)),
    ...(storeProblems ? { problems: storeProblems } : {}),
  }),
  setUserTiers: mockSetTiers,
  setUserAliases: mockSetAliases,
  setUserDefault: mockSetDefault,
  requireUserAiPrefs: mock(async () => ({})),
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

import { registerApiRoutes } from './api';
import { isArchonOwnedAuthPath } from '../auth/config';
import { getRegistration } from '@archon/providers';
import { registerBuiltinProviders, registerProvider } from '@archon/providers/in-process';

// The route validates tier/alias providers against the real registry, which is
// empty until the server bootstrap registers built-ins — do it here (idempotent).
registerBuiltinProviders();
// A provider with no reasoning control, as a community plugin may declare.
const claude = getRegistration('claude');
registerProvider({
  ...claude,
  id: 'no-effort',
  capabilities: { ...claude.capabilities, effortControl: false },
});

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
const JSON_HEADERS = { ...ALICE, 'Content-Type': 'application/json' };

useProxyHeader();

beforeEach(() => {
  prefsByUser = {};
  storeDrops = undefined;
  storeProblems = undefined;
  mockGetPrefs.mockClear();
  mockSetTiers.mockClear();
  mockSetAliases.mockClear();
  mockSetDefault.mockClear();
});

describe('GET /api/auth/me/ai-prefs', () => {
  test('401 when no web identity resolves', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs');
    expect(res.status).toBe(401);
  });

  test('200 with empty prefs for a new user', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs', { headers: ALICE });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(mockGetPrefs).toHaveBeenCalledWith('user-from-alice');
  });

  test('returns stored prefs', async () => {
    prefsByUser['user-from-alice'] = {
      tiers: { large: { provider: 'claude', model: 'opus' } },
      defaultProvider: 'codex',
    };
    const res = await makeApp().request('/api/auth/me/ai-prefs', { headers: ALICE });
    expect(await res.json()).toEqual({
      tiers: { large: { provider: 'claude', model: 'opus' } },
      defaultProvider: 'codex',
    });
  });

  test('serves what cannot be used; a write response does not', async () => {
    storeProblems = [{ part: 'tiers', name: 'large', problem: 'Cannot be used.' }];
    const app = makeApp();
    const read = await app.request('/api/auth/me/ai-prefs', { headers: ALICE });
    expect(await read.json()).toEqual({ problems: storeProblems });
    const write = await app.request('/api/auth/me/ai-prefs/tiers', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tiers: {} }),
    });
    expect(await write.json()).toEqual({});
  });

  test('path is exempt from the Better Auth catch-all', () => {
    expect(isArchonOwnedAuthPath('/api/auth/me/ai-prefs')).toBe(true);
    expect(isArchonOwnedAuthPath('/api/auth/me/ai-prefs/tiers')).toBe(true);
  });
});

describe('PATCH /api/auth/me/ai-prefs/tiers', () => {
  test('sets a tier and returns updated prefs', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/tiers', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tiers: { large: { provider: 'claude', model: 'opus' } } }),
    });
    expect(res.status).toBe(200);
    expect(mockSetTiers).toHaveBeenCalledWith('user-from-alice', {
      large: { provider: 'claude', model: 'opus' },
    });
    expect(await res.json()).toEqual({ tiers: { large: { provider: 'claude', model: 'opus' } } });
  });

  test('null unsets a tier', async () => {
    prefsByUser['user-from-alice'] = {
      tiers: {
        large: { provider: 'claude', model: 'opus' },
        small: { provider: 'claude', model: 'haiku' },
      },
    };
    const res = await makeApp().request('/api/auth/me/ai-prefs/tiers', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tiers: { large: null } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tiers: { small: { provider: 'claude', model: 'haiku' } } });
  });

  test('retired thinking config → 400 naming effort', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/tiers', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        tiers: { large: { provider: 'claude', model: 'opus', thinking: 'adaptive' } },
      }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('effort:');
    expect(mockSetTiers).not.toHaveBeenCalled();
  });

  test('401 without identity', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/tiers', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tiers: {} }),
    });
    expect(res.status).toBe(401);
  });
});

describe('PATCH /api/auth/me/ai-prefs/aliases', () => {
  test('sets an @alias and returns updated prefs', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { '@fast': { provider: 'claude', model: 'haiku' } } }),
    });
    expect(res.status).toBe(200);
    expect(mockSetAliases).toHaveBeenCalledWith('user-from-alice', {
      '@fast': { provider: 'claude', model: 'haiku' },
    });
  });

  test('reserved tier name as alias → 400', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { large: { provider: 'claude', model: 'opus' } } }),
    });
    expect(res.status).toBe(400);
    expect(mockSetAliases).not.toHaveBeenCalled();
  });

  test('alias without @ prefix → 400', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { fast: { provider: 'claude', model: 'haiku' } } }),
    });
    expect(res.status).toBe(400);
  });

  test('@ alone as alias → 400 with the shared message', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { '@': { provider: 'claude', model: 'haiku' } } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Alias name '@' must be '@' followed by a name (e.g. '@fast')."
    );
    expect(mockSetAliases).not.toHaveBeenCalled();
  });

  test('an @ alias saved before the rule tightened can still be removed', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { '@': null } }),
    });
    expect(res.status).toBe(200);
    expect(mockSetAliases).toHaveBeenCalledWith('user-from-alice', { '@': null });
  });

  test('an unset of any other bad alias name is still refused', async () => {
    for (const name of ['small', 'planner']) {
      const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ aliases: { [name]: null } }),
      });
      expect(res.status).toBe(400);
    }
    expect(mockSetAliases).not.toHaveBeenCalled();
  });

  test('null unsets an alias', async () => {
    prefsByUser['user-from-alice'] = {
      aliases: { '@fast': { provider: 'claude', model: 'haiku' } },
    };
    const res = await makeApp().request('/api/auth/me/ai-prefs/aliases', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ aliases: { '@fast': null } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });
});

describe.each([
  ['tiers', 'large', "tier 'large'"],
  ['aliases', '@fast', "alias '@fast'"],
])('a refused entry in a %s write', (column, name, label) => {
  test.each([
    [
      { provider: 'bogus', model: 'x' },
      `${label}: Unknown provider: 'bogus'. Available: claude, codex, no-effort`,
    ],
    // The effort schema's sentence, which `archon ai tier|alias set` refuses a wrong effort with too.
    [
      { provider: 'claude', model: 'opus', effort: 'extreme' },
      'effort: Invalid option: expected one of "minimal"|"low"|',
    ],
    [
      { provider: 'no-effort', model: 'x', effort: 'high' },
      `Provider 'no-effort' does not support effort (${label}).`,
    ],
  ])('%j → 400 with the shared text, nothing stored', async (entry, refusal) => {
    const res = await makeApp().request(`/api/auth/me/ai-prefs/${column}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ [column]: { [name]: entry } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(refusal);
    expect(mockSetTiers).not.toHaveBeenCalled();
    expect(mockSetAliases).not.toHaveBeenCalled();
  });
});

describe.each([
  ['tiers', { tiers: { large: { provider: 'claude', model: 'opus' } } }],
  ['aliases', { aliases: { '@keep': { provider: 'claude', model: 'haiku' } } }],
])('entries a %s write removed because they were not valid', (column, body) => {
  async function patch(): Promise<unknown> {
    const res = await makeApp().request(`/api/auth/me/ai-prefs/${column}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  test.each<[DroppedUserAiPrefs]>([[{ kind: 'entries', names: ['old'] }], [{ kind: 'all' }]])(
    'the response passes on %j from the store',
    async dropped => {
      storeDrops = dropped;
      expect(await patch()).toEqual({ ...body, dropped });
    }
  );

  test('the field is absent when nothing was removed', async () => {
    expect(await patch()).not.toHaveProperty('dropped');
  });
});

describe('PATCH /api/auth/me/ai-prefs/default', () => {
  test('sets the default provider (model pin cleared when omitted)', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: 'claude' }),
    });
    expect(res.status).toBe(200);
    expect(mockSetDefault).toHaveBeenCalledWith('user-from-alice', 'claude', null);
    expect(await res.json()).toEqual({ defaultProvider: 'claude' });
  });

  test('sets provider + model atomically and echoes both', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: 'codex', model: 'gpt-5.5' }),
    });
    expect(res.status).toBe(200);
    expect(mockSetDefault).toHaveBeenCalledWith('user-from-alice', 'codex', 'gpt-5.5');
    expect(await res.json()).toEqual({ defaultProvider: 'codex', defaultModel: 'gpt-5.5' });
  });

  test('null clears the default (provider + model)', async () => {
    prefsByUser['user-from-alice'] = { defaultProvider: 'codex', defaultModel: 'gpt-5.5' };
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: null }),
    });
    expect(res.status).toBe(200);
    expect(mockSetDefault).toHaveBeenCalledWith('user-from-alice', null, null);
  });

  test('model without provider → 400', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: null, model: 'opus' }),
    });
    expect(res.status).toBe(400);
    expect(mockSetDefault).not.toHaveBeenCalled();
  });

  test('unknown provider → 400', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: 'bogus' }),
    });
    expect(res.status).toBe(400);
    expect(mockSetDefault).not.toHaveBeenCalled();
  });

  test('401 without identity', async () => {
    const res = await makeApp().request('/api/auth/me/ai-prefs/default', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    expect(res.status).toBe(401);
  });
});
