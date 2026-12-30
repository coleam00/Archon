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
const { findCredential, readCredential } = await import('../db/named-credentials');
const { deliverCredential } = await import('./delivery');
afterAll(async () => await db.close());

async function storedRow(name: string): Promise<unknown> {
  const result = await db.query(
    "SELECT oauth_creds_encrypted, updated_at FROM remote_agent_credentials WHERE vendor = 'anthropic' AND name = $1",
    [name]
  );
  return result.rows[0];
}

// One named credential per Claude account: each imported setup token delivers only its own
// token, through the read and delivery path a run uses, with no browser login and no
// refresh request.
test('three imported setup tokens are three credentials, each delivering its own token', async () => {
  const fetchSpy = mock(() => {
    throw new Error('a setup token must not be refreshed');
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  try {
    const names = ['personal', 'company', 'client'];
    for (const name of names) {
      await persistAnthropicSetupToken(name, `token-${name}`);
    }
    for (const name of names) {
      const credential = await findCredential('anthropic', name);
      if (!credential) throw new Error(`${name}: not stored`);
      expect(credential.kind).toBe('oauth');
      const before = await storedRow(name);
      const stored = await readCredential(credential.id);
      if (stored.state !== 'usable') throw new Error(`${name}: ${stored.state}`);
      expect(deliverCredential('anthropic', stored.credential).env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: `token-${name}`,
      });
      // Nothing rotated, so the read wrote nothing back.
      expect(await storedRow(name)).toEqual(before);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
