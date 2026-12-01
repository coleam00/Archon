// @archon-test-isolated
import { afterAll, expect, mock, test } from 'bun:test';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';

process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);

const db = new SqliteAdapter(':memory:');
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));

// The import probe is accepted; this test is about storing and delivering, not the probe.
const providerAdmission = await import('../services/provider-admission');
mock.module('../services/provider-admission', () => ({
  ...providerAdmission,
  getAgentProvider: () => ({
    sendQuery: async function* () {
      yield { type: 'result' as const };
    },
  }),
}));

const { persistAnthropicSetupToken } = await import('./setup-token');
const { getDecryptedProviderCredential, getUserProviderKeyRecord } = await import(
  '../db/user-provider-key-store'
);
const { deliverCredential } = await import('./delivery');
afterAll(async () => await db.close());

// One Archon user per Claude account: each imported setup token reaches only its own
// user's runs, through the read and delivery path a run uses, with no browser login and
// no refresh request.
test('three users with imported setup tokens each deliver their own token', async () => {
  const fetchSpy = mock(() => {
    throw new Error('a setup token must not be refreshed');
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  try {
    const users = ['personal', 'company', 'client'];
    for (const user of users) {
      await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', [user]);
      await persistAnthropicSetupToken(user, `token-${user}`);
    }
    for (const user of users) {
      const before = await getUserProviderKeyRecord(user, 'anthropic');
      const stored = await getDecryptedProviderCredential(user, 'anthropic');
      if (stored.state !== 'usable') throw new Error(`${user}: ${stored.state}`);
      expect(deliverCredential('anthropic', stored.credential).env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: `token-${user}`,
      });
      // Nothing rotated, so the read wrote nothing back.
      expect(await getUserProviderKeyRecord(user, 'anthropic')).toEqual(before);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
