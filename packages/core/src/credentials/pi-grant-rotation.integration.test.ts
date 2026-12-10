// @archon-test-isolated
/**
 * A connected ChatGPT subscription survives a refresh Pi makes mid-turn. OpenAI invalidates
 * a refresh token once it is used, so the grant Pi rotates must become the user's stored
 * credential: the next turn reads it, and core's own refresh then uses the new refresh
 * token. Two turns run through the real key store (encrypted, in a scratch database), the
 * real delivery and the real Pi SDK in-process; only OpenAI's token endpoint and the model
 * backend are stubs.
 */
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { removeTempTree } from '@archon/paths/test-utils';
import { type SendQueryOptions, withUserCredentials } from '@archon/provider-contract';
import { PiProvider } from '@archon/providers/community/pi';
import { CODEX_CREDENTIAL_ENV } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
import { deliverUserCredentials } from './delivery';

const db = new SqliteAdapter(':memory:');
// Only the database handle is replaced; the rest of the module stays real on purpose.
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const keys = await import('../db/user-provider-key-store');

const root = await mkdtemp(join(tmpdir(), 'archon-pi-grant-rotation-'));
const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_OFFLINE: process.env.PI_OFFLINE,
};
process.env.ARCHON_HOME = join(root, 'home');
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.PI_CODING_AGENT_DIR = join(root, 'pi-agent');
process.env.PI_OFFLINE = '1';

/** A ChatGPT access token: Pi and core read the account id from its claim. */
function access(label: string): string {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' }, label };
  return `h.${btoa(JSON.stringify(claim))}.s`;
}

