import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';

interface SignupUser {
  email?: string;
  name?: string;
}

interface AuthOptions {
  database: unknown;
  secret: string;
  trustedOrigins?: string[];
  emailAndPassword: { enabled: boolean; disableSignUp: boolean };
  user: { modelName: string };
  session: { modelName: string };
  account: { modelName: string };
  verification: { modelName: string };
  plugins?: FakePlugin[];
  databaseHooks: {
    user: {
      create: {
        before: (user: SignupUser) => Promise<{ data: SignupUser }>;
      };
    };
  };
}

/** A plugin: the mocked `mcp()`'s options, or Archon's own token check. */
interface FakePlugin {
  id: string;
  options?: Record<string, unknown>;
}

interface FakeAuth {
  handler: () => Response;
  api: Record<string, never>;
}

interface FakeLogger {
  info: () => void;
  error: (fields: object, event: string) => void;
}

let capturedOptions: AuthOptions | undefined;
let poolOptions: { connectionString: string; max: number } | undefined;
let pool: FakePool | undefined;
const endPool = mock(async (): Promise<void> => undefined);
const logError = mock((_fields: object, _event: string): void => undefined);

/** An EventEmitter, as pg's Pool is: emitting `error` with no listener throws. */
class FakePool extends EventEmitter {
  constructor(options: { connectionString: string; max: number }) {
    super();
    poolOptions = options;
    pool = this;
  }

  end = endPool;
}

class FakeAPIError extends Error {
  readonly status: string;

  constructor(status: string, options: { message: string }) {
    super(options.message);
    this.status = status;
  }
}

// The real modules, loaded before they are mocked: a factory that imports its own
// specifier deadlocks on these, whose modules import one another.
const realBetterAuth = await import('better-auth');
const realBetterAuthApi = await import('better-auth/api');
const realMcp = await import('@better-auth/mcp');

mock.module('better-auth', () => ({
  ...realBetterAuth,
  betterAuth: (options: AuthOptions): FakeAuth => {
    capturedOptions = options;
    return { handler: mock((): Response => new Response()), api: {} };
  },
}));

mock.module('better-auth/api', () => ({
  ...realBetterAuthApi,
  APIError: FakeAPIError,
}));
mock.module('@better-auth/mcp', () => ({
  ...realMcp,
  mcp: (options: Record<string, unknown>): FakePlugin => ({ id: 'mcp', options }),
}));
mock.module('pg', (): { Pool: typeof FakePool } => ({ Pool: FakePool }));
// The grant store opens core's database; these tests build the instance and serve no request.
mock.module('@archon/core/db/oauth-grants', () => ({
  listOAuthGrants: mock(async () => []),
  revokeOAuthGrant: mock(async () => false),
  endRevokedOAuthGrants: mock(async () => 0),
}));
mock.module('@archon/paths', (): { createLogger: () => FakeLogger } => ({
  createLogger: (): FakeLogger => ({
    info: mock((): undefined => undefined),
    error: logError,
  }),
}));

const { closeAuth, getAuth, getMcpOAuth, resetAuthForTest } = await import('./instance');
const { mcpTokenHash } = await import('./mcp-oauth');

const DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/archon';
const SECRET = 'a-secure-better-auth-secret-with-32-characters';

function enabledEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL,
    BETTER_AUTH_SECRET: SECRET,
    ARCHON_AUTH_OPEN_SIGNUP: 'true',
    ...overrides,
  };
}

function signupHook(): AuthOptions['databaseHooks']['user']['create']['before'] {
  const hook = capturedOptions?.databaseHooks.user.create.before;
  if (!hook) throw new Error('Better Auth signup hook was not configured');
  return hook;
}

beforeEach((): void => {
  capturedOptions = undefined;
  poolOptions = undefined;
  pool = undefined;
  endPool.mockClear();
  logError.mockClear();
  resetAuthForTest();
});

afterEach(async (): Promise<void> => {
  await closeAuth();
  resetAuthForTest();
});

describe('getAuth', (): void => {
  test('returns null without both PostgreSQL and a signing secret', (): void => {
    expect(getAuth({})).toBeNull();
    expect(capturedOptions).toBeUndefined();
    expect(poolOptions).toBeUndefined();
  });

  test('constructs the configured PostgreSQL email/password instance', (): void => {
    const auth = getAuth(
      enabledEnv({
        ARCHON_PUBLIC_URL: 'https://archon.example.test/tools/archon',
        BETTER_AUTH_TRUSTED_ORIGINS: 'https://one.example.test, https://two.example.test',
      })
    );

    expect(auth).not.toBeNull();
    expect(poolOptions).toEqual({ connectionString: DATABASE_URL, max: 5 });
    expect(capturedOptions).toMatchObject({
      secret: SECRET,
      trustedOrigins: [
        'https://archon.example.test',
        'https://one.example.test',
        'https://two.example.test',
      ],
      emailAndPassword: { enabled: true, disableSignUp: false },
      user: { modelName: 'remote_agent_auth_user' },
      session: { modelName: 'remote_agent_auth_session' },
      account: { modelName: 'remote_agent_auth_account' },
      verification: { modelName: 'remote_agent_auth_verification' },
    });
  });

  test('an idle connection PostgreSQL drops is logged once, not thrown', (): void => {
    getAuth(enabledEnv());
    const client = new EventEmitter();
    const err = Object.assign(new Error('terminating connection'), { code: '57P01' });

    pool?.emit('connect', client);
    // pg-pool's own listener on an idle client passes the client's error on to the pool.
    client.on('error', error => pool?.emit('error', error, client));

    expect(() => client.emit('error', err)).not.toThrow();
    expect(logError.mock.calls).toEqual([[{ err }, 'web_auth.postgres_pool_connection_failed']]);
  });

  test('a connection PostgreSQL drops while a request holds it is logged once, not thrown', (): void => {
    getAuth(enabledEnv());
    const client = new EventEmitter();
    const err = Object.assign(new Error('terminating connection'), { code: '57P01' });

    pool?.emit('connect', client);

    expect(() => {
      client.emit('error', err);
      // pg emits a second error when the socket then closes.
      client.emit('error', new Error('Connection terminated unexpectedly'));
    }).not.toThrow();
    expect(logError.mock.calls).toEqual([[{ err }, 'web_auth.postgres_pool_connection_failed']]);
  });
});

