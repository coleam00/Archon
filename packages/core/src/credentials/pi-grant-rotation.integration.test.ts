// @archon-test-isolated
/**
 * A connected ChatGPT subscription survives every refresh a run needs. OpenAI invalidates a
 * refresh token once it is used, so one owner must refresh it: when a Pi turn would refresh
 * its delivered grant, it asks the credential store for the current one instead, and the store
 * refreshes once and saves the rotation once. Sequential nodes, concurrent nodes and later
 * turns then all hold the one current grant. Turns run through the real credential store
 * (encrypted, in a scratch database), the real delivery and the real Pi SDK in-process;
 * only OpenAI's token endpoint and the model backend are stubs.
 */
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { captureOutput, removeTempTree } from '@archon/paths/test-utils';
import { type SendQueryOptions, withUserCredentials } from '@archon/provider-contract';
import { PiProvider } from '@archon/providers/community/pi';
import { CODEX_CREDENTIAL_ENV } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
import { type CredentialDelivery, deliverUserCredentials } from './delivery';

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
const store = await import('../db/named-credentials');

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
// Loggers take the root level when they are created, which for some is during the first
// test: set the most verbose level before any, so the log check below sees every line.
const logLevel = getLogLevel();
setLogLevel('trace');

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

afterAll(async () => {
  setLogLevel(logLevel);
  void backend.stop(true);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await db.close();
  await removeTempTree(root);
});

/** Points Pi's openai-codex backend, where a ChatGPT subscription runs, at the stub. */
async function writeModels(): Promise<void> {
  await mkdir(join(root, 'pi-agent'), { recursive: true });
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
}

/**
 * OpenAI's token endpoint: accepts each refresh token once and issues the next. `used`
 * lists every refresh token presented, spent ones included.
 */
function stubTokenEndpoint(): { used: string[]; restore(): void } {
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
  return { used, restore: () => fetchSpy.mockRestore() };
}

/** Saves the ChatGPT grant `work` with `refresh-1`, valid for an hour from `start`. */
async function connect(start: number): Promise<void> {
  await store.saveCredential({
    vendor: 'openai',
    name: 'work',
    kind: 'oauth',
    oauthCreds: {
      access: access('access-1'),
      refresh: 'refresh-1',
      id_token: 'id-1',
      expires: start + 3_600_000,
      accountId: 'acct-1',
    },
  });
}

/** A run's delivery of the stored grant to `destinations`, as the workflow store adapter makes it. */
async function deliverStored(destinations: string[]): Promise<CredentialDelivery> {
  const read = await readStored();
  if (read.state !== 'usable') throw new Error(`credential is ${read.state}`);
  const id = await storedId();
  const delivered = [{ id, name: 'work', provider: 'openai', cred: read.credential }];
  return deliverUserCredentials(delivered, destinations, store.storedCredentialReader(delivered));
}

async function storedId(): Promise<string> {
  const credential = await store.findCredential('openai', 'work');
  if (!credential) throw new Error('the openai credential is not stored');
  return credential.id;
}

/** A later turn's read of the stored grant. */
async function readStored(): Promise<Awaited<ReturnType<typeof store.readCredential>>> {
  return store.readCredential(await storedId());
}

/** One Pi node's turn from `delivery`, as each node of a workflow run is built; its result chunk. */
async function runPi(
  delivery: CredentialDelivery,
  env: Record<string, string> = {}
): Promise<unknown> {
  const chunks: { type: string }[] = [];
  for await (const chunk of new PiProvider().sendQuery(
    'hi',
    root,
    undefined,
    withUserCredentials({ model: 'openai-codex/m1', env }, delivery.providers.pi)
  ))
    chunks.push(chunk);
  return chunks.find(chunk => chunk.type === 'result');
}

