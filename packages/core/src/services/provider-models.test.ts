// @archon-test-isolated
/**
 * A model listing for the user scope authenticates as that user's turn would: through the
 * real key store (encrypted, in a scratch database) and the real delivery. Only the
 * providers' listings are recorders.
 */
import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { IAgentProvider, ProviderModelCatalog } from '@archon/provider-contract';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';

const db = new SqliteAdapter(':memory:');
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const configLoader = { ...(await import('../config/config-loader')) };
mock.module('../config/config-loader', () => ({
  ...configLoader,
  loadConfig: async () => ({ assistants: { claude: { model: 'sonnet' } } }),
}));
const logged: unknown[][] = [];
const paths = await import('@archon/paths');
const realCreateLogger = paths.createLogger;
spyOn(paths, 'createLogger').mockImplementation(module =>
  module === 'providers.models'
    ? ({ warn: (...args: unknown[]) => logged.push(args) } as unknown as ReturnType<
        typeof realCreateLogger
      >)
    : realCreateLogger(module)
);
const keys = await import('../db/user-provider-key-store');
const { listProviderModels } = await import('./provider-models');

const savedKey = process.env.TOKEN_ENCRYPTION_KEY;
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('hex');
afterAll(async () => {
  if (savedKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = savedKey;
  await db.close();
});

type ListRequest = Parameters<IAgentProvider['listModels']>[0];
const requests: ListRequest[] = [];
let answer: (request: ListRequest) => Promise<ProviderModelCatalog>;

// Claude reads a delivered credential as env, Pi as request data: their real registrations
// decide which rows each consumes and how they arrive.
registerInProcessProviders();
const real = { claude: getRegistration('claude'), pi: getRegistration('pi') };
clearRegistry();
for (const registration of Object.values(real))
  registerProvider({
    ...registration,
    factory: (): IAgentProvider => ({
      listModels: async request => {
        requests.push(request);
        return answer(request);
      },
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      sendQuery: () => {
        throw new Error('a model listing starts no query');
      },
      getType: () => registration.id,
      getCapabilities: () => registration.capabilities,
    }),
  });
await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', ['u-1']);

const MODELS: ProviderModelCatalog = { state: 'models', models: [{ id: 'm', label: 'M' }] };
beforeEach(async () => {
  requests.length = 0;
  logged.length = 0;
  answer = async () => MODELS;
  await db.query('DELETE FROM remote_agent_user_provider_keys', []);
});
const list = (providerId: string, scope: 'install' | 'user') =>
  listProviderModels(
    scope === 'install'
      ? { providerId, scope, signal: new AbortController().signal }
      : { providerId, scope, userId: 'u-1', signal: new AbortController().signal }
  );
const connect = (provider: string, apiKey: string) =>
  keys.saveUserProviderKey({ userId: 'u-1', provider, kind: 'api_key', apiKey });

test('the install scope reaches the provider with its config and no user delivery', async () => {
  await connect('anthropic', 'sk-user-anthropic');
  expect(await list('claude', 'install')).toEqual(MODELS);
  expect(requests[0]).toMatchObject({ scope: 'install', assistantConfig: { model: 'sonnet' } });
  expect(requests[0]?.userCredentialEnvKeys).toBeUndefined();
  expect(requests[0]?.userCredentials).toBeUndefined();
});

test('a user with no credential the provider consumes is not_connected, and nothing is listed', async () => {
  expect(await list('claude', 'user')).toEqual({ state: 'not_connected' });
  // Claude consumes no Gemini credential.
  await connect('google', 'gemini-user-key');
  expect(await list('claude', 'user')).toEqual({ state: 'not_connected' });
  expect(requests).toEqual([]);
});

test('an unreadable stored credential is failed with its evidence, never not_connected', async () => {
  await connect('anthropic', 'sk-user-anthropic');
  await db.query("UPDATE remote_agent_user_provider_keys SET api_key_encrypted = 'corrupt'", []);
  expect(await list('claude', 'user')).toEqual({
    state: 'failed',
    reason: 'The stored credential cannot be read.',
  });
  expect(requests).toEqual([]);
});

test("the user's credential reaches Claude as authoritative env and Pi as request data", async () => {
  await connect('anthropic', 'sk-user-anthropic');
  await connect('google', 'gemini-user-key');
  expect(await list('claude', 'user')).toEqual(MODELS);
  expect(requests[0]).toMatchObject({
    scope: 'user',
    userCredentialEnvKeys: ['ANTHROPIC_API_KEY'],
    env: expect.objectContaining({ ANTHROPIC_API_KEY: 'sk-user-anthropic' }),
  });
  expect(requests[0]?.userCredentials).toBeUndefined();
  expect(await list('pi', 'user')).toEqual(MODELS);
  expect(requests[1]?.scope).toBe('user');
  expect(requests[1]?.userCredentials).toEqual([
    { vendor: 'anthropic', kind: 'api_key', key: 'sk-user-anthropic' },
    { vendor: 'google', kind: 'api_key', key: 'gemini-user-key' },
  ]);
  expect(requests[1]?.env.GEMINI_API_KEY).not.toBe('gemini-user-key');
});

test('a provider that throws is failed, and neither the answer nor the log carries the key', async () => {
  await connect('anthropic', 'sk-user-anthropic-secret');
  answer = async request => {
    throw new Error(`backend refused ${request.env.ANTHROPIC_API_KEY ?? ''}`);
  };
  const catalog = await list('claude', 'user');
  expect(catalog).toEqual({ state: 'failed', reason: 'the model lookup failed unexpectedly' });
  expect(logged).toHaveLength(1);
  expect(Bun.inspect(logged)).toContain('backend refused');
  expect(Bun.inspect(logged)).not.toContain('sk-user-anthropic-secret');
});
