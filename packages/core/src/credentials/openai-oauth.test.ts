// @archon-test-isolated
import { describe, test, expect, afterEach, mock, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { captureOutput } from '@archon/paths/test-utils';
import { createMockLogger } from '../test/mocks/logger';

// Anything this flow logs lands here, so a test can prove no token is in it.
const paths = await import('@archon/paths');
const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({ ...paths, createLogger: () => mockLogger }));

const { openaiOAuthProvider } = await import('./openai-oauth');
import {
  mintOAuthApiKey,
  SubscriptionTokenError,
  type OAuthLoginCallbacks,
} from './subscription-oauth';

/** Build an unsigned JWT-shaped token with the given payload. */
function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

const ACCESS_WITH_ACCOUNT = fakeJwt({
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-42' },
});
const ACCESS_WITHOUT_ACCOUNT = fakeJwt({ sub: 'nobody' });

// fetch stub — restored after each test (no mock.module; global only).
const realFetch = globalThis.fetch;
let lastRequest: { url: string; method?: string; body: URLSearchParams } | undefined;
function installFetch(
  implementation: (
    ...args: Parameters<typeof globalThis.fetch>
  ) => ReturnType<typeof globalThis.fetch>
): void {
  globalThis.fetch = Object.assign(implementation, { preconnect: realFetch.preconnect });
}

