/**
 * A user's credential reaches a real Pi plugin process as request data: Pi authenticates
 * upstream with it, while Pi's own Bash tool, run inside that process, cannot see it.
 * The plugin is launched through ProcessAgentProvider, as Archon launches it, against a
 * local stub in place of the backend; everything else is the real Pi SDK.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ProviderChunk } from '@archon/provider-contract';
import { descriptor } from '@archon/providers/pi/descriptor';
import { ProcessAgentProvider } from './process-provider';

const SENTINEL = 'sentinel-user-key-7f3a';
const scratch = mkdtempSync(join(tmpdir(), 'archon-pi-credential-boundary-'));
const agentDir = join(scratch, 'agent');
const repoDir = join(scratch, 'repo');
mkdirSync(agentDir);
mkdirSync(repoDir);

/** Each upstream request: its Authorization header and its body. */
const requests: { authorization: string | null; body: string }[] = [];

function sse(delta: object, finishReason: string): Response {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1' };
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
  ];
  const body = [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

// First request: Pi's Bash tool prints its whole environment. Second: the final text,
// after Pi has sent the tool's output back upstream.
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    requests.push({
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    });
    if (requests.length === 1) {
      const call = { name: 'bash', arguments: JSON.stringify({ command: 'env' }) };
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

// A catalogued backend pointed at the stub: its credential is the one Archon delivers.
writeFileSync(
  join(agentDir, 'models.json'),
  JSON.stringify({
    providers: {
      openrouter: {
        baseUrl: `http://127.0.0.1:${String(server.port)}/v1`,
        api: 'openai-completions',
        models: [{ id: 'm1' }],
      },
    },
  })
);

const saved = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_OFFLINE: process.env.PI_OFFLINE,
};
// The plugin inherits the host env: a scratch Pi home, no network catalog refresh.
process.env.PI_CODING_AGENT_DIR = agentDir;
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
  'Pi authenticates with the delivered credential, and neither its Bash tool nor its transcript holds it',
  async () => {
    const provider = new ProcessAgentProvider(
      descriptor,
      [process.execPath, join(import.meta.dir, '../../../providers/src/community/pi/plugin.ts')],
      'source'
    );
    const chunks: ProviderChunk[] = [];
    for await (const chunk of provider.sendQuery('print the environment', repoDir, undefined, {
      model: 'openrouter/m1',
      env: { BOUNDARY_MARKER: 'env-ran' },
      userCredentials: [{ vendor: 'openrouter', kind: 'api_key', key: SENTINEL }],
    }))
      chunks.push(chunk);

    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({ type: 'result' });
    expect(requests.map(request => request.authorization)).toEqual([
      `Bearer ${SENTINEL}`,
      `Bearer ${SENTINEL}`,
    ]);
    // The second request carries Bash's `env` output back upstream: the tool ran with the
    // request env, and the delivered credential was not in it.
    const toolOutput = requests[1]?.body ?? '';
    expect(toolOutput).toContain('BOUNDARY_MARKER=env-ran');
    expect(toolOutput).not.toContain(SENTINEL);
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
    // Pi's own session transcript records the turn, Bash's output included, and holds
    // nothing of the credential.
    const transcripts = readdirSync(join(agentDir, 'sessions'), { recursive: true })
      .map(String)
      .filter(path => path.endsWith('.jsonl'));
    expect(transcripts).toHaveLength(1);
    const transcript = readFileSync(join(agentDir, 'sessions', transcripts[0] ?? ''), 'utf8');
    expect(transcript).toContain('BOUNDARY_MARKER=env-ran');
    expect(transcript).not.toContain(SENTINEL);
  },
  60_000
);
