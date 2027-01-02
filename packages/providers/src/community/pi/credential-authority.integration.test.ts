import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserCredential } from '@archon/provider-contract';
import type { Credential } from '@earendil-works/pi-ai';
import { removeTempTree } from '@archon/paths/test-utils';
import { createPiModelRuntime, deliveredCredentialStore, piAuthEnv } from './auth';
import { redactBackendErrors } from './backend-errors';
import { createRequestModelRuntime } from './request-auth';

const root = await mkdtemp(join(tmpdir(), 'pi-auth-boundary-'));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
afterAll(async () => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  await removeTempTree(root);
});
const piCodingAgent = await import('@earendil-works/pi-coding-agent');
const { ModelRuntime } = piCodingAgent;

// Any built-in Anthropic model serves as the modelOverrides target; reading it from the installed
// catalog keeps the test independent of which model ids a Pi release ships. An empty in-memory
// store, so the lookup writes no auth.json: the tests below assert none is ever written.
const builtinModelId = (
  await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    credentials: deliveredCredentialStore({}),
  })
).getModels('anthropic')[0]?.id;
if (!builtinModelId) throw new Error('Pi catalog has no built-in anthropic model');

for (const authoritative of [false, true]) {
  test(`real Pi auth preserves ${authoritative ? 'delivered identity' : 'native configuration'} and non-auth headers`, async () => {
    await writeFile(
      join(root, 'models.json'),
      `\uFEFF// native JSONC configuration\n${JSON.stringify(
        {
          providers: {
            anthropic: {
              apiKey: 'host-key',
              headers: {
                Authorization: 'Bearer host',
                'x-api-key': 'host',
                'X-Project': 'kept',
                'X-Syntax': 'quoted,} and ,] with "quotes" // and /* text */',
              },
              models: [
                {
                  id: 'custom-model',
                  headers: {
                    Authorization: 'Bearer custom-host',
                    'x-api-key': 'custom-host',
                    'X-Model': 'kept',
                  },
                },
              ],
              modelOverrides: {
                [builtinModelId]: {
                  headers: { AUTHORIZATION: 'Bearer model-host', 'X-Model': 'kept' },
                },
              },
            },
            openai: { baseUrl: 'https://example.invalid' },
          },
        },
        null,
        2
      ).replace(/\n(\s*[}\]])/g, ',\n$1')}`
    );
    // The delivered case enters as a request does: `userCredentials` read by `piAuthEnv`
    // and resolved by `createPiModelRuntime` on the real SDK.
    const { runtime, release } = authoritative
      ? await createPiModelRuntime(
          piCodingAgent,
          'anthropic',
          piAuthEnv(undefined, undefined, undefined, [
            { vendor: 'anthropic', kind: 'api_key', key: 'user-key' },
          ])
        )
      : await createRequestModelRuntime(
          options => ModelRuntime.create({ ...options, refreshOnCreate: false }),
          deliveredCredentialStore({ anthropic: { type: 'api_key', key: 'user-key' } }),
          undefined
        );
    try {
      await runtime.refresh({ allowNetwork: false });
      for (const modelId of [builtinModelId, 'custom-model']) {
        const model = runtime.getModel('anthropic', modelId);
        expect(model).toBeDefined();
        if (!model) throw new Error('missing model');
        const result = await runtime.getAuth(model);
        expect(result?.auth.apiKey).toBe('user-key');
        const headers = result?.auth.headers ?? {};
        expect(headers['X-Project']).toBe('kept');
        expect(headers['X-Syntax']).toBe('quoted,} and ,] with "quotes" // and /* text */');
        expect(headers['X-Model']).toBe('kept');
        const authHeaders = Object.keys(headers).filter(name =>
          ['authorization', 'x-api-key'].includes(name.toLowerCase())
        );
        if (authoritative) expect(authHeaders).toEqual([]);
        else expect(authHeaders.length).toBeGreaterThan(0);
      }
    } finally {
      release();
    }
  });
}

