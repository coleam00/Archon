// @archon-test-isolated
/**
 * The named-credential store on a real SQLite database: a credential read refreshes an
 * OAuth grant and saves the rotation once, keyed by the credential's id, and the defaults
 * the selection rule reads are set, found and cleared per vendor and project.
 */
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';
import type { StoredCredential } from './named-credentials';

process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64);

const db = new SqliteAdapter(':memory:');
const connection = await import('./connection');
mock.module('./connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));

// A grant with `expires: 0` is due, and refreshing it rotates both tokens.
const rotated = { access: 'ROTATED', refresh: 'r2', expires: 4102444800000 };
const subscriptionOAuth = await import('../credentials/subscription-oauth');
const realMint = subscriptionOAuth.mintOAuthApiKey;
const mint = mock<typeof realMint>(async (_provider, creds) => ({
  newCredentials: creds.expires === 0 ? rotated : creds,
  apiKey: String(creds.expires === 0 ? 'minted-after-rotate' : creds.access),
}));
mock.module('../credentials/subscription-oauth', () => ({
  ...subscriptionOAuth,
  mintOAuthApiKey: mint,
}));

const store = await import('./named-credentials');
const { classifyAndFormatError, formatProviderFailure } = await import('../utils/error-formatter');
const { longLivedAccessToken, SubscriptionTokenError } = subscriptionOAuth;
const { decryptToken, encryptToken, getEncryptionKey } = await import('../utils/token-crypto');
afterAll(async () => await db.close());

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_credentials', []);
  await db.query('DELETE FROM remote_agent_credential_defaults', []);
  mint.mockClear();
});

async function idOf(vendor: string, name: string): Promise<string> {
  const credential = await store.findCredential(vendor, name);
  if (!credential) throw new Error(`${vendor}/${name} is not stored`);
  return credential.id;
}

async function storedBlob(id: string): Promise<{ ciphertext: string; updatedAt: string }> {
  const row = (
    await db.query<{ oauth_creds_encrypted: string; updated_at: string }>(
      'SELECT oauth_creds_encrypted, updated_at FROM remote_agent_credentials WHERE id = $1',
      [id]
    )
  ).rows[0];
  if (!row) throw new Error(`credential ${id} is not stored`);
  return { ciphertext: row.oauth_creds_encrypted, updatedAt: row.updated_at };
}

const decrypted = (ciphertext: string): unknown =>
  JSON.parse(decryptToken(ciphertext, getEncryptionKey()));

describe('credentials', () => {
  test('are listed as metadata only, and storing under a name replaces it in place', async () => {
    await store.saveCredential({ vendor: 'openai', name: 'work', kind: 'api_key', apiKey: 'k1' });
    const id = await idOf('openai', 'work');
    await store.saveCredential({ vendor: 'openai', name: 'work', kind: 'api_key', apiKey: 'k2' });
    await store.saveCredential({ vendor: 'openai', name: 'home', kind: 'api_key', apiKey: 'k3' });
    expect(await store.listCredentials()).toEqual([
      { id: expect.any(String), vendor: 'openai', name: 'home', kind: 'api_key' },
      { id, vendor: 'openai', name: 'work', kind: 'api_key' },
    ]);
    expect(await store.readCredential(id)).toMatchObject({
      state: 'usable',
      credential: { kind: 'api_key', apiKey: 'k2' },
    });
  });

  test('a removed credential reads as not_connected, and a reader of it says it was removed', async () => {
    await store.saveCredential({ vendor: 'openai', name: 'work', kind: 'api_key', apiKey: 'k1' });
    const id = await idOf('openai', 'work');
    expect(await store.removeCredential('openai', 'work')).toBe(true);
    expect(await store.removeCredential('openai', 'work')).toBe(false);
    expect(await store.readCredential(id)).toEqual({ state: 'not_connected', source: 'archon' });
    const reader = store.storedCredentialReader([
      { id, name: 'work', provider: 'openai', cred: { kind: 'api_key', apiKey: 'k1' } },
    ]);
    await expect(reader('openai')).rejects.toThrow(
      "The openai credential 'work' cannot be used: it was removed."
    );
  });
});

