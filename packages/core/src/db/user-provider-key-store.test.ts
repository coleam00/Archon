// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';
import { createMockLogger } from '../test/mocks/logger';

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  getCredentialKeyPath: mock(() => '/mock/.archon/credential-key'),
}));

const mockQuery = createMockQuery();
mock.module('./connection', () => ({
  pool: { query: mockQuery },
  getDialect: () => mockPostgresDialect,
}));

import { SubscriptionTokenError } from '../credentials/subscription-oauth';
import { openaiOAuthProvider } from '../credentials/openai-oauth';
const mockMintSubscription = mock(
  async (_provider: unknown, creds: Record<string, unknown>) =>
    ({ newCredentials: creds, apiKey: 'minted-oauth-key' }) as {
      newCredentials: Record<string, unknown>;
      apiKey: string;
    } | null
);
const subscriptionOAuth = await import('../credentials/subscription-oauth');
mock.module('../credentials/subscription-oauth', () => ({
  ...subscriptionOAuth,
  mintOAuthApiKey: mockMintSubscription,
}));

import { encryptToken, decryptToken, getEncryptionKey } from '../utils/token-crypto';
import {
  saveUserProviderKey,
  listUserProviderKeys,
  deleteUserProviderKey,
  getDecryptedProviderCredential,
  getStoredCredentialStatus,
} from './user-provider-key-store';
import type { UserProviderKeyRow } from './user-provider-key-store';
import { checkCredentialStatuses } from '@archon/provider-contract/conformance';

