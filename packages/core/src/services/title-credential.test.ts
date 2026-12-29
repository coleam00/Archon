// @archon-test-isolated
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { SendQueryOptions, MessageChunk } from '@archon/providers';
import type { StoredCredential } from '../db/named-credentials';
import type { CredentialSelection } from '../credentials/selection';
import { registerInProcessProviders, registerProvider } from '@archon/providers/in-process';
import { getRegistration } from '@archon/providers';

registerInProcessProviders();
// A provider plugin may resolve its own credentials: a dynamic catalog stores none.
registerProvider({
  ...getRegistration('claude'),
  id: 'dynamic-agent',
  credentials: { kind: 'dynamic', vendorFor: () => undefined },
});

// The project key is the codebase id with a prefix, so a test can tell which project chose.
const projectKey = mock(async (codebaseId: string | null | undefined) =>
  codebaseId ? `project-${codebaseId}` : null
);
const select = mock(
  async (vendor: string, _projectKey: string | null): Promise<CredentialSelection> => ({
    state: 'native',
    vendor,
  })
);
const selection = await import('../credentials/selection');
mock.module('../credentials/selection', () => ({
  ...selection,
  projectKeyOfCodebase: projectKey,
  selectCredential: select,
}));
const read = mock(
  async (_id: string): Promise<StoredCredential> => ({ state: 'not_connected', source: 'archon' })
);
const store = await import('../db/named-credentials');
mock.module('../db/named-credentials', () => ({
  ...store,
  readCredential: read,
  storedCredentialReader: () => async () => {
    throw new Error('no test reads the stored credential again');
  },
}));
const update = mock(async (_id: string, _title: string) => {});
const conversations = await import('../db/conversations');
mock.module('../db/conversations', () => ({
  ...conversations,
  updateConversationTitle: update,
}));
const send = mock(async function* (
  _prompt: string,
  _cwd: string,
  _session?: string,
  _options?: SendQueryOptions
): AsyncGenerator<MessageChunk> {
  yield { type: 'agent_message_chunk', text: 'Generated title' };
  yield { type: 'result' };
});
const providerAdmission = await import('./provider-admission');
mock.module('./provider-admission', () => ({
  ...providerAdmission,
  getAgentProvider: () => ({ sendQuery: send }),
}));
const { generateTitle } = await import('./title-credential');

