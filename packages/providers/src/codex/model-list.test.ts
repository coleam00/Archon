import { expect, mock, test } from 'bun:test';
import { createMockLogger } from '../test/mocks/logger';

const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({ ...paths, createLogger: mock(() => createMockLogger()) }));

import { createFakeAppServer, type FakeTurnScript } from '../test/codex-app-server-fake';
import { CodexProvider } from './provider';

const account = {
  type: 'chatgpt',
  email: 'fixture@example.test',
  planType: 'pro',
  workspaceName: null,
} as const;
const pages: FakeTurnScript['modelPages'] = [
  [{ model: 'gpt-5.5', displayName: 'GPT-5.5', efforts: ['low', 'medium', 'high'] }],
  [{ model: 'gpt-5.5-mini', displayName: 'GPT-5.5 mini' }],
];

async function list(
  script: FakeTurnScript,
  request: Partial<Parameters<CodexProvider['listModels']>[0]> = {}
) {
  const server = createFakeAppServer(() => script);
  const catalog = await new CodexProvider(server, 1).listModels({
    scope: 'install',
    env: { CODEX_API_KEY: '' },
    // Any existing executable: the fake spawner never runs it, and without a pinned path
    // binary resolution needs the optional native Codex package.
    assistantConfig: { codexBinaryPath: process.execPath },
    signal: AbortSignal.timeout(5000),
    ...request,
  });
  return { catalog, server };
}

test("Codex lists every page of the native login's models with their reasoning efforts", async () => {
  const { catalog, server } = await list({ account, modelPages: pages });
  expect(catalog).toEqual({
    state: 'models',
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5', reasoningLevels: ['low', 'medium', 'high'] },
      { id: 'gpt-5.5-mini', label: 'GPT-5.5 mini' },
    ],
  });
  const [process] = server.processes;
  expect(process?.methods).toEqual(['initialize', 'account/read', 'model/list', 'model/list']);
  expect(process?.requests.filter(r => r.method === 'model/list').map(r => r.params)).toEqual([
    { cursor: null, includeHidden: false },
    { cursor: '1', includeHidden: false },
  ]);
  expect(process?.stdinEnded).toBe(true);
});

test('Codex without a login answers not_connected and lists nothing', async () => {
  const { catalog, server } = await list({ account: null, modelPages: pages });
  expect(catalog).toEqual({ state: 'not_connected' });
  expect(server.processes[0]?.methods).toEqual(['initialize', 'account/read']);
});

test("a user's delivered ChatGPT login is logged in as a turn logs it in, then lists", async () => {
  // The host's own login says nobody is logged in: the listing must not depend on it.
  const { catalog, server } = await list(
    { account: null, modelPages: [pages[0] ?? []] },
    {
      scope: 'user',
      env: {
        ARCHON_CODEX_CHATGPT_ACCESS_TOKEN: 'user-access-token',
        ARCHON_CODEX_CHATGPT_ACCOUNT_ID: 'user-account',
      },
      userCredentialEnvKeys: [
        'ARCHON_CODEX_CHATGPT_ACCESS_TOKEN',
        'ARCHON_CODEX_CHATGPT_ACCOUNT_ID',
      ],
    }
  );
  expect(catalog).toMatchObject({ state: 'models', models: [{ id: 'gpt-5.5' }] });
  const [process] = server.processes;
  expect(process?.methods).toEqual(['initialize', 'account/login/start', 'model/list']);
  expect(process?.requests[1]?.params).toEqual({
    type: 'chatgptAuthTokens',
    accessToken: 'user-access-token',
    chatgptAccountId: 'user-account',
  });
  // The delivered login stays out of the user's CODEX_HOME.
  expect(process?.args).toContain('cli_auth_credentials_store="ephemeral"');
});

test('a Codex model lookup error answers failed without the credential', async () => {
  const { catalog } = await list(
    { errors: { 'model/list': { code: -32000, message: 'catalog down for sk-list-secret' } } },
    {
      scope: 'user',
      env: { CODEX_API_KEY: 'sk-list-secret' },
      userCredentialEnvKeys: ['CODEX_API_KEY'],
    }
  );
  expect(catalog).toEqual({ state: 'failed', reason: expect.any(String) });
  expect(JSON.stringify(catalog)).toContain('catalog down');
  expect(JSON.stringify(catalog)).not.toContain('sk-list-secret');
});

test("a revoked user's login is failed with the app-server's reason, never not_connected", async () => {
  const { catalog, server } = await list(
    {
      errors: {
        'account/login/start': { code: -32000, message: 'login rejected (401) for sk-revoked' },
      },
      modelPages: pages,
    },
    {
      scope: 'user',
      env: { CODEX_API_KEY: 'sk-revoked' },
      userCredentialEnvKeys: ['CODEX_API_KEY'],
    }
  );
  expect(catalog.state).toBe('failed');
  if (catalog.state !== 'failed') throw new Error('expected failed');
  expect(catalog.reason).toContain('login rejected (401)');
  expect(catalog.reason).not.toContain('sk-revoked');
  expect(server.processes[0]?.methods).not.toContain('model/list');
});
