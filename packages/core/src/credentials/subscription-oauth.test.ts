import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

import {
  authorizationCodeFromPaste,
  longLivedAccessToken,
  mintOAuthApiKey,
  subscriptionTokenRequest,
  SubscriptionTokenError,
  type SubscriptionOAuthCredentials,
  type OAuthProviderInterface,
} from './subscription-oauth';

function makeCreds(expires: number): SubscriptionOAuthCredentials {
  return { type: 'oauth', access: 'stored-access', refresh: 'stored-refresh', expires };
}

function makeProvider(overrides?: Partial<OAuthProviderInterface>): {
  provider: OAuthProviderInterface;
  refreshToken: ReturnType<typeof mock>;
} {
  const refreshToken = mock(
    async (): Promise<SubscriptionOAuthCredentials> => ({
      type: 'oauth',
      access: 'refreshed-access',
      refresh: 'refreshed-refresh',
      expires: Date.now() + 3_600_000,
    })
  );
  const provider: OAuthProviderInterface = {
    storedExpiry: 'actual',
    login: async () => {
      throw new Error('not under test');
    },
    refreshToken,
    ...overrides,
  };
  return { provider, refreshToken };
}

describe('mintOAuthApiKey', () => {
  test('unexpired credential mints without refreshing and echoes the input blob', async () => {
    const { provider, refreshToken } = makeProvider();
    const creds = makeCreds(Date.now() + 3_600_000);

    const result = await mintOAuthApiKey(provider, creds);

    expect(refreshToken).not.toHaveBeenCalled();
    expect(result?.apiKey).toBe('stored-access');
    // Echoing the input lets the key-store's field comparison see "not
    // rotated" and skip the resave.
    expect(result?.newCredentials).toBe(creds);
  });

  test('expired credential refreshes BEFORE minting and returns the rotated blob', async () => {
    const { provider, refreshToken } = makeProvider();
    const creds = makeCreds(Date.now() - 1000);

    const result = await mintOAuthApiKey(provider, creds);

    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(result?.apiKey).toBe('refreshed-access');
    expect(result?.newCredentials.access).toBe('refreshed-access');
  });

  // The refresh decision at a fixed clock, 15 seconds either side of where it changes.
  test.each([
    ['actual', 'expires 4:45 from now', 4 * 60_000 + 45_000, true],
    ['actual', 'expires 5:15 from now', 5 * 60_000 + 15_000, false],
    ['early', 'stored expiry 15s ago', -15_000, true],
    ['early', 'stored expiry 15s ahead', 15_000, false],
  ] as const)(
    'storedExpiry %s, %s → refresh %p',
    async (storedExpiry, _label, offset, refreshes) => {
      const now = 1_000_000_000_000;
      const clock = spyOn(Date, 'now').mockReturnValue(now);
      try {
        const { provider, refreshToken } = makeProvider({ storedExpiry });
        const result = await mintOAuthApiKey(provider, makeCreds(now + offset));
        expect(refreshToken).toHaveBeenCalledTimes(refreshes ? 1 : 0);
        expect(result?.apiKey).toBe(refreshes ? 'refreshed-access' : 'stored-access');
      } finally {
        clock.mockRestore();
      }
    }
  );

  test('refresh failure propagates so the caller can log oauth_refresh_failed', async () => {
    const { provider } = makeProvider({
      refreshToken: async () => {
        throw new Error('invalid_grant');
      },
    });
    const creds = makeCreds(Date.now() - 1000);

    await expect(mintOAuthApiKey(provider, creds)).rejects.toThrow('invalid_grant');
  });

  test('unexpired credential with no access token yields null so the key store marks it unusable', async () => {
    const { provider, refreshToken } = makeProvider();
    const creds = { type: 'oauth', refresh: 'stored-refresh', expires: Date.now() + 3_600_000 };

    expect(await mintOAuthApiKey(provider, creds)).toBeNull();
    expect(refreshToken).not.toHaveBeenCalled();
  });

  test('a setup token mints its own access token and is never refreshed, though it has no expiry', async () => {
    const { provider, refreshToken } = makeProvider();
    const creds = longLivedAccessToken('setup-token');

    const result = await mintOAuthApiKey(provider, creds);

    expect(refreshToken).not.toHaveBeenCalled();
    expect(result).toEqual({ newCredentials: creds, apiKey: 'setup-token' });
  });
});

describe('authorizationCodeFromPaste', () => {
  test.each([
    ['a full redirect URL', 'http://localhost:1455/auth/callback?code=C1&state=S'],
    ['code#state', 'C1#S'],
    ['a query fragment', 'code=C1&state=S'],
    ['a bare code', '  C1  '],
  ])('takes the code from %s', (_label, input) => {
    expect(authorizationCodeFromPaste(input, 'S')).toBe('C1');
  });

  test('a pasted state that differs → state mismatch', () => {
    expect(() => authorizationCodeFromPaste('C1#other', 'S')).toThrow('OAuth state mismatch.');
  });

  test('a paste with no code → missing code', () => {
    expect(() => authorizationCodeFromPaste('   ', 'S')).toThrow('Missing authorization code.');
    expect(() => authorizationCodeFromPaste('http://localhost/cb?state=S', 'S')).toThrow(
      'Missing authorization code.'
    );
  });
});

describe('subscriptionTokenRequest', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('a 401 whose body stream fails still rejects with the 401', async () => {
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('stream broke'));
            },
          }),
          { status: 401 }
        ),
      { preconnect: realFetch.preconnect }
    );
    const rejected = await subscriptionTokenRequest('https://token.test', {}, 'Test token').catch(
      (e: unknown) => e
    );
    expect(rejected).toBeInstanceOf(SubscriptionTokenError);
    if (!(rejected instanceof SubscriptionTokenError)) return;
    expect(rejected.status).toBe(401);
  });
});
