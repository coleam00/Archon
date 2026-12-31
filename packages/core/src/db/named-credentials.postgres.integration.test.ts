// @archon-test-isolated
// @archon-test-postgres
/**
 * The named-credential store on PostgreSQL: a rotation is saved to the credential it was
 * read from, never over one stored since, and the defaults match a null (install) project
 * key and a project's key in the same statements SQLite runs.
 */
import { expect, mock, test } from 'bun:test';
import { Pool } from 'pg';
import { PostgresAdapter, postgresDialect } from './adapters/postgres';

process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64);
const baseUrl = process.env.ARCHON_TEST_PG_URL;

test.skipIf(!baseUrl)(
  'PostgreSQL saves rotations by credential id and keeps install and project defaults apart',
  async () => {
    if (!baseUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    const admin = new Pool({ connectionString: baseUrl });
    const scratchName = `archon_named_credentials_${crypto.randomUUID().replaceAll('-', '')}`;
    let adapter: PostgresAdapter | undefined;
    let created = false;
    try {
      await admin.query(`CREATE DATABASE "${scratchName}"`);
      created = true;
      const scratchUrl = new URL(baseUrl);
      scratchUrl.pathname = `/${scratchName}`;
      const db = new PostgresAdapter(scratchUrl.toString());
      adapter = db;
      const connection = await import('./connection');
      mock.module('./connection', () => ({
        ...connection,
        pool: db,
        getDatabase: () => db,
        getDialect: () => postgresDialect,
      }));
      const rotated = { access: 'ROTATED', refresh: 'r2', expires: 4102444800000 };
      const mint = mock(async (_provider: unknown, creds: Record<string, unknown>) => ({
        newCredentials: creds.expires === 0 ? rotated : creds,
        apiKey: String(creds.expires === 0 ? 'minted-after-rotate' : creds.access),
      }));
      const subscriptionOAuth = await import('../credentials/subscription-oauth');
      mock.module('../credentials/subscription-oauth', () => ({
        ...subscriptionOAuth,
        mintOAuthApiKey: mint,
      }));
      const store = await import('./named-credentials');
      const { decryptToken, getEncryptionKey } = await import('../utils/token-crypto');
      const storedBlob = async (id: string): Promise<unknown> => {
        const row = (
          await db.query<{ oauth_creds_encrypted: string }>(
            'SELECT oauth_creds_encrypted FROM remote_agent_credentials WHERE id = $1',
            [id]
          )
        ).rows[0];
        return JSON.parse(decryptToken(row?.oauth_creds_encrypted ?? '', getEncryptionKey()));
      };
      const idOf = async (name: string): Promise<string> => {
        const credential = await store.findCredential('anthropic', name);
        if (!credential) throw new Error(`${name} is not stored`);
        return credential.id;
      };

      // A due grant is refreshed and its rotation saved to that credential.
      const original = { access: 'a1', refresh: 'r1', expires: 0 };
      await store.saveCredential({
        vendor: 'anthropic',
        name: 'work',
        kind: 'oauth',
        oauthCreds: original,
      });
      const work = await idOf('work');
      expect(await store.readCredential(work)).toMatchObject({
        state: 'usable',
        credential: { oauthApiKey: 'minted-after-rotate' },
      });
      expect(await storedBlob(work)).toEqual(rotated);

      // A reconnect stored while a refresh is in flight is never overwritten by it.
      await store.saveCredential({
        vendor: 'anthropic',
        name: 'home',
        kind: 'oauth',
        oauthCreds: original,
      });
      const home = await idOf('home');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      mint.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { newCredentials: rotated, apiKey: 'minted-after-rotate' };
      });
      const pending = store.getCredentialStatus(home);
      const reconnect = { access: 'b1', refresh: 'b-refresh', expires: 4102444800000 };
      try {
        await entered.promise;
        await store.saveCredential({
          vendor: 'anthropic',
          name: 'home',
          kind: 'oauth',
          oauthCreds: reconnect,
        });
      } finally {
        release.resolve();
      }
      expect(await pending).toMatchObject({ state: 'check_failed', source: 'archon' });
      expect(await storedBlob(home)).toEqual(reconnect);

      // Install and project defaults match their own rows, through the same statements.
      await store.setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: 't' });
      await store.setDefault({ vendor: 'anthropic', projectKey: 'p', name: 'home', setBy: 't' });
      await store.setDefault({ vendor: 'anthropic', projectKey: null, name: 'home', setBy: 't' });
      expect(await store.findDefault('anthropic', null)).toMatchObject({
        projectKey: null,
        name: 'home',
        setAt: expect.any(String),
      });
      expect(await store.findDefault('anthropic', 'p')).toMatchObject({ name: 'home' });
      expect(await store.listDefaults()).toHaveLength(2);
      expect(await store.clearDefault('anthropic', null)).toBe(true);
      expect(await store.findDefault('anthropic', null)).toBeNull();
      expect(await store.findDefault('anthropic', 'p')).toMatchObject({ name: 'home' });
    } finally {
      await adapter?.close();
      try {
        if (created) await admin.query(`DROP DATABASE "${scratchName}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    }
  },
  30_000
);