const keys = ['TOKEN_ENCRYPTION_KEY', 'TITLE_GENERATION_MODEL', 'ANTHROPIC_API_KEY'] as const;
const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
afterAll(() => {
  for (const key of keys) {
    const value = previous[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.ANTHROPIC_API_KEY = 'host-sentinel';
  delete process.env.TITLE_GENERATION_MODEL;
  projectKey.mockClear();
  select.mockReset();
  select.mockImplementation(async vendor => ({ state: 'native', vendor }));
  read.mockReset();
  read.mockResolvedValue({ state: 'not_connected', source: 'archon' });
  update.mockClear();
  send.mockClear();
  send.mockImplementation(async function* () {
    yield { type: 'agent_message_chunk', text: 'Generated title' };
    yield { type: 'result' };
  });
});

const request = { provider: 'claude', options: { model: 'small-model' } };
const run = (codebaseId: string | null = 'cb-1') =>
  generateTitle('conv', 'Private message', request, '/tmp', codebaseId);

/** The project (or install) chose the vendor's credential `work`, which reads as `stored`. */
function chosen(
  vendor = 'anthropic',
  kind: 'api_key' | 'oauth' = 'api_key',
  stored: StoredCredential = {
    state: 'usable',
    source: 'archon',
    credential: { kind: 'api_key', apiKey: 'stored-key' },
  }
): void {
  select.mockResolvedValue({
    state: 'named',
    vendor,
    name: 'work',
    scope: 'project',
    id: `id-${vendor}`,
    kind,
  });
  read.mockResolvedValue(stored);
}

test('a native selection runs on the host login without reading a stored credential', async () => {
  await run();
  expect(select).toHaveBeenCalledWith('anthropic', 'project-cb-1');
  expect(read).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[3]?.env).toBeUndefined();
  expect(update).toHaveBeenCalledWith('conv', 'Generated title');
});

test('a conversation outside a project selects with the install', async () => {
  await run(null);
  expect(select).toHaveBeenCalledWith('anthropic', null);
});

test('a dynamic vendor selects nothing and runs on the host login', async () => {
  await generateTitle('conv', 'Private', { provider: 'dynamic-agent', options: {} }, '/tmp');
  expect(select).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

test('a refused selection skips the title rather than spend another account', async () => {
  select.mockResolvedValue({
    state: 'refused',
    vendor: 'anthropic',
    scope: 'install',
    message: 'No default anthropic credential is set.',
    fixes: [],
  });
  await run();
  expect(read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

for (const stored of [
  { state: 'not_connected', source: 'archon' },
  { state: 'unusable', source: 'archon', evidence: 'rejected' },
  { state: 'check_failed', source: 'archon', evidence: 'offline' },
] satisfies StoredCredential[]) {
  test(`a chosen credential in ${stored.state} skips`, async () => {
    chosen('anthropic', 'api_key', stored);
    await run();
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
}

test('selection and read errors never reject or send', async () => {
  select.mockRejectedValueOnce(new Error('selection failed'));
  await run();
  projectKey.mockRejectedValueOnce(new Error('Codebase cb-1 not found'));
  await run();
  chosen();
  read.mockRejectedValueOnce(new Error('refresh failed'));
  await run();
  expect(send).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('a delivered credential replaces same-name project env and carries protection', async () => {
  chosen();
  await generateTitle(
    'conv',
    'Private',
    { provider: 'claude', options: { env: { ANTHROPIC_API_KEY: 'project-key', OTHER: 'kept' } } },
    '/tmp',
    'cb-1'
  );
  expect(read).toHaveBeenCalledWith('id-anthropic');
  expect(send.mock.calls[0]?.[3]?.env).toMatchObject({
    ANTHROPIC_API_KEY: 'stored-key',
    OTHER: 'kept',
  });
  expect(send.mock.calls[0]?.[3]?.protectedEnvKeys).toContain('ANTHROPIC_API_KEY');
  expect(send.mock.calls[0]?.[3]?.userCredentialEnvKeys).toContain('ANTHROPIC_API_KEY');
  expect(send.mock.calls[0]?.[3]?.userCredentialEnvKeys).not.toContain('CLAUDE_API_KEY');
});

test('literal override selects the actual Pi vendor before any read', async () => {
  chosen('openai');
  process.env.TITLE_GENERATION_MODEL = 'openai/gpt-5.5';
  await generateTitle(
    'conv',
    'Private',
    { provider: 'pi', options: { model: 'anthropic/claude-sonnet-4-6' } },
    '/tmp',
    'cb-1'
  );
  expect(select).toHaveBeenCalledWith('openai', 'project-cb-1');
  expect(read).toHaveBeenCalledWith('id-openai');
  expect(send.mock.calls[0]?.[3]?.model).toBe('openai/gpt-5.5');
});

test('the authorized model stays fixed while credentials are prepared', async () => {
  chosen('openai');
  process.env.TITLE_GENERATION_MODEL = 'openai/gpt-5.5';
  read.mockImplementation(async () => {
    process.env.TITLE_GENERATION_MODEL = 'anthropic/claude-sonnet-4-6';
    return {
      state: 'usable',
      source: 'archon',
      credential: { kind: 'api_key', apiKey: 'stored-key' },
    };
  });
  await generateTitle('conv', 'Private', { provider: 'pi', options: {} }, '/tmp', 'cb-1');
  expect(send.mock.calls[0]?.[3]?.model).toBe('openai/gpt-5.5');
});

test('a chosen Claude subscription Pi cannot consume is not read, and the title runs on the host login', async () => {
  chosen('anthropic', 'oauth');
  await generateTitle(
    'conv',
    'Private',
    { provider: 'pi', options: { model: 'anthropic/claude-sonnet-4-6' } },
    '/tmp',
    'cb-1'
  );
  expect(read).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[3]?.userCredentials).toBeUndefined();
});

test("concurrent Pi titles in two projects each carry their own project's credential", async () => {
  select.mockImplementation(async (vendor, key) => ({
    state: 'named',
    vendor,
    name: String(key),
    scope: 'project',
    id: String(key),
    kind: 'api_key',
  }));
  read.mockImplementation(async id => ({
    state: 'usable',
    source: 'archon',
    credential: { kind: 'api_key', apiKey: id },
  }));
  const deliveredKeys: string[] = [];
  send.mockImplementation(async function* (_prompt, _cwd, _session, options) {
    const [credential] = options?.userCredentials ?? [];
    if (credential?.kind === 'api_key') deliveredKeys.push(credential.key);
    await Promise.resolve();
    throw new Error('provider failure');
  });
  await Promise.all(
    ['a', 'b'].map(codebase =>
      generateTitle(
        `conv-${codebase}`,
        'Private',
        { provider: 'pi', options: { model: 'openai/gpt-5.5' } },
        '/tmp',
        codebase
      )
    )
  );
  expect(deliveredKeys.sort()).toEqual(['project-a', 'project-b']);
  expect(update).toHaveBeenCalledTimes(2);
  expect(process.env.ANTHROPIC_API_KEY).toBe('host-sentinel');
});

for (const provider of ['claude', 'codex', 'pi']) {
  test(`${provider} delivers only the selected subscription`, async () => {
    const vendor = provider === 'claude' ? 'anthropic' : 'openai';
    const rawCreds = {
      access: 'stored-token',
      refresh: 'refresh',
      expires: Date.now() + 3600000,
      accountId: 'stored-account',
    };
    chosen(vendor, 'oauth', {
      state: 'usable',
      source: 'archon',
      credential: { kind: 'oauth', oauthApiKey: 'stored-token', rawCreds },
    });
    send.mockImplementation(async function* (_prompt, _cwd, _session, options) {
      if (provider === 'pi') {
        // Request data only: no stored credential reaches Pi's env.
        expect(options?.userCredentialEnvKeys).toEqual([]);
        expect(options?.userCredentials).toEqual([
          { vendor: 'openai', kind: 'oauth', grant: rawCreds },
        ]);
      } else {
        const key =
          provider === 'claude' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ARCHON_CODEX_CHATGPT_ACCESS_TOKEN';
        expect(options?.env?.[key]).toBe('stored-token');
        expect(options?.protectedEnvKeys).toContain(key);
        expect(options?.userCredentialEnvKeys).toContain(key);
        // The raw grant goes only to Pi, the one provider that reads it.
        expect(options?.userCredentials).toBeUndefined();
      }
      yield { type: 'agent_message_chunk', text: 'Generated title' };
      yield { type: 'result' };
    });
    await generateTitle(
      'conv',
      'Private',
      { provider, options: { model: provider === 'pi' ? 'openai-codex/gpt-5.5' : undefined } },
      '/tmp',
      'cb-1'
    );
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(vendor, 'project-cb-1');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(`id-${vendor}`);
    expect(send).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('conv', 'Generated title');
  });
}