describe('a chat error that echoes a stored credential shows it masked', () => {
  function expectMasked(secret: string): void {
    const text = `upstream refused ${secret} for this call`;
    expect(classifyAndFormatError(new Error(text))).toBe(
      '⚠️ upstream refused [REDACTED] for this call'
    );
    expect(formatProviderFailure({ class: 'unknown', evidence: text }, [])).toContain(
      'upstream refused [REDACTED] for this call'
    );
  }

  test('an API key', async () => {
    const apiKey = 'stored-api-key-echo-1';
    await store.saveCredential({ vendor: 'openai', name: 'work', kind: 'api_key', apiKey });
    await store.readCredential(await idOf('openai', 'work'));
    expectMasked(apiKey);
  });

  test('a refreshed OAuth grant, with the token minted from it', async () => {
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'a1', refresh: 'r1', expires: 0 },
    });
    mint.mockImplementationOnce(async () => ({
      newCredentials: {
        access: 'refreshed-access-echo',
        refresh: 'refreshed-refresh-echo',
        expires: 4102444800000,
      },
      apiKey: 'minted-token-echo',
    }));
    await store.readCredential(await idOf('anthropic', 'work'));
    for (const secret of ['refreshed-access-echo', 'refreshed-refresh-echo', 'minted-token-echo'])
      expectMasked(secret);
  });
});

describe('OAuth reads', () => {
  test('a due grant is refreshed and its rotation saved to that credential only', async () => {
    const original = { access: 'a1', refresh: 'r1', expires: 0 };
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: original,
    });
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'home',
      kind: 'oauth',
      oauthCreds: original,
    });
    const work = await idOf('anthropic', 'work');
    const homeBefore = await storedBlob(await idOf('anthropic', 'home'));

    expect(await store.readCredential(work)).toMatchObject({
      state: 'usable',
      credential: { kind: 'oauth', oauthApiKey: 'minted-after-rotate', rawCreds: rotated },
    });
    expect(decrypted((await storedBlob(work)).ciphertext)).toEqual(rotated);
    expect(await storedBlob(await idOf('anthropic', 'home'))).toEqual(homeBefore);
    // The saved rotation is current: the next read does not refresh again.
    expect(await store.getCredentialStatus(work)).toEqual({ state: 'usable', source: 'archon' });
    expect(mint.mock.calls.map(([, creds]) => creds)).toEqual([original, rotated]);
  });

  test('a grant whose stored expiry is malformed is unusable and never refreshed', async () => {
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'a1', refresh: 'r1', expires: 'soon' },
    });
    expect(await store.readCredential(await idOf('anthropic', 'work'))).toEqual({
      state: 'unusable',
      source: 'archon',
      evidence: 'The stored credential cannot be read.',
    });
    expect(mint).not.toHaveBeenCalled();
  });

  test('a setup token is delivered as stored: never refreshed, nothing written back', async () => {
    mint.mockImplementationOnce(realMint);
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      throw new Error('a setup token must not be refreshed');
    }) as unknown as typeof fetch);
    try {
      await store.saveCredential({
        vendor: 'anthropic',
        name: 'token',
        kind: 'oauth',
        oauthCreds: longLivedAccessToken('setup-token'),
      });
      const id = await idOf('anthropic', 'token');
      const before = await storedBlob(id);
      expect(await store.readCredential(id)).toMatchObject({
        state: 'usable',
        credential: { kind: 'oauth', oauthApiKey: 'setup-token' },
      });
      // Nothing was asked of the vendor, so its status is no pass.
      expect(await store.getCredentialStatus(id)).toMatchObject({ state: 'not_checked' });
      expect(await storedBlob(id)).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('concurrent reads of one credential share a single refresh', async () => {
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'a1', refresh: 'r1', expires: 0 },
    });
    const id = await idOf('anthropic', 'work');
    const reads = await Promise.all([store.readCredential(id), store.readCredential(id)]);
    expect(reads).toEqual([reads[0], reads[0]]);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a rejected grant (401)', new SubscriptionTokenError('invalid_grant', 401), 'unusable'],
    ['an outage (503)', new SubscriptionTokenError('unavailable', 503), 'check_failed'],
    ['an unclassified error', new Error('socket hang up'), 'check_failed'],
  ] as const)('a refresh failed by %s is %s', async (_case, error, state) => {
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'a1', refresh: 'r1', expires: 0 },
    });
    mint.mockImplementationOnce(async () => {
      throw error;
    });
    expect(await store.readCredential(await idOf('anthropic', 'work'))).toMatchObject({
      state,
      source: 'archon',
    });
  });

  test('a rotation that could not be saved still serves the run, and reports the stored one lost', async () => {
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'a1', refresh: 'r1', expires: 0 },
    });
    const id = await idOf('anthropic', 'work');
    await db.query(
      `CREATE TRIGGER refuse_rotation BEFORE UPDATE ON remote_agent_credentials
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`
    );
    try {
      expect(await store.readCredential(id)).toMatchObject({
        state: 'usable',
        credential: { oauthApiKey: 'minted-after-rotate' },
        // The refresh token rotated, so the stored one is now spent.
        storedStatus: { state: 'unusable', source: 'archon' },
      });
    } finally {
      await db.query('DROP TRIGGER refuse_rotation');
    }
  });

  for (const replacement of ['reconnect', 'identical reconnect', 'removal', 'api key'] as const) {
    test(`an in-flight rotation never overwrites a ${replacement}`, async () => {
      const original = { access: 'a1', refresh: 'r1', expires: 0 };
      const reconnect =
        replacement === 'identical reconnect'
          ? original
          : { access: 'b1', refresh: 'b-refresh', expires: 4102444800000 };
      await store.saveCredential({
        vendor: 'anthropic',
        name: 'work',
        kind: 'oauth',
        oauthCreds: original,
      });
      const id = await idOf('anthropic', 'work');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      mint.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { newCredentials: rotated, apiKey: 'minted-after-rotate' };
      });
      const pending = store.getCredentialStatus(id);
      try {
        await entered.promise;
        if (replacement === 'removal') {
          await store.removeCredential('anthropic', 'work');
        } else if (replacement === 'api key') {
          await store.saveCredential({
            vendor: 'anthropic',
            name: 'work',
            kind: 'api_key',
            apiKey: 'replacement-key',
          });
        } else {
          await store.saveCredential({
            vendor: 'anthropic',
            name: 'work',
            kind: 'oauth',
            oauthCreds: reconnect,
          });
        }
        const replaced = (
          await db.query('SELECT * FROM remote_agent_credentials WHERE id = $1', [id])
        ).rows[0];
        release.resolve();
        // This refresh did not verify the credential that replaced the one it read.
        expect(await pending).toEqual({
          state: 'check_failed',
          source: 'archon',
          evidence: expect.any(String),
        });
        expect(
          (await db.query('SELECT * FROM remote_agent_credentials WHERE id = $1', [id])).rows[0]
        ).toEqual(replaced);
        if (replacement === 'reconnect' || replacement === 'identical reconnect') {
          expect(decrypted((await storedBlob(id)).ciphertext)).toEqual(reconnect);
        }
        expect(await store.getCredentialStatus(id)).toEqual({
          state: replacement === 'removal' ? 'not_connected' : 'usable',
          source: 'archon',
        });
      } finally {
        release.resolve();
        await pending;
      }
    });
  }
});