test('a delivered credential wins over auth headers in every kind of model override', async () => {
  const environment = piAuthEnv(undefined, undefined, undefined, [
    { vendor: 'openrouter', kind: 'api_key', key: 'user-key' },
  ]);
  // One built-in OpenRouter model of each type, whichever ids the installed catalog ships.
  await writeFile(join(root, 'models.json'), '{}');
  const catalog = await createPiModelRuntime(piCodingAgent, 'openrouter', environment);
  const targets = (
    [
      ['modelOverrides', undefined],
      ['imageModelOverrides', 'image'],
      ['classifierModelOverrides', 'classifier'],
    ] as const
  ).map(([block, type]) => {
    const model = catalog.runtime
      .getAllModels('openrouter')
      .find(candidate => (candidate.type === 'chat' ? undefined : candidate.type) === type);
    if (!model) throw new Error(`Pi catalog has no OpenRouter model for ${block}`);
    return { block, model };
  });
  catalog.release();
  const headers = { Authorization: 'Bearer host', 'X-Model': 'kept' };
  await writeFile(
    join(root, 'models.json'),
    JSON.stringify({
      providers: {
        openrouter: Object.fromEntries(
          targets.map(({ block, model }) => [block, { [model.id]: { headers } }])
        ),
      },
    })
  );
  const { runtime, release } = await createPiModelRuntime(piCodingAgent, 'openrouter', environment);
  try {
    for (const { model } of targets) {
      const result = await runtime.getAuth(model);
      expect(result?.auth.apiKey).toBe('user-key');
      expect(result?.auth.headers).toEqual({ 'X-Model': 'kept' });
    }
  } finally {
    release();
  }
});

test('a delivered OAuth grant resolves from memory, refreshes nothing and writes no file', async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const grant: Credential = {
    type: 'oauth',
    access: 'user-access',
    refresh: 'r',
    expires: Date.now() + 3_600_000,
  };
  const delivered = deliveredCredentialStore({ anthropic: grant });
  const { runtime, release } = await createRequestModelRuntime(
    options => ModelRuntime.create({ ...options, refreshOnCreate: false }),
    delivered,
    undefined
  );
  try {
    expect(await runtime.checkAuth('anthropic')).toMatchObject({ type: 'oauth' });
    const model = runtime.getModel('anthropic', builtinModelId);
    if (!model) throw new Error('missing model');
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe('user-access');
    expect(await delivered.read('anthropic')).toEqual(grant);
    expect(await readdir(root)).not.toContain('auth.json');
  } finally {
    release();
  }
});

/** A ChatGPT access token: Pi reads the account id from its claim. */
function chatGptAccess(label: string): string {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' }, label };
  return `h.${btoa(JSON.stringify(claim))}.s`;
}

/** A delivered ChatGPT grant on Pi's openai-codex backend, expired: Pi would refresh it. */
const expiredChatGpt: UserCredential = {
  vendor: 'openai',
  kind: 'oauth',
  // Archon's stored shape: an expired grant from its own ChatGPT login.
  grant: {
    access: chatGptAccess('stored'),
    refresh: 'stored-refresh',
    id_token: 'id',
    expires: 1,
    accountId: 'acct-1',
  },
};

/** Fails the test on any request to a vendor token endpoint: Pi must never refresh. */
function refuseRefreshes(): { tokenRequests: string[]; restore(): void } {
  const tokenRequests: string[] = [];
  const realFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
    const url = String(input);
    if (
      url === 'https://auth.openai.com/oauth/token' ||
      url === 'https://api.github.com/copilot_internal/v2/token'
    ) {
      tokenRequests.push(url);
      return Response.json({ error: 'Pi refreshed a delivered grant' }, { status: 400 });
    }
    return realFetch(input, init);
  }) as typeof fetch);
  return { tokenRequests, restore: () => fetchSpy.mockRestore() };
}

test("an expired delivered ChatGPT grant is refreshed by the host, never by Pi's own flow", async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const refreshes = refuseRefreshes();
  const asked: string[] = [];
  const { runtime, release } = await createPiModelRuntime(
    piCodingAgent,
    'openai-codex',
    piAuthEnv(undefined, undefined, undefined, [expiredChatGpt], async vendor => {
      asked.push(vendor);
      return {
        vendor: 'openai',
        kind: 'oauth',
        grant: {
          access: chatGptAccess(`host-${String(asked.length)}`),
          refresh: 'host-refresh',
          expires: Date.now() + 3_600_000,
          accountId: 'acct-1',
        },
      };
    })
  );
  try {
    // Any catalogued Codex-backend model: the bundled catalog's ids change with Pi releases.
    const model = runtime.getModels().find(candidate => candidate.provider === 'openai-codex');
    if (!model) throw new Error('missing model');
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe(chatGptAccess('host-1'));
    // The host's answer is current, so the next request uses it without asking again.
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe(chatGptAccess('host-1'));
    expect(asked).toEqual(['openai']);
    expect(refreshes.tokenRequests).toEqual([]);
    expect(await readdir(root)).not.toContain('auth.json');
  } finally {
    release();
    refreshes.restore();
  }
});

