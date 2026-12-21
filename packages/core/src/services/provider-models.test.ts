// @archon-test-isolated
/**
 * A model listing for the stored-credential (`user`) scope authenticates as a turn outside
 * any project would: through the install's selected credentials in the real store
 * (encrypted, in a scratch database) and the real delivery. Only the providers' listings
 * are recorders.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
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
const store = await import('../db/named-credentials');
const { listProviderModels, listRunModels, MODEL_LISTING_TTL_MS } = await import(
  './provider-models'
);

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
const real = {
  claude: getRegistration('claude'),
  codex: getRegistration('codex'),
  pi: getRegistration('pi'),
};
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

const MODELS: ProviderModelCatalog = { state: 'models', models: [{ id: 'm', label: 'M' }] };
beforeEach(async () => {
  requests.length = 0;
  logged.length = 0;
  answer = async () => MODELS;
  await db.query('DELETE FROM remote_agent_credentials', []);
  await db.query('DELETE FROM remote_agent_credential_defaults', []);
});
// Fresh, so each test reaches the provider whatever an earlier test cached.
const list = (providerId: string, scope: 'install' | 'user') =>
  listProviderModels({ providerId, scope, fresh: true });
/** Sets env keys for one call, restoring what the process had. */
async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
/** Stores `apiKey` as the vendor's credential `work` and makes it the install default. */
async function connect(vendor: string, apiKey: string): Promise<void> {
  await store.saveCredential({ vendor, name: 'work', kind: 'api_key', apiKey });
  await store.setDefault({ vendor, projectKey: null, name: 'work', setBy: 'test' });
}

test('the install scope reaches the provider with its config, the server env and a bounding signal, and no user delivery', async () => {
  await connect('anthropic', 'sk-user-anthropic');
  expect(await withEnv({ MODELS_TEST_ENV: 'present' }, () => list('claude', 'install'))).toEqual(
    MODELS
  );
  expect(requests[0]).toMatchObject({ scope: 'install', assistantConfig: { model: 'sonnet' } });
  expect(requests[0]?.env.MODELS_TEST_ENV).toBe('present');
  expect(requests[0]?.signal.aborted).toBe(false);
  expect(requests[0]?.userCredentialEnvKeys).toBeUndefined();
  expect(requests[0]?.userCredentials).toBeUndefined();
});

test('no stored credential the provider consumes is not_connected, and nothing is listed', async () => {
  expect(await list('claude', 'user')).toEqual({ state: 'not_connected' });
  // Claude consumes no Gemini credential.
  await connect('google', 'gemini-user-key');
  expect(await list('claude', 'user')).toEqual({ state: 'not_connected' });
  expect(requests).toEqual([]);
});

test('a stored credential with no install default is failed with the refusal, and nothing is listed', async () => {
  await store.saveCredential({ vendor: 'anthropic', name: 'work', kind: 'api_key', apiKey: 'sk' });
  const catalog = await list('claude', 'user');
  expect(catalog).toMatchObject({ state: 'failed' });
  expect(catalog.state === 'failed' && catalog.reason).toContain(
    'archon credential use --vendor anthropic --name <name>'
  );
  expect(requests).toEqual([]);
});

test('a credential that is stored but not the default is never listed with', async () => {
  await connect('anthropic', 'sk-chosen');
  await store.saveCredential({
    vendor: 'anthropic',
    name: 'other',
    kind: 'api_key',
    apiKey: 'sk-other',
  });
  expect(await list('claude', 'user')).toEqual(MODELS);
  expect(requests[0]?.env.ANTHROPIC_API_KEY).toBe('sk-chosen');
});

test('an unreadable stored credential is failed with its evidence, never not_connected', async () => {
  await connect('anthropic', 'sk-user-anthropic');
  await db.query("UPDATE remote_agent_credentials SET api_key_encrypted = 'corrupt'", []);
  expect(await list('claude', 'user')).toEqual({
    state: 'failed',
    reason: 'The stored credential cannot be read.',
  });
  expect(requests).toEqual([]);
});