test('sequential Pi nodes that outlive the grant each get it refreshed once by the store, and later Codex nodes and turns carry it', async () => {
  await writeModels();
  const start = Date.now();
  let now = start;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const endpoint = stubTokenEndpoint();
  try {
    await connect(start);
    // One run with Pi and Codex nodes: Pi gets the grant as data, Codex as env.
    const delivery = await deliverStored(['pi', 'codex']);
    const runEnv: Record<string, string> = { RUN_MARKER: 'run' };
    const codexRequest = () => withUserCredentials({ env: runEnv }, delivery.providers.codex);
    expect(codexRequest().env?.[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(access('access-1'));

    // Node 1 outlives the access token, so the store refreshes it.
    now = start + 2 * 3_600_000;
    expect(await runPi(delivery, runEnv)).toMatchObject({ type: 'result', stopReason: 'end_turn' });
    expect(endpoint.used).toEqual(['refresh-1']);

    // Node 2 of the same run outlives the refreshed grant too, and the store refreshes it with
    // the refresh token node 1's refresh was issued, not the one it spent.
    now += 2 * 3_600_000;
    expect(await runPi(delivery, runEnv)).toMatchObject({ type: 'result', stopReason: 'end_turn' });
    expect(endpoint.used).toEqual(['refresh-1', 'refresh-2']);

    // A Codex node after them carries the grant refreshed last: Codex does not refresh,
    // so the spent one would fail. The token reaches only Codex's request: not Pi's
    // request env, and not the run env every shell, script and script tool reads.
    const codex = codexRequest();
    expect(codex.env?.[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(access('access-3'));
    expect(codex.env?.[CODEX_CREDENTIAL_ENV.chatgptAccountId]).toBe('acct-1');
    const pi = withUserCredentials<SendQueryOptions>({ env: runEnv }, delivery.providers.pi);
    expect(pi.userCredentials).toMatchObject([{ grant: { access: access('access-3') } }]);
    for (const env of [pi.env, runEnv])
      expect(JSON.stringify(env)).not.toContain(access('access-3'));

    // A later turn reads the stored grant the run refreshed last. Once it expires too, the
    // store refreshes it with the refresh token it was issued.
    now += 2 * 3_600_000;
    const second = await readStored();
    expect(endpoint.used).toEqual(['refresh-1', 'refresh-2', 'refresh-3']);
    expect(second).toMatchObject({
      state: 'usable',
      credential: {
        kind: 'oauth',
        oauthApiKey: access('access-4'),
        rawCreds: { refresh: 'refresh-4', accountId: 'acct-1' },
      },
    });
  } finally {
    endpoint.restore();
    clock.mockRestore();
  }
}, 30_000);

test('two Pi nodes running at once on one delivered grant both complete, and the grant is refreshed once', async () => {
  await writeModels();
  const start = Date.now();
  let now = start;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const endpoint = stubTokenEndpoint();
  // Everything the refresh path prints, at the most verbose log level: log lines, console
  // calls and direct stdout and stderr writes, from the credential store, the delivery and Pi.
  const output = captureOutput();
  try {
    await connect(start);
    const delivery = await deliverStored(['pi']);
    // Both nodes start after the access token expired, so each would refresh it.
    now = start + 2 * 3_600_000;
    expect(await Promise.all([runPi(delivery), runPi(delivery)])).toMatchObject([
      { type: 'result', stopReason: 'end_turn' },
      { type: 'result', stopReason: 'end_turn' },
    ]);
    expect(endpoint.used).toEqual(['refresh-1']);
    expect(await readStored()).toMatchObject({
      credential: { rawCreds: { refresh: 'refresh-2' } },
    });
  } finally {
    output.restore();
    endpoint.restore();
    clock.mockRestore();
  }
  const printed = output.text();
  expect(printed.length).toBeGreaterThan(0);
  for (const secret of [access('access-1'), 'refresh-1', access('access-2'), 'refresh-2'])
    expect(printed).not.toContain(secret);
}, 30_000);

test('a credential reconnected during the run is the one the next refresh returns', async () => {
  const start = Date.now();
  await connect(start);
  const delivery = await deliverStored(['pi']);
  await store.saveCredential({
    vendor: 'openai',
    name: 'work',
    kind: 'oauth',
    oauthCreds: {
      access: access('reconnected'),
      refresh: 'reconnected-refresh',
      expires: start + 3_600_000,
      accountId: 'acct-1',
    },
  });
  const pi = delivery.providers.pi;
  if (!pi || !('current' in pi)) throw new Error('Pi has no owner to ask');
  expect(await pi.current('openai')).toMatchObject({
    grant: { access: access('reconnected'), refresh: 'reconnected-refresh' },
  });
  expect(pi.userCredentials).toMatchObject([{ grant: { refresh: 'reconnected-refresh' } }]);
});