test('an expired delivered grant with no host to ask fails as auth and is not refreshed', async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const refreshes = refuseRefreshes();
  const { runtime, release } = await createPiModelRuntime(
    piCodingAgent,
    'openai-codex',
    piAuthEnv(undefined, undefined, undefined, [expiredChatGpt])
  );
  try {
    const model = runtime.getModels().find(candidate => candidate.provider === 'openai-codex');
    if (!model) throw new Error('missing model');
    await expect(runtime.getAuth(model)).rejects.toMatchObject({ code: 'auth' });
    expect(refreshes.tokenRequests).toEqual([]);
  } finally {
    release();
    refreshes.restore();
  }
});

test('a backend error that echoes a token the host returned mid-turn is masked before Pi reads it', async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const hostAccess = chatGptAccess('host-access');
  // The backend rejects the host's token and quotes both tokens back.
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    (async (_input, _init) =>
      new Response(
        JSON.stringify({
          error: { message: `token ${hostAccess} rejected (refresh host-refresh-token)` },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch
  );
  const piRuntime = await createPiModelRuntime(
    piCodingAgent,
    'openai-codex',
    piAuthEnv(undefined, undefined, undefined, [expiredChatGpt], async () => ({
      vendor: 'openai',
      kind: 'oauth',
      grant: {
        access: hostAccess,
        refresh: 'host-refresh-token',
        expires: Date.now() + 3_600_000,
        accountId: 'acct-1',
      },
    }))
  );
  try {
    redactBackendErrors(piRuntime.runtime, piRuntime.secretValues);
    const model = piRuntime.runtime
      .getModels()
      .find(candidate => candidate.provider === 'openai-codex');
    if (!model) throw new Error('missing model');
    const message = await piRuntime.runtime
      .streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] })
      .result();
    expect(message.stopReason).toBe('error');
    expect(message.errorMessage).toContain('[REDACTED]');
    expect(message.errorMessage).not.toContain(hostAccess);
    expect(message.errorMessage).not.toContain('host-refresh-token');
  } finally {
    piRuntime.release();
    fetchSpy.mockRestore();
  }
});

test("a delivered Copilot grant inside Pi's refresh window takes the host's grant, which Pi does not refresh again", async () => {
  await writeFile(join(root, 'models.json'), '{}');
  // Core stores Copilot's expiry five minutes early, so a grant it judges current can still
  // fall inside Pi's own five-minute refresh window.
  const hostGrant = {
    access: 'host-session',
    refresh: 'gh-oauth-token',
    expires: Date.now() + 60_000,
  };
  const refreshes = refuseRefreshes();
  const asked: string[] = [];
  const { runtime, release } = await createPiModelRuntime(
    piCodingAgent,
    'github-copilot',
    piAuthEnv(
      undefined,
      undefined,
      undefined,
      [
        {
          vendor: 'github-copilot',
          kind: 'oauth',
          grant: { access: 'expired-session', refresh: 'gh-oauth-token', expires: 1 },
        },
      ],
      async vendor => {
        asked.push(vendor);
        return { vendor: 'github-copilot', kind: 'oauth', grant: hostGrant };
      }
    )
  );
  try {
    // Any catalogued Copilot model: the bundled catalog's ids change with Pi releases.
    const model = runtime.getModels().find(candidate => candidate.provider === 'github-copilot');
    if (!model) throw new Error('missing model');
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe('host-session');
    expect(asked).toEqual(['github-copilot']);
    expect(refreshes.tokenRequests).toEqual([]);
    expect(await readdir(root)).not.toContain('auth.json');
  } finally {
    release();
    refreshes.restore();
  }
});

test('delivered credentials do not make native-invalid block comments valid', async () => {
  await writeFile(
    join(root, 'models.json'),
    '/* unsupported comment */ {"providers":{"anthropic":{"apiKey":"host-key"}}}'
  );
  const native = await ModelRuntime.create({ refreshOnCreate: false });
  expect(native.getError()).toContain('Failed to parse models.json');

  await expect(
    createRequestModelRuntime(
      options => ModelRuntime.create({ ...options, refreshOnCreate: false }),
      undefined,
      {
        provider: 'anthropic',
        env: {},
        protectedEnvKeys: [],
        authoritativeCredential: true,
      }
    ).then(request => request.release())
  ).rejects.toThrow(SyntaxError);
});
