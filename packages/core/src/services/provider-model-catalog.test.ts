// @archon-test-isolated
import { beforeEach, expect, mock, test } from 'bun:test';
import type { ProviderModelList, ProviderModelListRequest } from '@archon/provider-contract';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { StoredCredential } from '../db/user-provider-key-store';

const loadConfig = mock(async () => ({
  assistants: { 'scoped-catalog': { codexBinaryPath: '/managed/codex' } },
}));
const configLoader = await import('../config/config-loader');
mock.module('../config/config-loader', () => ({ ...configLoader, loadConfig }));

const findConnections = mock(async (_id: string) => [
  { provider: 'openai', kind: 'api_key' },
  { provider: 'anthropic', kind: 'api_key' },
]);
const readCredential = mock(
  async (userId: string, _vendor: string): Promise<StoredCredential> => ({
    state: 'usable',
    source: 'archon',
    credential: { kind: 'api_key', apiKey: `fixture-${userId}` },
  })
);
const keyStore = await import('../db/user-provider-key-store');
mock.module('../db/user-provider-key-store', () => ({
  ...keyStore,
  listUserProviderKeys: findConnections,
  getDecryptedProviderCredential: readCredential,
}));

import { discoverProviderModelCatalog } from './provider-model-catalog';

const listModels = mock(
  async (request: ProviderModelListRequest): Promise<ProviderModelList> => ({
    source: 'runtime',
    models: [
      { id: request.env?.CODEX_API_KEY === 'fixture-alice' ? 'alice-model' : 'other-model' },
    ],
  })
);

beforeEach(() => {
  clearRegistry();
  registerBuiltinProviders();
  loadConfig.mockClear();
  findConnections.mockClear();
  readCredential.mockClear();
  listModels.mockClear();
  const original = getRegistration('codex');
  const { modelCatalogContext: _context, ...legacyCapabilities } = original.capabilities;
  for (const id of ['scoped-catalog', 'legacy-catalog']) {
    registerProvider({
      ...original,
      id,
      capabilities:
        id === 'scoped-catalog'
          ? { ...legacyCapabilities, modelCatalogContext: true }
          : legacyCapabilities,
      factory: () => ({ ...original.factory(), listModels }),
    });
  }
});

const signal = new AbortController().signal;

test('resolves each personal query with only its selected vendor and own credential', async () => {
  const [alice, bob, install] = await Promise.all([
    discoverProviderModelCatalog('scoped-catalog', { scope: 'user', userId: 'alice' }, signal),
    discoverProviderModelCatalog('scoped-catalog', { scope: 'user', userId: 'bob' }, signal),
    discoverProviderModelCatalog('scoped-catalog', { scope: 'install' }, signal),
  ]);
  expect(alice).toEqual({
    status: 'ready',
    credentialScope: 'user',
    source: 'runtime',
    models: [{ id: 'alice-model' }],
  });
  expect(bob).toMatchObject({ credentialScope: 'user', models: [{ id: 'other-model' }] });
  expect(install).toMatchObject({ credentialScope: 'install', models: [{ id: 'other-model' }] });
  expect(readCredential.mock.calls).toEqual([
    ['alice', 'openai'],
    ['bob', 'openai'],
  ]);
  const aliceRequest = listModels.mock.calls.find(
    ([request]) => request.env?.CODEX_API_KEY === 'fixture-alice'
  )?.[0];
  expect(aliceRequest?.assistantConfig).toEqual({ codexBinaryPath: '/managed/codex' });
  expect(aliceRequest?.userCredentialEnvKeys).toContain('CODEX_API_KEY');
  expect(aliceRequest?.protectedEnvKeys).toEqual(aliceRequest?.userCredentialEnvKeys);
  expect(listModels.mock.calls.filter(([request]) => request.env === undefined)).toHaveLength(1);
  expect(loadConfig.mock.calls).toHaveLength(3);
});

test.each(['unusable', 'check_failed'] as const)(
  'a personal credential in state %s blocks catalog discovery',
  async state => {
    readCredential.mockResolvedValueOnce({ state, source: 'archon', evidence: 'private evidence' });
    expect(
      await discoverProviderModelCatalog(
        'scoped-catalog',
        { scope: 'user', userId: 'alice' },
        signal
      )
    ).toEqual({ status: 'unavailable', reason: 'query_failed' });
    expect(listModels).not.toHaveBeenCalled();
  }
);

test('a refresh superseded by a reconnection cannot list models with the old account', async () => {
  readCredential.mockResolvedValueOnce({
    state: 'usable',
    source: 'archon',
    credential: {
      kind: 'oauth',
      oauthApiKey: 'old-token',
      rawCreds: { accountId: 'previous-account' },
    },
    storedStatus: { state: 'check_failed', source: 'archon', evidence: 'superseded' },
  });
  expect(
    await discoverProviderModelCatalog('scoped-catalog', { scope: 'user', userId: 'alice' }, signal)
  ).toEqual({ status: 'unavailable', reason: 'query_failed' });
  expect(listModels).not.toHaveBeenCalled();
});

test('a missing personal credential can inherit the install catalog', async () => {
  findConnections.mockResolvedValueOnce([]);
  expect(
    await discoverProviderModelCatalog('scoped-catalog', { scope: 'user', userId: 'alice' }, signal)
  ).toEqual({
    status: 'ready',
    credentialScope: 'install',
    source: 'runtime',
    models: [{ id: 'other-model' }],
  });
  expect(readCredential).not.toHaveBeenCalled();
});

test('a provider without a connection reports whether a personal credential was supplied', async () => {
  listModels.mockResolvedValueOnce({ status: 'not_connected', models: [] });
  listModels.mockResolvedValueOnce({ status: 'not_connected', models: [] });
  expect(
    await discoverProviderModelCatalog('scoped-catalog', { scope: 'user', userId: 'alice' }, signal)
  ).toEqual({ status: 'unavailable', reason: 'query_failed' });
  expect(
    await discoverProviderModelCatalog('scoped-catalog', { scope: 'install' }, signal)
  ).toEqual({ status: 'not_connected' });
});

test('legacy plugins receive an ambient request and cannot claim a scoped runtime catalog', async () => {
  expect(
    await discoverProviderModelCatalog('legacy-catalog', { scope: 'user', userId: 'alice' }, signal)
  ).toEqual({
    status: 'ready',
    credentialScope: 'install',
    source: 'catalog',
    models: [{ id: 'other-model' }],
  });
  expect(listModels.mock.calls).toEqual([[{ signal }]]);
  expect(findConnections).not.toHaveBeenCalled();
});

test('distinguishes a missing plugin method from a real empty list', async () => {
  listModels.mockRejectedValueOnce(new PluginRemoteError(-32601, 'Method not found'));
  listModels.mockResolvedValueOnce({ models: [] });
  expect(
    await discoverProviderModelCatalog('legacy-catalog', { scope: 'install' }, signal)
  ).toEqual({ status: 'unsupported' });
  expect(
    await discoverProviderModelCatalog('legacy-catalog', { scope: 'install' }, signal)
  ).toEqual({
    status: 'ready',
    credentialScope: 'install',
    source: 'catalog',
    models: [],
  });
});