describe('signup hook', (): void => {
  test('rejects signup when the safe default disables it', async (): Promise<void> => {
    getAuth(enabledEnv({ ARCHON_AUTH_OPEN_SIGNUP: undefined }));
    expect(capturedOptions?.emailAndPassword.disableSignUp).toBe(true);
    await expect(signupHook()({ email: 'person@example.test' })).rejects.toThrow(
      'Signup is disabled.'
    );
  });

  test('rejects missing and non-allowlisted email addresses', async (): Promise<void> => {
    getAuth(
      enabledEnv({
        ARCHON_AUTH_OPEN_SIGNUP: undefined,
        ARCHON_AUTH_ALLOWED_EMAILS: 'allowed@example.test',
      })
    );

    await expect(signupHook()({ name: 'Missing Email' })).rejects.toMatchObject({
      message: 'Email is required.',
      status: 'BAD_REQUEST',
    });
    await expect(signupHook()({ email: 'other@example.test' })).rejects.toThrow(
      'This email is not on the invite allowlist.'
    );
  });

  test('returns the original user for allowlisted and open signup', async (): Promise<void> => {
    const allowlisted = { email: 'allowed@example.test', name: 'Allowed' };
    getAuth(
      enabledEnv({
        ARCHON_AUTH_OPEN_SIGNUP: undefined,
        ARCHON_AUTH_ALLOWED_EMAILS: 'allowed@example.test',
      })
    );
    await expect(signupHook()(allowlisted)).resolves.toEqual({ data: allowlisted });

    await closeAuth();
    resetAuthForTest();
    capturedOptions = undefined;
    const open = { email: 'anyone@example.test', name: 'Anyone' };
    getAuth(enabledEnv());
    await expect(signupHook()(open)).resolves.toEqual({ data: open });
  });
});

describe('MCP OAuth plugins', (): void => {
  test('are absent, and OAuth is off, without a public URL at the root of its host', (): void => {
    getAuth(enabledEnv({ ARCHON_PUBLIC_URL: 'https://archon.example.test/tools/archon' }));
    expect(capturedOptions?.plugins).toEqual([]);
    expect(getMcpOAuth()).toEqual({ kind: 'off', reason: 'public_url_has_path' });
  });

  test('issue opaque hashed tokens for <public>/mcp under the issuer <public>/api/auth, to clients registered by CIMD or DCR only', async (): Promise<void> => {
    getAuth(enabledEnv({ ARCHON_PUBLIC_URL: 'https://archon.example.test' }));
    const plugins = capturedOptions?.plugins ?? [];
    expect(plugins.map(p => p.id)).toEqual([
      'mcp',
      'cimd',
      'archon-mcp-client-expiry',
      'archon-mcp-oauth',
    ]);
    const mcp = plugins.find(p => p.id === 'mcp');
    expect(mcp?.options).toMatchObject({
      resource: 'https://archon.example.test/mcp',
      scopes: ['operator:read', 'operator:write', 'offline_access'],
      disableJwtPlugin: true,
      prefix: { opaqueAccessToken: 'archon_at_', refreshToken: 'archon_rt_' },
      grantTypes: ['authorization_code', 'refresh_token'],
      refreshTokenReuseInterval: 0,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
    });
    const { hash } = mcp?.options?.storeTokens as { hash: (token: string) => Promise<string> };
    expect(await hash('a-token')).toBe(mcpTokenHash('a-token'));
    // No session-backed client CRUD: the DCR expiry reads a client without a discovery as DCR.
    const clientPrivileges = mcp?.options?.clientPrivileges as () => boolean;
    expect(clientPrivileges()).toBe(false);
    expect(getMcpOAuth()).toEqual({
      kind: 'on',
      issuer: 'https://archon.example.test/api/auth',
      resource: 'https://archon.example.test/mcp',
    });
  });

  test('OAuth reads as off without web login, even with a public URL', (): void => {
    expect(getAuth({ ARCHON_PUBLIC_URL: 'https://archon.example.test' })).toBeNull();
    expect(getMcpOAuth()).toEqual({ kind: 'off', reason: 'no_web_login' });
  });
});