function stubTokenEndpoint(status: number, json: unknown): void {
  installFetch(async (input, init) => {
    lastRequest = {
      url: String(input),
      method: init?.method,
      body: new URLSearchParams(String(init?.body)),
    };
    return new Response(JSON.stringify(json), { status });
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  lastRequest = undefined;
});

/**
 * Run the login with callbacks that capture the authorize URL and answer the
 * paste prompt with `paste(url)` — by default the redirect carrying the URL's state.
 */
async function login(
  paste: (authorizeUrl: URL) => string = url =>
    `http://localhost:1455/auth/callback?code=CODE&state=${url.searchParams.get('state')}`
): Promise<{ result: Awaited<ReturnType<typeof openaiOAuthProvider.login>>; url: URL }> {
  let authorizeUrl: URL | undefined;
  const callbacks: OAuthLoginCallbacks = {
    onAuth: info => {
      authorizeUrl = new URL(info.url);
    },
    onDeviceCode: () => undefined,
    onManualCodeInput: async () => {
      if (!authorizeUrl) throw new Error('onManualCodeInput before onAuth');
      return paste(authorizeUrl);
    },
    onPrompt: async () => '',
    onSelect: async () => undefined,
  };
  const result = await openaiOAuthProvider.login(callbacks);
  if (!authorizeUrl) throw new Error('login never called onAuth');
  return { result, url: authorizeUrl };
}

const EXCHANGE_RESPONSE = {
  access_token: ACCESS_WITH_ACCOUNT,
  refresh_token: 'rt-1',
  expires_in: 3600,
  id_token: 'idt-1',
};

describe('openaiOAuthProvider.login', () => {
  test('asks for the Codex-client authorize URL and exchanges the pasted code with its PKCE verifier', async () => {
    stubTokenEndpoint(200, EXCHANGE_RESPONSE);
    const before = Date.now();
    const { result, url } = await login();
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(url.searchParams.get('scope')).toBe('openid profile email offline_access');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('id_token_add_organizations')).toBe('true');
    expect(lastRequest!.url).toBe('https://auth.openai.com/oauth/token');
    expect(lastRequest!.method).toBe('POST');
    expect(lastRequest!.body.get('grant_type')).toBe('authorization_code');
    expect(lastRequest!.body.get('code')).toBe('CODE');
    expect(lastRequest!.body.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    // The challenge is the base64url SHA-256 of the verifier sent with the exchange.
    const verifier = lastRequest!.body.get('code_verifier') ?? '';
    expect(url.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url')
    );
    // The id_token is KEPT (#1924); no `type` field is added to the blob.
    const { expires, ...rest } = result;
    expect(rest).toEqual({
      access: ACCESS_WITH_ACCOUNT,
      refresh: 'rt-1',
      accountId: 'acct-42',
      id_token: 'idt-1',
    });
    expect(expires).toBeGreaterThanOrEqual(before + 3600 * 1000);
  });

  test('every login gets fresh verifier/state material', async () => {
    stubTokenEndpoint(200, EXCHANGE_RESPONSE);
    const a = await login();
    const verifierA = lastRequest!.body.get('code_verifier');
    const b = await login();
    expect(a.url.searchParams.get('state')).not.toBe(b.url.searchParams.get('state'));
    expect(lastRequest!.body.get('code_verifier')).not.toBe(verifierA);
  });

  test('a pasted state that does not match → rejects before any token request', async () => {
    stubTokenEndpoint(200, EXCHANGE_RESPONSE);
    await expect(login(() => 'CODE#wrong-state')).rejects.toThrow('OAuth state mismatch.');
    expect(lastRequest).toBeUndefined();
  });

  test('a paste with no code → rejects', async () => {
    await expect(login(() => '   ')).rejects.toThrow('Missing authorization code.');
  });

  test('missing id_token → fails loud (never store a #1924-broken blob)', async () => {
    stubTokenEndpoint(200, { ...EXCHANGE_RESPONSE, id_token: undefined });
    await expect(login()).rejects.toThrow(/id_token/);
  });

  test('access token without the account claim → fails loud (mirrors Pi)', async () => {
    stubTokenEndpoint(200, { ...EXCHANGE_RESPONSE, access_token: ACCESS_WITHOUT_ACCOUNT });
    await expect(login()).rejects.toThrow(/account id/);
  });
});

test('a login, a refresh and a rejected refresh print no token, code or verifier', async () => {
  const output = captureOutput();
  // `captureOutput` leaves some console methods alone, such as `trace`, so every one is spied on.
  const consoleSpies = (Object.keys(console) as (keyof Console)[])
    .filter(method => typeof console[method] === 'function')
    .map(method => spyOn(console, method as 'log').mockImplementation(() => undefined));
  let verifier = '';
  const calls: unknown[] = [];
  try {
    stubTokenEndpoint(200, EXCHANGE_RESPONSE);
    const { result } = await login(
      url =>
        `http://localhost:1455/auth/callback?code=auth-code-secret&state=${url.searchParams.get('state')}`
    );
    verifier = lastRequest!.body.get('code_verifier') ?? '';
    stubTokenEndpoint(200, { ...EXCHANGE_RESPONSE, refresh_token: 'rt-2', id_token: 'idt-2' });
    const refreshed = await openaiOAuthProvider.refreshToken(result);
    for (const status of [401, 500]) {
      stubTokenEndpoint(status, {
        error: 'invalid_grant',
        access_token: 'rejected-access',
        refresh_token: 'rt-3',
        id_token: 'idt-3',
      });
      await expect(openaiOAuthProvider.refreshToken(refreshed)).rejects.toMatchObject({ status });
    }
    calls.push(
      ...(['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const).flatMap(
        level => mockLogger[level].mock.calls
      ),
      ...consoleSpies.flatMap(spy => spy.mock.calls)
    );
  } finally {
    for (const spy of consoleSpies) spy.mockRestore();
    output.restore();
  }
  expect(verifier).not.toBe('');
  const printed = output.text() + Bun.inspect(calls, { depth: 10 });
  for (const secret of [
    ACCESS_WITH_ACCOUNT,
    'rejected-access',
    'rt-1',
    'rt-2',
    'rt-3',
    'idt-1',
    'idt-2',
    'idt-3',
    'auth-code-secret',
    verifier,
  ]) {
    expect(printed).not.toContain(secret);
  }
});

describe('openaiOAuthProvider.refreshToken', () => {
  const stored = {
    access: 'old-access',
    refresh: 'old-refresh',
    expires: 1,
    accountId: 'acct-42',
    id_token: 'old-idt',
  };

  test('rotates access/refresh/id_token from the response', async () => {
    stubTokenEndpoint(200, {
      access_token: ACCESS_WITH_ACCOUNT,
      refresh_token: 'new-refresh',
      expires_in: 1800,
      id_token: 'new-idt',
    });
    const next = await openaiOAuthProvider.refreshToken(stored);
    expect(next.access).toBe(ACCESS_WITH_ACCOUNT);
    expect(next.refresh).toBe('new-refresh');
    expect(next.id_token).toBe('new-idt');
  });

  test('an expired blob without a refresh token → the mint rejects', async () => {
    await expect(mintOAuthApiKey(openaiOAuthProvider, { access: 'a', expires: 1 })).rejects.toThrow(
      /no refresh token/
    );
  });

  test('a network failure carries no status', async () => {
    installFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const unreachable = await openaiOAuthProvider.refreshToken(stored).catch((e: unknown) => e);
    expect(unreachable).toBeInstanceOf(SubscriptionTokenError);
    if (!(unreachable instanceof SubscriptionTokenError)) return;
    expect(unreachable.status).toBeUndefined();
  });
});

describe('a blob written by the current release', () => {
  const blob = (expiresInMs: number): Record<string, unknown> => ({
    access: ACCESS_WITH_ACCOUNT,
    refresh: 'r',
    expires: Date.now() + expiresInMs,
    accountId: 'acct',
    id_token: 'idt',
    extra: 'kept',
  });
  const mint = (creds: Record<string, unknown>) => mintOAuthApiKey(openaiOAuthProvider, creds);

  test('with ten minutes left mints unchanged, without a request', async () => {
    let fetched = 0;
    installFetch(async () => {
      fetched++;
      return new Response('{}');
    });
    const stored = blob(10 * 60_000);
    const out = await mint(stored);
    expect(out!.newCredentials).toBe(stored);
    expect(out!.apiKey).toBe(ACCESS_WITH_ACCOUNT);
    expect(fetched).toBe(0);
  });

  test('with four minutes left refreshes and keeps every stored field the response omits', async () => {
    const rotated = fakeJwt({ sub: 'no-account-claim' });
    stubTokenEndpoint(200, { access_token: rotated, expires_in: 3600 });
    const before = Date.now();
    const out = await mint(blob(4 * 60_000));
    const after = Date.now();
    expect(lastRequest!.url).toBe('https://auth.openai.com/oauth/token');
    expect(lastRequest!.method).toBe('POST');
    expect(Object.fromEntries(lastRequest!.body)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      refresh_token: 'r',
    });
    const { expires, ...rest } = out!.newCredentials;
    expect(rest).toEqual({
      access: rotated,
      refresh: 'r',
      accountId: 'acct',
      id_token: 'idt',
      extra: 'kept',
    });
    // Raw expiry: no write-time skew.
    expect(expires).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(expires).toBeLessThanOrEqual(after + 3_600_000);
  });

  test('a refresh answered 401 or 500 rejects carrying that status', async () => {
    for (const status of [401, 500]) {
      stubTokenEndpoint(status, { error: 'invalid_grant', access_token: 'leaked-token' });
      const rejected = await mint(blob(60_000)).catch((e: unknown) => e);
      expect(rejected).toBeInstanceOf(SubscriptionTokenError);
      if (!(rejected instanceof SubscriptionTokenError)) return;
      expect(rejected.status).toBe(status);
      expect(rejected.message).not.toContain('leaked-token');
    }
  });
});