describe('the real refresh, with only the vendor faked', () => {
  /** Store a login that is due, and let its next read refresh it against `respond`. */
  async function readDueLogin(
    vendor: string,
    respond: (url: string) => Response
  ): Promise<{ id: string; before: string; result: StoredCredential }> {
    await store.saveCredential({
      vendor,
      name: 'work',
      kind: 'oauth',
      oauthCreds: { access: 'old-access', refresh: 'old-refresh', expires: 1, extra: 'keep-me' },
    });
    const id = await idOf(vendor, 'work');
    const before = (await storedBlob(id)).ciphertext;
    mint.mockImplementationOnce(realMint);
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async (input: Parameters<typeof fetch>[0]) => respond(String(input)), {
        preconnect: globalThis.fetch.preconnect,
      })
    );
    try {
      return { id, before, result: await store.readCredential(id) };
    } finally {
      fetchSpy.mockRestore();
    }
  }

  test.each([
    {
      vendor: 'anthropic',
      grant: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 },
      refresh: 'new-refresh',
    },
    // Copilot mints from the GitHub token, which stays the refresh token.
    {
      vendor: 'github-copilot',
      grant: { token: 'new-access', expires_at: 4102444800 },
      refresh: 'old-refresh',
    },
  ])(
    '$vendor: a refreshed login replaces the stored one and keeps its other fields',
    async ({ vendor, grant, refresh }) => {
      const { id, result } = await readDueLogin(vendor, url =>
        Response.json(url.endsWith('/models') ? { data: [] } : grant)
      );
      const refreshed = { access: 'new-access', refresh, extra: 'keep-me' };
      expect(result).toMatchObject({
        state: 'usable',
        credential: { oauthApiKey: 'new-access', rawCreds: refreshed },
      });
      expect(result).not.toHaveProperty('storedStatus');
      expect(decrypted((await storedBlob(id)).ciphertext)).toMatchObject(refreshed);
    }
  );

  test('a rejected Copilot model list leaves the login unchecked and stored as it was', async () => {
    const { id, before, result } = await readDueLogin('github-copilot', url =>
      url.endsWith('/models')
        ? new Response('secret', { status: 401 })
        : Response.json({ token: 'new-access', expires_at: 4102444800 })
    );
    expect(result).toMatchObject({ state: 'check_failed' });
    expect((await storedBlob(id)).ciphertext).toBe(before);
  });
});

