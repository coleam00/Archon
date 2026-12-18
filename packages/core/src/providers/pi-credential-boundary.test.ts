/**
 * A user's credential reaches a real Pi plugin process as request data: Pi authenticates
 * upstream with it, while Pi's own Bash tool, run inside that process, cannot see it, and
 * a backend error that quotes it back reaches neither Pi's transcript nor Archon.
 * The plugin is launched through ProcessAgentProvider, as Archon launches it, against a
 * local stub in place of the backend; everything else is the real Pi SDK.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ProviderChunk, UserCredential } from '@archon/provider-contract';
import { descriptor } from '@archon/providers/pi/descriptor';
import { ProcessAgentProvider } from './process-provider';

const SENTINEL = 'sentinel-user-key-7f3a';
/** A ChatGPT access token: Pi reads the account id from its claim. */
const ACCESS = `h.${btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } }))}.sentinel-access-5b1d`;
const REFRESH = 'sentinel-refresh-2e8c';
/** The user's connected ChatGPT subscription, as Archon delivers it to Pi. */
const SUBSCRIPTION: UserCredential = {
  vendor: 'openai',
  kind: 'oauth',
  grant: { access: ACCESS, refresh: REFRESH, expires: Date.now() + 3_600_000, accountId: 'acct-1' },
};
const scratch = mkdtempSync(join(tmpdir(), 'archon-pi-credential-boundary-'));
const repoDir = join(scratch, 'repo');
mkdirSync(repoDir);

/** Each upstream request: its Authorization header and its body. */
const requests: { authorization: string | null; body: string }[] = [];
/** How the stub answers: a Bash call then text, or an error quoting the key it was sent. */
let backend: 'tools' | 'echo' = 'tools';

function sse(delta: object, finishReason: string): Response {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1' };
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
  ];
  const body = [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/**
 * What Pi's Bash tool runs: the request env's marker, and how many env values hold a fragment
 * every grant token here carries. It prints counts, never the environment, so a failure shows
 * no host variable.
 */
const PROBE = `printf 'BOUNDARY_MARKER=%s\\n' "$BOUNDARY_MARKER"; printf 'grant-values=%s\\n' "$(env | grep -c 'sentinel-')"`;

// First request: Pi's Bash tool runs PROBE. Second: the final text, after Pi has sent the
// tool's output back upstream.
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    requests.push({
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    });
    if (backend === 'echo') {
      // A retryable 503 first, then a 401 that ends the turn; both quote the key.
      const status = requests.length === 1 ? 503 : 401;
      const echoed = request.headers.get('authorization') ?? '';
      return Response.json({ error: { message: `service unavailable for ${echoed}` } }, { status });
    }
    if (requests.length === 1) {
      const call = { name: 'bash', arguments: JSON.stringify({ command: PROBE }) };
      return sse(
        {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: call }],
        },
        'tool_calls'
      );
    }
    return sse({ role: 'assistant', content: 'done' }, 'stop');
  },
});

/**
 * A scratch Pi home whose catalogued backends point at the stub: their credential is the
 * one Archon delivers. `openai-codex`, where a ChatGPT subscription runs, speaks the
 * completions API here so one stub serves both. One retry, without delay, so a retryable
 * failure is seen once.
 */
function piHome(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir);
  const backendConfig = {
    baseUrl: `http://127.0.0.1:${String(server.port)}/v1`,
    api: 'openai-completions',
    models: [{ id: 'm1' }],
  };
  writeFileSync(
    join(dir, 'models.json'),
    JSON.stringify({ providers: { openrouter: backendConfig, 'openai-codex': backendConfig } })
  );
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({ retry: { maxRetries: 1, baseDelayMs: 1 } })
  );
  return dir;
}

/** Runs one turn on the real Pi plugin, its Pi home given by the inherited env. */
async function runTurn(
  agentDir: string,
  prompt: string,
  model: string,
  credential: UserCredential
): Promise<ProviderChunk[]> {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  requests.length = 0;
  const provider = new ProcessAgentProvider(
    descriptor,
    [process.execPath, join(import.meta.dir, '../../../providers/src/community/pi/plugin.ts')],
    'source'
  );
  const chunks: ProviderChunk[] = [];
  for await (const chunk of provider.sendQuery(prompt, repoDir, undefined, {
    model,
    env: { BOUNDARY_MARKER: 'env-ran' },
    userCredentials: [credential],
  }))
    chunks.push(chunk);
  return chunks;
}

/** The one session transcript Pi wrote under this Pi home. */
function transcript(agentDir: string): string {
  const files = readdirSync(join(agentDir, 'sessions'), { recursive: true })
    .map(String)
    .filter(path => path.endsWith('.jsonl'));
  expect(files).toHaveLength(1);
  return readFileSync(join(agentDir, 'sessions', files[0] ?? ''), 'utf8');
}

const saved = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_OFFLINE: process.env.PI_OFFLINE,
};
// The plugin inherits the host env: a scratch Pi home, no network catalog refresh.
process.env.PI_OFFLINE = '1';
afterAll(async () => {
  void server.stop(true);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(scratch);
});

test.skipIf(process.platform === 'win32')(
  'Pi authenticates with the delivered subscription, and neither its Bash tool nor its transcript holds the grant',
  async () => {
    backend = 'tools';
    const agentDir = piHome('tools');
    const chunks = await runTurn(
      agentDir,
      'print the environment',
      'openai-codex/m1',
      SUBSCRIPTION
    );

    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({ type: 'result' });
    expect(requests.map(request => request.authorization)).toEqual([
      `Bearer ${ACCESS}`,
      `Bearer ${ACCESS}`,
    ]);
    // The second request carries the probe's output back upstream: the tool ran with the
    // request env, and no value in it held the grant.
    const toolOutput = requests[1]?.body ?? '';
    expect(toolOutput).toContain('BOUNDARY_MARKER=env-ran');
    expect(toolOutput).toContain('grant-values=0');
    for (const secret of [ACCESS, REFRESH]) {
      expect(toolOutput).not.toContain(secret);
      expect(JSON.stringify(chunks)).not.toContain(secret);
    }
    // Pi's own session transcript records the turn, the probe's output included, and holds
    // nothing of the grant.
    const recorded = transcript(agentDir);
    expect(recorded).toContain('BOUNDARY_MARKER=env-ran');
    expect(recorded).toContain('grant-values=0');
    for (const secret of [ACCESS, REFRESH]) expect(recorded).not.toContain(secret);
  },
  60_000
);

test.skipIf(process.platform === 'win32')(
  'a backend error that quotes the delivered credential reaches neither the transcript nor a chunk',
  async () => {
    backend = 'echo';
    const agentDir = piHome('echo');
    const chunks = await runTurn(agentDir, 'say hi', 'openrouter/m1', {
      vendor: 'openrouter',
      kind: 'api_key',
      key: SENTINEL,
    });

    expect(requests.map(request => request.authorization)).toEqual([
      `Bearer ${SENTINEL}`,
      `Bearer ${SENTINEL}`,
    ]);
    // Pi retried the 503 and failed the turn on the 401; both carry the masked text.
    const retry = chunks.find(chunk => chunk.type === 'warning');
    expect(retry).toMatchObject({ code: 'pi.auto_retry' });
    expect(JSON.stringify(retry)).toContain('[REDACTED]');
    const result = chunks.find(chunk => chunk.type === 'result');
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('[REDACTED]');
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
    const recorded = transcript(agentDir);
    expect(recorded).toContain('[REDACTED]');
    expect(recorded).not.toContain(SENTINEL);
  },
  60_000
);