// The model backend: one plain answer per request.
const backend = Bun.serve({
  port: 0,
  fetch() {
    const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1' };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    const body = `${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  },
});

// Shared by every test, so each also runs alone.
registerInProcessProviders();
await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', ['u-1']);

afterAll(async () => {
  void backend.stop(true);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await db.close();
  await removeTempTree(root);
});

test('a grant Pi rotates reaches the later Pi and Codex nodes of the run and the stored connection the next turn refreshes', async () => {
  await mkdir(join(root, 'pi-agent'), { recursive: true });
  // Pi's openai-codex backend, where a ChatGPT subscription runs, points at the stub.
  await writeFile(
    join(root, 'pi-agent', 'models.json'),
    JSON.stringify({
      providers: {
        'openai-codex': {
          baseUrl: `http://127.0.0.1:${String(backend.port)}/v1`,
          api: 'openai-completions',
          models: [{ id: 'm1' }],
        },
      },
    })
  );
  const start = Date.now();
  let now = start;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  // OpenAI's token endpoint accepts each refresh token once, and issues the next.
  const issued = new Map([['refresh-1', 2]]);
  const used: string[] = [];
  const realFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
    if (String(input) !== 'https://auth.openai.com/oauth/token') return realFetch(input, init);
    const refresh = new URLSearchParams(String(init?.body)).get('refresh_token') ?? '';
    used.push(refresh);
    const next = issued.get(refresh);
    if (next === undefined) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    issued.delete(refresh);
    issued.set(`refresh-${String(next)}`, next + 1);
    return Response.json({
      access_token: access(`access-${String(next)}`),
      refresh_token: `refresh-${String(next)}`,
      expires_in: 3600,
    });
  }) as typeof fetch);
  try {
    await keys.saveUserProviderKey({
      userId: 'u-1',
      provider: 'openai',
      kind: 'oauth',
      oauthCreds: {
        access: access('access-1'),
        refresh: 'refresh-1',
        id_token: 'id-1',
        expires: start + 3_600_000,
        accountId: 'acct-1',
      },
    });

    // Turn 1: delivered while valid; the turn outlives the access token, so Pi refreshes.
    const first = await keys.getDecryptedProviderCredential('u-1', 'openai');
    if (first.state !== 'usable') throw new Error(`turn 1 credential is ${first.state}`);
    const delivered = [{ provider: 'openai', cred: first.credential }];
    // One run with Pi and Codex nodes: Pi gets the grant as data, Codex as env.
    const delivery = deliverUserCredentials(
      delivered,
      ['pi', 'codex'],
      keys.providerRotationSaver('u-1', delivered)
    );
    const runEnv: Record<string, string> = { RUN_MARKER: 'run' };
    const codexRequest = () => withUserCredentials({ env: runEnv }, delivery.providers.codex);
    expect(codexRequest().env?.[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(access('access-1'));
    // Each request built from the delivery, as each node of a workflow run is built.
    const runPi = async (): Promise<unknown> => {
      const chunks: { type: string }[] = [];
      for await (const chunk of new PiProvider().sendQuery(
        'hi',
        root,
        undefined,
        withUserCredentials({ model: 'openai-codex/m1', env: runEnv }, delivery.providers.pi)
      ))
        chunks.push(chunk);
      return chunks.find(chunk => chunk.type === 'result');
    };
    now = start + 2 * 3_600_000;
    expect(await runPi()).toMatchObject({ type: 'result', stopReason: 'end_turn' });
    expect(used).toEqual(['refresh-1']);

    // Node 2 of the same run outlives the rotated grant too, and refreshes it with the
    // refresh token node 1 was issued, not the one it spent.
    now += 2 * 3_600_000;
    expect(await runPi()).toMatchObject({ type: 'result', stopReason: 'end_turn' });
    expect(used).toEqual(['refresh-1', 'refresh-2']);

    // A Codex node after them carries the grant Pi rotated last: Codex does not refresh,
    // so the spent one would fail. The token reaches only Codex's request: not Pi's
    // request env, and not the run env every shell, script and script tool reads.
    const codex = codexRequest();
    expect(codex.env?.[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(access('access-3'));
    expect(codex.env?.[CODEX_CREDENTIAL_ENV.chatgptAccountId]).toBe('acct-1');
    const pi = withUserCredentials<SendQueryOptions>({ env: runEnv }, delivery.providers.pi);
    expect(pi.userCredentials).toMatchObject([{ grant: { access: access('access-3') } }]);
    for (const env of [pi.env, runEnv])
      expect(JSON.stringify(env)).not.toContain(access('access-3'));

    // Turn 2: the stored grant is the one Pi rotated last. Once it expires too, core
    // refreshes it with the refresh token Pi was issued.
    now += 2 * 3_600_000;
    const second = await keys.getDecryptedProviderCredential('u-1', 'openai');
    expect(used).toEqual(['refresh-1', 'refresh-2', 'refresh-3']);
    expect(second).toMatchObject({
      state: 'usable',
      credential: {
        kind: 'oauth',
        oauthApiKey: access('access-4'),
        // Fields Pi does not return keep their stored values.
        rawCreds: { refresh: 'refresh-4', id_token: 'id-1', accountId: 'acct-1' },
      },
    });
  } finally {
    fetchSpy.mockRestore();
    clock.mockRestore();
  }
}, 30_000);

test('a credential reconnected during the turn wins over the grant the turn rotated', async () => {
  const grant = {
    access: access('old'),
    refresh: 'old-refresh',
    id_token: 'id-old',
    expires: Date.now() + 3_600_000,
    accountId: 'acct-1',
  };
  await keys.saveUserProviderKey({
    userId: 'u-1',
    provider: 'openai',
    kind: 'oauth',
    oauthCreds: grant,
  });
  const delivered = [
    {
      provider: 'openai',
      cred: { kind: 'oauth' as const, oauthApiKey: grant.access, rawCreds: grant },
    },
  ];
  const { providers } = deliverUserCredentials(
    delivered,
    ['pi'],
    keys.providerRotationSaver('u-1', delivered)
  );
  await keys.saveUserProviderKey({
    userId: 'u-1',
    provider: 'openai',
    kind: 'oauth',
    oauthCreds: { ...grant, access: access('reconnected'), refresh: 'reconnected-refresh' },
  });

  await providers.pi?.onRotated?.({
    vendor: 'openai',
    kind: 'oauth',
    grant: { access: access('rotated'), refresh: 'rotated-refresh' },
  });

  const stored = await keys.getDecryptedProviderCredential('u-1', 'openai');
  expect(stored).toMatchObject({ credential: { rawCreds: { refresh: 'reconnected-refresh' } } });
});
