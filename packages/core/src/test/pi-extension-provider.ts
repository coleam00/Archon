/**
 * A Pi extension that registers a model provider, run against a local stub backend with no
 * login. `pi-extension-provider.test.ts` runs it on the plugin source and the release smoke
 * (`provider-plugin-smoke.ts pi-extension`) on the compiled plugin.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IAgentProvider, MessageChunk, SendQueryOptions } from '@archon/provider-contract';

const EXTENSION_KEY = 'archon-extension-dummy-key';
const STUB_TEXT = 'answer from the stub';
/** The stub never answers a prompt that holds this, so the turn stays open. */
export const HOLD_PROMPT = 'hold this turn open';

/** One OpenAI chat-completions stream that answers with `delta`, then stops. */
export function completionStream(delta: Record<string, unknown>, finishReason: string): Response {
  const chunk = (choice: Record<string, unknown>): string =>
    `data: ${JSON.stringify({ id: 'stub', object: 'chat.completion.chunk', created: 0, model: 'stub', choices: [{ index: 0, ...choice }] })}\n\n`;
  const body =
    chunk({ delta: { role: 'assistant', ...delta }, finish_reason: null }) +
    chunk({ delta: {}, finish_reason: finishReason }) +
    'data: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** An invalid registration: it defines a model but no key. Pi refuses it and loads the extension. */
const REFUSED_PROVIDER_EXTENSION = `export default pi => {
  pi.registerProvider('refused', { baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm1' }] });
};
`;

export class PiExtensionFixture {
  readonly requests: { authorization: string | null; body: string }[] = [];
  private homes = 0;
  private readonly server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const body = await request.text();
      this.requests.push({ authorization: request.headers.get('authorization'), body });
      if (body.includes(HOLD_PROMPT)) return new Promise<never>(() => undefined);
      return completionStream({ content: STUB_TEXT }, 'stop');
    },
  });

  private constructor(readonly root: string) {}

  static async create(): Promise<PiExtensionFixture> {
    return new PiExtensionFixture(await mkdtemp(join(tmpdir(), 'archon-pi-extension-')));
  }

  /** A scratch Pi home with the valid `extstub` provider extension and `others` by file name. */
  async piHome(others: Record<string, string> = {}): Promise<string> {
    const agentDir = join(this.root, `pi-${String(++this.homes)}`);
    const config = {
      baseUrl: `http://127.0.0.1:${String(this.server.port)}/v1`,
      apiKey: EXTENSION_KEY,
      api: 'openai-completions',
      models: [
        {
          id: 'm1',
          name: 'Stub model',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
    };
    const files = {
      'stub-provider.ts': `export default pi => pi.registerProvider('extstub', ${JSON.stringify(config)});\n`,
      ...others,
    };
    await mkdir(join(agentDir, 'extensions'), { recursive: true });
    for (const [name, source] of Object.entries(files))
      await writeFile(join(agentDir, 'extensions', name), source);
    return agentDir;
  }

  async turn(
    provider: IAgentProvider,
    agentDir: string,
    prompt: string,
    options: Pick<SendQueryOptions, 'model' | 'abortSignal'> & { resume?: string } = {}
  ): Promise<MessageChunk[]> {
    const chunks: MessageChunk[] = [];
    for await (const chunk of provider.sendQuery(prompt, this.root, options.resume, {
      model: options.model ?? 'extstub/m1',
      assistantConfig: { enableExtensions: true },
      env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
      abortSignal: options.abortSignal,
    }))
      chunks.push(chunk);
    return chunks;
  }

  /** Runs a turn on the extension's model; returns its session id once the stub answered it. */
  async answeredTurn(
    provider: IAgentProvider,
    agentDir: string,
    prompt: string,
    resume?: string
  ): Promise<string> {
    const before = this.requests.length;
    const chunks = await this.turn(provider, agentDir, prompt, { resume });
    const evidence = JSON.stringify(chunks);
    const result = chunks.find(chunk => chunk.type === 'result');
    assert(result && !result.isError && !result.failure, `The turn did not succeed: ${evidence}`);
    const text = chunks.map(chunk => (chunk.type === 'agent_message_chunk' ? chunk.text : ''));
    assert.equal(text.join(''), STUB_TEXT, evidence);
    assert.deepEqual(
      this.requests.slice(before).map(request => request.authorization),
      [`Bearer ${EXTENSION_KEY}`]
    );
    assert(result.sessionId, `The turn reported no session: ${evidence}`);
    return result.sessionId;
  }

  async close(): Promise<void> {
    await this.server.stop(true);
    await removeTempTree(this.root);
  }
}

/** A first turn, the same session continued, and a turn beside a registration Pi refuses. */
export async function checkPiExtensionProvider(
  fixture: PiExtensionFixture,
  provider: IAgentProvider
): Promise<void> {
  const agentDir = await fixture.piHome();
  const sessionId = await fixture.answeredTurn(provider, agentDir, 'the first prompt');
  await fixture.answeredTurn(provider, agentDir, 'the second prompt', sessionId);
  assert(
    fixture.requests.at(-1)?.body.includes('the first prompt'),
    'The second turn did not continue the first session'
  );
  const besideRefused = await fixture.piHome({ 'refused.ts': REFUSED_PROVIDER_EXTENSION });
  await fixture.answeredTurn(provider, besideRefused, 'beside a refused provider');
}
