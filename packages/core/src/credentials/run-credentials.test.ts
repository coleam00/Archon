// @archon-test-isolated
/**
 * The workflow engine's credential ports on a real SQLite store: selection by the run's
 * project, and delivery of exactly the credentials that selection named, refusing rather
 * than letting the provider fall back to another account.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';

// Delivery reads each destination's credential spec from the provider registry.
registerInProcessProviders();
process.env.TOKEN_ENCRYPTION_KEY = 'e'.repeat(64);
const root = await mkdtemp(join(tmpdir(), 'archon-run-credentials-'));
const savedHome = process.env.ARCHON_HOME;
process.env.ARCHON_HOME = join(root, 'home');

const db = new SqliteAdapter(':memory:');
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));

const store = await import('../db/named-credentials');
const { deliverRunCredentials, selectRunCredential } = await import('./run-credentials');
afterAll(async () => {
  await db.close();
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  await removeTempTree(root);
});

const appCwd = join(root, 'app');
await db.query(
  "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb-1', 'acme/app', $1)",
  [appCwd]
);
const projectKey = projectKeyForCodebase(
  { name: 'acme/app', default_cwd: appCwd, storage_key: null },
  appCwd
);

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_credentials', []);
  await db.query('DELETE FROM remote_agent_credential_defaults', []);
});

const saveKey = (vendor: string, name: string, apiKey: string) =>
  store.saveCredential({ vendor, name, kind: 'api_key', apiKey });

describe('selectRunCredential', () => {
  test("selects by the codebase's project, and its status reads the stored credential", async () => {
    await saveKey('anthropic', 'work', 'k-work');
    await saveKey('anthropic', 'client', 'k-client');
    await store.setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: 't' });
    await store.setDefault({ vendor: 'anthropic', projectKey, name: 'client', setBy: 't' });
    const selection = await selectRunCredential('cb-1', 'anthropic');
    expect(selection).toMatchObject({
      state: 'stored',
      name: 'client',
      scope: 'project',
      kind: 'api_key',
    });
    if (selection.state !== 'stored') throw new Error('not stored');
    expect(await selection.getStatus()).toEqual({ state: 'usable', source: 'archon' });
    // A run with no codebase spends the install's choice.
    expect(await selectRunCredential(undefined, 'anthropic')).toMatchObject({
      state: 'stored',
      name: 'work',
      scope: 'install',
    });
  });

  test('a refusal carries its message, and nothing stored is native', async () => {
    await saveKey('anthropic', 'work', 'k-work');
    const refused = await selectRunCredential('cb-1', 'anthropic');
    expect(refused).toEqual({ state: 'refused', message: expect.stringContaining('anthropic') });
    expect(await selectRunCredential('cb-1', 'openai')).toEqual({ state: 'native' });
  });
});

describe('deliverRunCredentials', () => {
  test('delivers only the named credential, as Pi request data', async () => {
    await saveKey('anthropic', 'work', 'k-work');
    await saveKey('anthropic', 'other', 'k-other');
    await saveKey('openai', 'work', 'k-openai');
    const delivery = await deliverRunCredentials([{ vendor: 'anthropic', name: 'work' }], ['pi']);
    expect(delivery.providers).toEqual({
      pi: {
        env: {},
        userCredentials: [{ vendor: 'anthropic', kind: 'api_key', key: 'k-work' }],
        // Pi asks the store for a grant's current value instead of refreshing it.
        current: expect.any(Function),
      },
    });
    expect(delivery.protectedValues).toEqual(['k-work']);
  });

  test('nothing named is an empty delivery: host credentials stay untouched', async () => {
    await saveKey('anthropic', 'work', 'k-work');
    expect(await deliverRunCredentials([], ['pi', 'claude'])).toEqual({
      providers: {},
      protectedValues: [],
    });
  });

  test('a credential removed after the selection refuses, never falling back', async () => {
    await saveKey('anthropic', 'work', 'k-work');
    await saveKey('anthropic', 'other', 'k-other');
    await store.removeCredential('anthropic', 'work');
    await expect(
      deliverRunCredentials([{ vendor: 'anthropic', name: 'work' }], ['pi'])
    ).rejects.toMatchObject({
      name: 'StoredCredentialDeliveryError',
      vendor: 'anthropic',
      status: { state: 'not_connected', source: 'archon' },
    });
  });

  test('an unusable credential is a typed refusal that carries no secret', async () => {
    await saveKey('anthropic', 'work', 'planted-secret');
    await db.query("UPDATE remote_agent_credentials SET api_key_encrypted = 'corrupt'", []);
    const attempt = deliverRunCredentials([{ vendor: 'anthropic', name: 'work' }], ['pi']);
    await expect(attempt).rejects.toMatchObject({
      vendor: 'anthropic',
      status: { state: 'unusable', evidence: 'The stored credential cannot be read.' },
    });
    await expect(attempt).rejects.not.toThrow('planted-secret');
  });

  test("protects an OAuth grant's secrets without hiding its public metadata", async () => {
    await store.saveCredential({
      vendor: 'openai',
      name: 'work',
      kind: 'oauth',
      oauthCreds: {
        type: 'oauth',
        access: 'access-token',
        refresh: 'refresh-token',
        id_token: 'id-token',
        accountId: 'account-id',
        enterpriseUrl: 'company.ghe.com',
        availableModelIds: ['claude-sonnet-4', 'gpt-5'],
        expires: Date.now() + 3_600_000,
      },
    });
    const delivery = await deliverRunCredentials([{ vendor: 'openai', name: 'work' }], ['pi']);
    expect(delivery.protectedValues).toEqual(['access-token', 'refresh-token', 'id-token']);
    for (const value of ['oauth', 'account-id', 'company.ghe.com', 'claude-sonnet-4', 'gpt-5'])
      expect(delivery.protectedValues).not.toContain(value);
    // A Pi node reads the subscription as request data; nothing is env or a file.
    expect(delivery.providers.pi?.env).toEqual({});
    expect(delivery.providers.pi?.userCredentials).toMatchObject([
      { vendor: 'openai', kind: 'oauth', grant: { access: 'access-token' } },
    ]);
  });
});