test('a stored login that is not JSON is unusable, and its text never reaches the log', async () => {
  await store.saveCredential({
    vendor: 'anthropic',
    name: 'work',
    kind: 'oauth',
    oauthCreds: { access: 'a1', refresh: 'r1', expires: 0 },
  });
  const id = await idOf('anthropic', 'work');
  // One identifier: the parser's error quotes the text only up to the first hyphen or space.
  const login = 'secretCredential';
  await db.query('UPDATE remote_agent_credentials SET oauth_creds_encrypted = $1 WHERE id = $2', [
    encryptToken(login, getEncryptionKey()),
    id,
  ]);
  const logLines: string[] = [];
  const inheritedLogLevel = getLogLevel();
  setLogLevel('debug');
  const inheritedSink = setLogSink(line => logLines.push(line));
  try {
    expect(await store.readCredential(id)).toMatchObject({ state: 'unusable' });
  } finally {
    setLogSink(inheritedSink);
    setLogLevel(inheritedLogLevel);
  }
  expect(logLines.join('')).toContain('credential.oauth_decrypt_failed');
  expect(logLines.join('')).not.toContain(login);
});

describe('defaults', () => {
  test("the install's and each project's default are set, found and replaced per vendor", async () => {
    expect(await store.findDefault('anthropic', null)).toBeNull();
    await store.setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: 'ops' });
    await store.setDefault({
      vendor: 'anthropic',
      projectKey: 'acme/app',
      name: 'client',
      setBy: 'ops',
    });
    const replaced = await store.setDefault({
      vendor: 'anthropic',
      projectKey: null,
      name: 'home',
      setBy: 'admin',
    });
    expect(replaced).toEqual({
      vendor: 'anthropic',
      projectKey: null,
      name: 'home',
      setBy: 'admin',
      setAt: expect.any(String),
    });
    expect(await store.findDefault('anthropic', null)).toEqual(replaced);
    expect(await store.findDefault('anthropic', 'acme/app')).toMatchObject({ name: 'client' });
    expect(await store.findDefault('anthropic', 'other/app')).toBeNull();
    expect(await store.findDefault('openai', null)).toBeNull();
    expect((await store.listDefaults()).map(entry => [entry.projectKey, entry.name])).toEqual(
      expect.arrayContaining([
        [null, 'home'],
        ['acme/app', 'client'],
      ])
    );
    expect(await store.listDefaults()).toHaveLength(2);
  });

  test("clearing a project's default leaves the install's, and says whether one was set", async () => {
    await store.setDefault({ vendor: 'openai', projectKey: null, name: 'work', setBy: 'ops' });
    await store.setDefault({ vendor: 'openai', projectKey: 'acme/app', name: 'x', setBy: 'ops' });
    expect(await store.clearDefault('openai', 'acme/app')).toBe(true);
    expect(await store.clearDefault('openai', 'acme/app')).toBe(false);
    expect(await store.findDefault('openai', 'acme/app')).toBeNull();
    expect(await store.findDefault('openai', null)).toMatchObject({ name: 'work' });
  });

  test('a default outlives the credential it names, so its runs refuse rather than fall back', async () => {
    await store.saveCredential({ vendor: 'openai', name: 'work', kind: 'api_key', apiKey: 'k' });
    await store.setDefault({ vendor: 'openai', projectKey: null, name: 'work', setBy: 'ops' });
    await store.removeCredential('openai', 'work');
    expect(await store.findDefault('openai', null)).toMatchObject({ name: 'work' });
  });
});