test("the install's selected credential reaches Claude as authoritative env and Pi as request data", async () => {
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

test('the selected Codex credential is the identity Codex lists with, over the install env key', async () => {
  await connect('openai', 'sk-user-openai');
  expect(
    await withEnv({ CODEX_API_KEY: 'sk-install-openai' }, () => list('codex', 'user'))
  ).toEqual(MODELS);
  expect(requests[0]).toMatchObject({
    scope: 'user',
    userCredentialEnvKeys: ['CODEX_API_KEY'],
    env: expect.objectContaining({ CODEX_API_KEY: 'sk-user-openai' }),
  });
});

test("a provider's failed answer is logged and answered with its reason, redacted", async () => {
  await connect('anthropic', 'sk-user-anthropic-secret');
  answer = async () => ({ state: 'failed', reason: 'backend 503 for sk-user-anthropic-secret' });
  expect(await list('claude', 'user')).toEqual({
    state: 'failed',
    reason: 'backend 503 for [REDACTED]',
  });
  expect(Bun.inspect(logged)).toContain('backend 503');
  expect(Bun.inspect(logged)).not.toContain('sk-user-anthropic-secret');
});

test("a provider's answer outside the shared schema is failed, not passed on", async () => {
  answer = async () => ({ state: 'failed', reason: '' });
  expect(await list('claude', 'install')).toEqual({
    state: 'failed',
    reason: 'the model lookup failed unexpectedly',
  });
  expect(Bun.inspect(logged)).toContain('invalid model list');
});

describe('the listing cache', () => {
  afterEach(() => setSystemTime());

  test('answers again within the TTL without asking the provider, and asks after it', async () => {
    await list('codex', 'install');
    setSystemTime(new Date(Date.now() + MODEL_LISTING_TTL_MS - 1000));
    expect(await listRunModels('codex', [])).toEqual(MODELS);
    expect(requests).toHaveLength(1);
    setSystemTime(new Date(Date.now() + 2000));
    await listRunModels('codex', []);
    expect(requests).toHaveLength(2);
  });

  test('concurrent callers on an expired entry share one lookup', async () => {
    await list('pi', 'install');
    setSystemTime(new Date(Date.now() + MODEL_LISTING_TTL_MS + 1000));
    await Promise.all([listRunModels('pi', []), listRunModels('pi', [])]);
    expect(requests).toHaveLength(2);
  });

  test('a run start waits only its cap, and the lookup that answers later fills the cache', async () => {
    let release = (): void => {};
    answer = () => new Promise(resolve => (release = () => resolve(MODELS)));
    const settings = list('codex', 'install');
    expect(await listRunModels('codex', [], 10)).toEqual({
      state: 'failed',
      reason: 'the model listing did not answer within 0.01s of run start',
    });
    release();
    expect(await settings).toEqual(MODELS);
    expect(await listRunModels('codex', [], 10)).toEqual(MODELS);
    expect(requests).toHaveLength(1);
  });

  test('a failed answer is kept, and another credential selection is its own entry', async () => {
    await connect('anthropic', 'sk-work');
    await store.saveCredential({
      vendor: 'anthropic',
      name: 'team',
      kind: 'api_key',
      apiKey: 'sk-team',
    });
    answer = async () => ({ state: 'failed', reason: 'backend 503' });
    await listProviderModels({ providerId: 'claude', scope: 'user', fresh: true });
    expect(await listRunModels('claude', [{ vendor: 'anthropic', name: 'work' }])).toEqual({
      state: 'failed',
      reason: 'backend 503',
    });
    expect(requests).toHaveLength(1);
    answer = async () => MODELS;
    expect(await listRunModels('claude', [{ vendor: 'anthropic', name: 'team' }])).toEqual(MODELS);
    expect(requests[1]?.env.ANTHROPIC_API_KEY).toBe('sk-team');
  });
});
