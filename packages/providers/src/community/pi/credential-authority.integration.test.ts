import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserCredential } from '@archon/provider-contract';
import type { Credential } from '@earendil-works/pi-ai';
import { removeTempTree } from '@archon/paths/test-utils';
import { CHATGPT_OAUTH_CLIENT_ID } from '../../codex/credential-env';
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

test("a delivered ChatGPT subscription refreshes through Pi's openai-codex flow with Archon's client, and each rotation goes back to the host", async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const refreshes: URLSearchParams[] = [];
  const rotations: UserCredential[] = [];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
    if (String(input) !== 'https://auth.openai.com/oauth/token')
      throw new Error(`unexpected request to ${String(input)}`);
    const body = new URLSearchParams(String(init?.body));
    refreshes.push(body);
    return Response.json({
      access_token: chatGptAccess(`refreshed-${String(refreshes.length)}`),
      refresh_token: `rotated-refresh-${String(refreshes.length)}`,
      // Already expired, so the next read refreshes again with the rotated token.
      expires_in: 0,
    });
  }) as typeof fetch);
  const { runtime, release } = await createPiModelRuntime(
    piCodingAgent,
    'openai-codex',
    piAuthEnv(
      undefined,
      undefined,
      undefined,
      [
        {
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
        },
      ],
      async credential => {
        rotations.push(credential);
      }
    )
  );
  try {
    // Any catalogued Codex-backend model: the bundled catalog's ids change with Pi releases.
    const model = runtime.getModels().find(candidate => candidate.provider === 'openai-codex');
    if (!model) throw new Error('missing model');
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe(chatGptAccess('refreshed-1'));
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe(chatGptAccess('refreshed-2'));
    expect(refreshes.map(body => [body.get('client_id'), body.get('refresh_token')])).toEqual([
      [CHATGPT_OAUTH_CLIENT_ID, 'stored-refresh'],
      [CHATGPT_OAUTH_CLIENT_ID, 'rotated-refresh-1'],
    ]);
    // Each refresh invalidates the refresh token before it, so each new grant reaches the
    // host, under the user's vendor and in Archon's grant shape.
    expect(rotations).toMatchObject([
      {
        vendor: 'openai',
        kind: 'oauth',
        grant: { access: chatGptAccess('refreshed-1'), refresh: 'rotated-refresh-1' },
      },
      {
        vendor: 'openai',
        kind: 'oauth',
        grant: { access: chatGptAccess('refreshed-2'), refresh: 'rotated-refresh-2' },
      },
    ]);
    for (const { grant } of rotations as Extract<UserCredential, { kind: 'oauth' }>[])
      expect(grant).not.toHaveProperty('type');
    expect(await readdir(root)).not.toContain('auth.json');
  } finally {
    release();
    fetchSpy.mockRestore();
  }
});

test('a backend error that echoes a token Pi rotated mid-turn is masked before Pi reads it', async () => {
  await writeFile(join(root, 'models.json'), '{}');
  const rotatedAccess = chatGptAccess('rotated-access');
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async input => {
    if (String(input) === 'https://auth.openai.com/oauth/token')
      return Response.json({
        access_token: rotatedAccess,
        refresh_token: 'rotated-refresh-token',
        expires_in: 3600,
      });
    // The backend rejects the refreshed token and quotes both tokens back.
    return new Response(
      JSON.stringify({
        error: { message: `token ${rotatedAccess} rejected (refresh rotated-refresh-token)` },
      }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch);
  const piRuntime = await createPiModelRuntime(
    piCodingAgent,
    'openai-codex',
    piAuthEnv(undefined, undefined, undefined, [
      {
        vendor: 'openai',
        kind: 'oauth',
        grant: { access: chatGptAccess('stored'), refresh: 'stored-refresh', expires: 1 },
      },
    ])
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
    expect(message.errorMessage).not.toContain(rotatedAccess);
    expect(message.errorMessage).not.toContain('rotated-refresh-token');
  } finally {
    piRuntime.release();
    fetchSpy.mockRestore();
  }
});

test("a delivered Copilot subscription refreshes its session token from Archon's stored grant", async () => {
  await writeFile(join(root, 'models.json'), '{}');
  let modelId = '';
  const sessionRequests: string[] = [];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
    const url = String(input);
    if (url === 'https://api.github.com/copilot_internal/v2/token') {
      sessionRequests.push(new Headers(init?.headers).get('Authorization') ?? '');
      return Response.json({ token: 'fresh-session', expires_at: Date.now() / 1000 + 3600 });
    }
    if (url === 'https://api.individual.githubcopilot.com/models')
      return Response.json({ data: [{ id: modelId, model_picker_enabled: true }] });
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch);
  const { runtime, release } = await createPiModelRuntime(
    piCodingAgent,
    'github-copilot',
    piAuthEnv(undefined, undefined, undefined, [
      {
        vendor: 'github-copilot',
        kind: 'oauth',
        grant: { access: 'expired-session', refresh: 'gh-oauth-token', expires: 1 },
      },
    ])
  );
  try {
    // Any catalogued Copilot model: the bundled catalog's ids change with Pi releases.
    const model = runtime.getModels().find(candidate => candidate.provider === 'github-copilot');
    if (!model) throw new Error('missing model');
    modelId = model.id;
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe('fresh-session');
    expect(sessionRequests).toEqual(['Bearer gh-oauth-token']);
    expect(await readdir(root)).not.toContain('auth.json');
  } finally {
    release();
    fetchSpy.mockRestore();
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