function apiKeyRow(overrides: Partial<UserProviderKeyRow> = {}): UserProviderKeyRow {
  const key = getEncryptionKey();
  return {
    id: 'pk-1',
    user_id: 'user-1',
    provider: 'openrouter',
    kind: 'api_key',
    api_key_encrypted: encryptToken('sk-or-test', key),
    oauth_creds_encrypted: null,
    label: 'Personal OpenRouter key',
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

/** Fixed future expiry so exact-equality assertions on rawCreds stay stable. */
const OAUTH_BLOB_EXPIRES = 4102444800000; // 2100-01-01

function oauthRow(overrides: Partial<UserProviderKeyRow> = {}): UserProviderKeyRow {
  const key = getEncryptionKey();
  return {
    id: 'pk-2',
    user_id: 'user-1',
    provider: 'claude',
    kind: 'oauth',
    api_key_encrypted: null,
    // Well-formed blob: `expires` must be numeric — the store rejects rows
    // without it before calling the subscription mint path (oauth_malformed_expires).
    oauth_creds_encrypted: encryptToken(
      JSON.stringify({ access: 'oauth-bearer', expires: OAUTH_BLOB_EXPIRES }),
      key
    ),
    label: 'Claude subscription',
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

const UNREADABLE = {
  state: 'unusable',
  source: 'archon',
  evidence: 'The stored credential cannot be read.',
} as const;

const ROTATION_NOT_SAVED = {
  state: 'unusable',
  source: 'archon',
  evidence:
    'The refreshed credential could not be saved, and the refresh invalidated the stored one.',
} as const;

describe('user-provider-key-store', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  describe('saveUserProviderKey', () => {
    test('encrypts the api key before persisting (plaintext never stored)', async () => {
      await saveUserProviderKey({
        userId: 'user-1',
        provider: 'openrouter',
        kind: 'api_key',
        apiKey: 'sk-or-plaintext',
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      const params = mockQuery.mock.calls[0]?.[1] as unknown[];
      const apiKeyEnc = params[3] as string;
      const oauthEnc = params[4] as string | null;
      expect(apiKeyEnc).not.toBe('sk-or-plaintext');
      expect(oauthEnc).toBeNull();
    });

    test('encrypts the oauth blob before persisting', async () => {
      await saveUserProviderKey({
        userId: 'user-1',
        provider: 'codex',
        kind: 'oauth',
        oauthCreds: { access: 'tok-xyz', refresh: 'rfk-abc' },
      });
      const params = mockQuery.mock.calls[0]?.[1] as unknown[];
      const apiKeyEnc = params[3] as string | null;
      const oauthEnc = params[4] as string;
      expect(apiKeyEnc).toBeNull();
      expect(oauthEnc).not.toContain('tok-xyz');
      expect(oauthEnc).not.toContain('rfk-abc');
    });

    test("throws when kind='api_key' but apiKey is missing", async () => {
      await expect(
        saveUserProviderKey({ userId: 'user-1', provider: 'openrouter', kind: 'api_key' })
      ).rejects.toThrow(/requires apiKey/);
    });

    test("throws when kind='oauth' but oauthCreds is missing", async () => {
      await expect(
        saveUserProviderKey({ userId: 'user-1', provider: 'codex', kind: 'oauth' })
      ).rejects.toThrow(/requires oauthCreds/);
    });
  });

  describe('listUserProviderKeys', () => {
    test('returns provider/kind/label only — no encrypted fields', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          { provider: 'claude', kind: 'api_key', label: 'Anthropic key' },
          { provider: 'openrouter', kind: 'api_key', label: null },
        ])
      );
      const rows = await listUserProviderKeys('user-1');
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r).not.toHaveProperty('api_key_encrypted');
        expect(r).not.toHaveProperty('oauth_creds_encrypted');
      }
      // SQL should select only metadata columns.
      const sql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sql).toContain('SELECT provider, kind, label');
      expect(sql).not.toContain('api_key_encrypted');
      expect(sql).not.toContain('oauth_creds_encrypted');
    });
  });

  describe('deleteUserProviderKey', () => {
    test('issues a DELETE scoped by user and provider', async () => {
      await deleteUserProviderKey('user-1', 'openrouter');
      const sql = mockQuery.mock.calls[0]?.[0] as string;
      const params = mockQuery.mock.calls[0]?.[1] as unknown[];
      expect(sql).toContain('DELETE FROM remote_agent_user_provider_keys');
      expect(params).toEqual(['user-1', 'openrouter']);
    });
  });

  describe('getDecryptedProviderCredential', () => {
    test('returns decrypted api_key credential', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([apiKeyRow()]));
      const cred = await getDecryptedProviderCredential('user-1', 'openrouter');
      expect(cred).toEqual({
        state: 'usable',
        source: 'archon',
        credential: { kind: 'api_key', apiKey: 'sk-or-test' },
      });
    });

    test('no row → not_connected', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      expect(await getDecryptedProviderCredential('user-x', 'openrouter')).toEqual({
        state: 'not_connected',
        source: 'archon',
      });
    });

    // A missing ciphertext is a corrupt row; one that fails to decrypt is a wrong key or tampering.
    test.each([
      ['openrouter', apiKeyRow({ api_key_encrypted: null })],
      ['openrouter', apiKeyRow({ api_key_encrypted: 'not-a-valid-ciphertext' })],
      ['claude', oauthRow({ oauth_creds_encrypted: null })],
      ['claude', oauthRow({ oauth_creds_encrypted: 'not-a-valid-ciphertext' })],
    ])('an unreadable %s row is unusable, with no refresh attempt', async (provider, row) => {
      mockMintSubscription.mockClear();
      mockQuery.mockResolvedValueOnce(createQueryResult([row]));
      expect(await getDecryptedProviderCredential('user-1', provider)).toEqual(UNREADABLE);
      expect(mockMintSubscription).not.toHaveBeenCalled();
    });

    test('oauth row → mints a usable bearer via mintOAuthApiKey', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      const cred = await getDecryptedProviderCredential('user-1', 'claude');
      expect(cred).toEqual({
        state: 'usable',
        source: 'archon',
        credential: {
          kind: 'oauth',
          oauthApiKey: 'minted-oauth-key',
          rawCreds: { access: 'oauth-bearer', expires: OAUTH_BLOB_EXPIRES },
        },
      });
      expect(mockMintSubscription).toHaveBeenCalled();
    });

    test('oauth row → unusable on missing/non-numeric expires, no mint attempt', async () => {
      // The mint decides refresh from `expires`. A blob without a numeric
      // `expires` would make that comparison silently false and serve a stale
      // token as success; the store must reject it at the deserialization
      // boundary instead (oauth_malformed_expires).
      mockMintSubscription.mockClear();
      const key = getEncryptionKey();
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          oauthRow({
            oauth_creds_encrypted: encryptToken(JSON.stringify({ access: 'oauth-bearer' }), key),
          }),
        ])
      );
      expect(await getDecryptedProviderCredential('user-1', 'claude')).toEqual(UNREADABLE);
      expect(mockMintSubscription).not.toHaveBeenCalled();
    });

    test('oauth row → unusable when mintOAuthApiKey yields no key', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      mockMintSubscription.mockResolvedValueOnce(null);
      expect(await getDecryptedProviderCredential('user-1', 'claude')).toMatchObject({
        state: 'unusable',
        source: 'archon',
      });
    });

    test('Unclassified refresh error → check_failed with fixed evidence (cause unknown)', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      mockMintSubscription.mockRejectedValueOnce(new Error('Anthropic token refresh failed'));
      expect(await getDecryptedProviderCredential('user-1', 'claude')).toEqual({
        state: 'check_failed',
        source: 'archon',
        evidence: "The vendor's token refresh failed.",
      });
    });

    // The SQLite suite proves the save keeps the label and loses to a newer write.
    test('oauth rotation → re-saves the new blob, encrypted', async () => {
      const row = oauthRow();
      mockQuery.mockResolvedValueOnce(createQueryResult([row]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: { access: 'ROTATED', refresh: 'r2', expires: 999 },
        apiKey: 'minted-after-rotate',
      });
      const cred = await getDecryptedProviderCredential('user-1', 'claude');
      expect(cred).toMatchObject({
        state: 'usable',
        credential: { kind: 'oauth', oauthApiKey: 'minted-after-rotate' },
      });
      expect(cred).not.toHaveProperty('storedStatus');
      const updateParams = mockQuery.mock.calls[1]?.[1] as unknown[];
      expect(updateParams.slice(1)).toEqual(['user-1', 'claude', row.oauth_creds_encrypted]);
      expect(updateParams[0]).not.toContain('ROTATED'); // re-encrypted, not plaintext
    });

    test.each([1, 2])(
      'returns the rotated token after %i failed save attempts, and flags the stored credential when the rotation is lost',
      async failures => {
        mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
        for (let attempt = 0; attempt < failures; attempt++) {
          mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
        }
        if (failures === 1) mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
        mockMintSubscription.mockResolvedValueOnce({
          newCredentials: { access: 'ROTATED', refresh: 'r2', expires: 999 },
          apiKey: 'minted-after-rotate',
        });

        const cred = await getDecryptedProviderCredential('user-1', 'claude');
        expect(cred).toMatchObject({
          state: 'usable',
          credential: { oauthApiKey: 'minted-after-rotate' },
        });
        expect(mockQuery).toHaveBeenCalledTimes(3);
        if (failures === 2) expect(cred).toMatchObject({ storedStatus: ROTATION_NOT_SAVED });
        else expect(cred).not.toHaveProperty('storedStatus');
      }
    );

    test.each([0, 1])('a superseded rotation stops after %i save errors', async failures => {
      const logMethods = [
        mockLogger.fatal,
        mockLogger.error,
        mockLogger.warn,
        mockLogger.info,
        mockLogger.debug,
        mockLogger.trace,
      ];
      for (const method of logMethods) method.mockClear();
      const row = oauthRow({
        oauth_creds_encrypted: encryptToken(
          JSON.stringify({
            access: 'PLANTED-old-access',
            refresh: 'PLANTED-old-refresh',
            expires: 0,
          }),
          getEncryptionKey()
        ),
      });
      mockQuery.mockResolvedValueOnce(createQueryResult([row]));
      if (failures) mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0));
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: {
          access: 'PLANTED-new-access',
          refresh: 'PLANTED-new-refresh',
          expires: 999,
        },
        apiKey: 'PLANTED-live-key',
      });
      const cred = await getDecryptedProviderCredential('user-1', 'claude');
      expect(cred).toMatchObject({
        state: 'usable',
        credential: { oauthApiKey: 'PLANTED-live-key' },
      });
      expect(cred).toMatchObject({ storedStatus: { state: 'check_failed', source: 'archon' } });
      expect(mockQuery).toHaveBeenCalledTimes(2 + failures);
      for (const call of mockQuery.mock.calls.slice(1)) {
        expect(call[1]).toEqual([
          expect.any(String),
          'user-1',
          'claude',
          row.oauth_creds_encrypted,
        ]);
      }
      const logged = JSON.stringify(logMethods.flatMap(method => method.mock.calls));
      expect(logged).not.toContain('PLANTED-');
      expect(logged).not.toContain(row.oauth_creds_encrypted ?? '');
      for (const call of mockQuery.mock.calls.slice(1)) {
        const params = call[1] as unknown[];
        expect(logged).not.toContain(String(params[0]));
      }
    });

    test('a lost save that kept the refresh token leaves the stored credential usable', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          oauthRow({
            oauth_creds_encrypted: encryptToken(
              JSON.stringify({ access: 'old', refresh: 'r1', expires: 0 }),
              getEncryptionKey()
            ),
          }),
        ])
      );
      mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
      mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: { access: 'ROTATED', refresh: 'r1', expires: 999 },
        apiKey: 'minted-after-rotate',
      });

      const cred = await getDecryptedProviderCredential('user-1', 'claude');
      expect(cred).toMatchObject({ state: 'usable' });
      expect(cred).not.toHaveProperty('storedStatus');
    });

    test('does not save unchanged OAuth fields when their JSON order changes', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: { expires: OAUTH_BLOB_EXPIRES, access: 'oauth-bearer' },
        apiKey: 'minted-oauth-key',
      });
      expect(await getDecryptedProviderCredential('user-1', 'claude')).toMatchObject({
        state: 'usable',
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    test('coalesces concurrent oauth reads → a single refresh (inflight Map)', async () => {
      mockMintSubscription.mockClear();
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      const [a, b] = await Promise.all([
        getDecryptedProviderCredential('user-1', 'claude'),
        getDecryptedProviderCredential('user-1', 'claude'),
      ]);
      expect(a).toEqual(b);
      expect(mockMintSubscription).toHaveBeenCalledTimes(1);
    });

    test('a read that starts during a refresh joins it, even when its row read would end after it', async () => {
      mockMintSubscription.mockClear();
      let mintStarted!: () => void;
      const minting = new Promise<void>(resolve => {
        mintStarted = resolve;
      });
      let releaseMint!: () => void;
      const released = new Promise<void>(resolve => {
        releaseMint = resolve;
      });
      mockMintSubscription.mockImplementationOnce(async (_provider, creds) => {
        mintStarted();
        await released;
        return { newCredentials: creds, apiKey: 'minted-oauth-key' };
      });
      // The first read's row arrives at once; any later row read arrives only after the
      // first read is done, when another refresh could already have spent the stored token.
      let first: ReturnType<typeof getDecryptedProviderCredential> | undefined;
      mockQuery.mockImplementation(async () => {
        if (mockQuery.mock.calls.length > 1) await first;
        return createQueryResult([oauthRow()]);
      });
      try {
        first = getDecryptedProviderCredential('user-1', 'claude');
        await minting;
        const second = getDecryptedProviderCredential('user-1', 'claude');
        releaseMint();
        expect(await second).toEqual(await first);
        expect(mockMintSubscription).toHaveBeenCalledTimes(1);
        expect(mockQuery).toHaveBeenCalledTimes(1);
      } finally {
        mockQuery.mockImplementation(() => Promise.resolve(createQueryResult([])));
      }
    });

    // ---- openai: the blob keeps Codex's id_token (#1924) ----

    function openaiBlob(): Record<string, unknown> {
      return { access: 'oa', refresh: 'or', expires: 1, accountId: 'acct-1', id_token: 'idt-1' };
    }
    function openaiOauthRow(provider = 'openai'): UserProviderKeyRow {
      return oauthRow({
        provider,
        oauth_creds_encrypted: encryptToken(JSON.stringify(openaiBlob()), getEncryptionKey()),
        label: 'ChatGPT subscription',
      });
    }

    test('openai oauth row → mints through the openai provider', async () => {
      mockMintSubscription.mockClear();
      mockQuery.mockResolvedValueOnce(createQueryResult([openaiOauthRow()]));
      const cred = await getDecryptedProviderCredential('user-1', 'openai');
      expect(cred).toEqual({
        state: 'usable',
        source: 'archon',
        credential: { kind: 'oauth', oauthApiKey: 'minted-oauth-key', rawCreds: openaiBlob() },
      });
      expect(mockMintSubscription).toHaveBeenCalledWith(openaiOAuthProvider, openaiBlob());
    });

    test('openai oauth row → unusable on malformed expires, no mint attempt', async (): Promise<void> => {
      const malformedExpires = [
        { label: 'null payload', raw: 'null' },
        { label: 'missing', raw: '{"access":"oa"}' },
        { label: 'non-numeric', raw: '{"access":"oa","expires":"soon"}' },
        { label: 'non-finite', raw: '{"access":"oa","expires":1e400}' },
      ];

      for (const { label, raw } of malformedExpires) {
        mockMintSubscription.mockClear();
        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            oauthRow({
              provider: 'openai',
              oauth_creds_encrypted: encryptToken(raw, getEncryptionKey()),
            }),
          ])
        );

        expect(await getDecryptedProviderCredential('user-1', 'openai'), label).toEqual(UNREADABLE);
        expect(mockMintSubscription, label).not.toHaveBeenCalled();
      }
    });

    test("legacy 'codex' rows normalize onto the openai path", async () => {
      mockMintSubscription.mockClear();
      mockQuery.mockResolvedValueOnce(createQueryResult([openaiOauthRow('codex')]));
      const cred = await getDecryptedProviderCredential('user-1', 'codex');
      expect(cred).toMatchObject({
        state: 'usable',
        credential: { kind: 'oauth', oauthApiKey: 'minted-oauth-key' },
      });
      expect(mockMintSubscription).toHaveBeenCalledWith(openaiOAuthProvider, openaiBlob());
    });

    test('openai rotation → re-saves a blob that still carries the id_token', async () => {
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: {
          access: 'ROTATED',
          refresh: 'or-2',
          expires: 999,
          accountId: 'acct-1',
          id_token: 'idt-rotated',
        },
        apiKey: 'ROTATED',
      });
      mockQuery.mockResolvedValueOnce(createQueryResult([openaiOauthRow()]));
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));
      const cred = await getDecryptedProviderCredential('user-1', 'openai');
      expect(cred).toMatchObject({
        state: 'usable',
        credential: { kind: 'oauth', oauthApiKey: 'ROTATED' },
      });
      // 1 SELECT (record) + 1 UPDATE (resave). The re-encrypted blob must keep
      // id_token — the exact field a Pi-driven rotation would have dropped.
      expect(mockQuery).toHaveBeenCalledTimes(2);
      const updateParams = mockQuery.mock.calls[1]?.[1] as unknown[];
      const resaved = JSON.parse(
        decryptToken(updateParams[0] as string, getEncryptionKey())
      ) as Record<string, unknown>;
      expect(resaved.id_token).toBe('idt-rotated');
      expect(resaved.access).toBe('ROTATED');
    });

    test.each<[string, Error, string]>([
      [
        'a rejected grant (400)',
        new SubscriptionTokenError('refresh failed (400)', 400),
        'unusable',
      ],
      [
        'a revoked token (401)',
        new SubscriptionTokenError('refresh failed (401)', 401),
        'unusable',
      ],
      [
        'a WAF challenge (403)',
        new SubscriptionTokenError('refresh failed (403)', 403),
        'check_failed',
      ],
      [
        'a server error (500)',
        new SubscriptionTokenError('refresh failed (500)', 500),
        'check_failed',
      ],
      [
        'a network failure',
        new SubscriptionTokenError('request failed: fetch failed'),
        'check_failed',
      ],
    ])(
      'a refresh failure from %s is reported, never thrown, and the row is kept',
      async (_label, error, state) => {
        mockQuery.mockClear();
        mockMintSubscription.mockRejectedValueOnce(error);
        mockQuery.mockResolvedValueOnce(createQueryResult([openaiOauthRow()]));
        expect(await getDecryptedProviderCredential('user-1', 'openai')).toEqual({
          state,
          source: 'archon',
          evidence: error.message,
        } as never);
        // Only the read ran: nothing deleted or rewrote the stored credential.
        expect(mockQuery).toHaveBeenCalledTimes(1);
      }
    );
  });

  describe('getStoredCredentialStatus', () => {
    test('conforms: the status never carries the decrypted credential', async () => {
      const logMethods = [
        mockLogger.fatal,
        mockLogger.error,
        mockLogger.warn,
        mockLogger.info,
        mockLogger.debug,
        mockLogger.trace,
      ];
      for (const method of logMethods) method.mockClear();
      const violations = await checkCredentialStatuses([
        {
          name: 'api key',
          expected: 'usable',
          secret: 'sk-or-test',
          check: async () => {
            mockQuery.mockResolvedValueOnce(createQueryResult([apiKeyRow()]));
            return getStoredCredentialStatus('user-1', 'openrouter');
          },
        },
        {
          name: 'oauth',
          expected: 'usable',
          secret: 'minted-oauth-key',
          check: async () => {
            mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
            return getStoredCredentialStatus('user-1', 'claude');
          },
        },
        {
          // Pi's refresh errors embed the vendor response body, which can carry tokens.
          name: 'refresh failure',
          expected: 'check_failed',
          secret: 'sk-ant-ort01-PLANTED',
          check: async () => {
            mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
            mockMintSubscription.mockRejectedValueOnce(
              new Error(
                'HTTP request failed. status=400; body={"refresh_token":"sk-ant-ort01-PLANTED"}'
              )
            );
            return getStoredCredentialStatus('user-1', 'claude');
          },
        },
      ]);
      expect(violations).toEqual([]);
      const logged = JSON.stringify(
        logMethods.flatMap(method => method.mock.calls),
        (_key, value: unknown) =>
          value instanceof Error ? { message: value.message, stack: value.stack } : value
      );
      expect(logged).not.toContain('sk-ant-ort01-PLANTED');
    });

    test('a failing credential reports the store status unchanged', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([apiKeyRow({ api_key_encrypted: null })]));
      expect(await getStoredCredentialStatus('user-1', 'openrouter')).toEqual(UNREADABLE);
    });

    test('a refresh whose rotation could not be saved reports the stored credential unusable', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([oauthRow()]));
      mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
      mockQuery.mockRejectedValueOnce(new Error('save unavailable'));
      mockMintSubscription.mockResolvedValueOnce({
        newCredentials: { access: 'ROTATED', refresh: 'r2', expires: 999 },
        apiKey: 'minted-after-rotate',
      });

      const status = await getStoredCredentialStatus('user-1', 'claude');
      expect(status).toEqual(ROTATION_NOT_SAVED);
      for (const secret of ['ROTATED', 'r2', 'minted-after-rotate']) {
        expect(JSON.stringify(status)).not.toContain(secret);
      }
    });
  });
});
