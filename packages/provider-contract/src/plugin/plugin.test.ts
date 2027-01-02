import { expect, test } from 'bun:test';
import type { IAgentProvider, SendQueryOptions } from '../agent-provider';
import { checkCredentialStatuses, runProviderConformance } from '../conformance';
import { providerEventSchema, type ProviderChunk } from '../events';
import { connectProvider, type ConnectedProvider } from './connect';
import { checkAcp } from './fixtures/acp';
import { chunks, credentialStatuses, descriptor, fixtureProvider } from './fixtures/provider';
import { streamPair } from './fixtures/streams';
import { PluginProtocolError, PluginRemoteError, PluginRpc, rpcMessageSchema } from './rpc';
import { serveProvider } from './serve';
import { createTurnMessageQueue } from '../turn-messages';

async function withProvider(
  provider: IAgentProvider,
  run: (client: ConnectedProvider) => Promise<void>,
  observe?: Parameters<typeof streamPair>[0]
): Promise<void> {
  const pair = streamPair(observe);
  const serving = serveProvider({ descriptor, create: () => provider }, pair.provider);
  const client = await connectProvider(pair.host);
  try {
    await run(client);
  } finally {
    await client.close();
    await serving;
  }
}
async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const output: ProviderChunk[] = [];
  for await (const chunk of stream) output.push(chunk);
  return output;
}

function matchesProcessEnvironment(env: Record<string, string> | undefined): boolean {
  const entries = Object.entries(process.env).filter(([, value]) => value !== undefined);
  return (
    env !== undefined &&
    Object.keys(env).length === entries.length &&
    entries.every(([key, value]) => env[key] === value)
  );
}

test('every event and result crosses the ACP lifecycle unchanged, including post-result background work', async () => {
  let promptId: string | number | undefined;
  let promptResponse = (): void => {};
  const responseWritten = new Promise<void>(resolve => {
    promptResponse = resolve;
  });
  const wire: { side: 'host' | 'provider'; message: ReturnType<typeof rpcMessageSchema.parse> }[] =
    [];
  await withProvider(
    fixtureProvider(),
    async client => {
      expect(client.descriptor).toEqual(descriptor);
      expect(client.getType()).toBe(descriptor.id);
      expect(client.getCapabilities()).toEqual(descriptor.capabilities);
      const direct = await collect(fixtureProvider().sendQuery('turn', '/workspace'));
      expect(await collect(client.sendQuery('turn', '/workspace'))).toEqual(direct);
      expect(direct).toEqual(chunks);
      const fixtureTypes: string[] = [...new Set(chunks.map(chunk => chunk.type))];
      expect(fixtureTypes.sort()).toEqual(
        [
          ...providerEventSchema.options.map(schema => schema.shape.type.value),
          'session',
          'result',
          'settled',
        ].sort()
      );
      await responseWritten;
    },
    (side, value) => {
      const message = rpcMessageSchema.parse(JSON.parse(new TextDecoder().decode(value)));
      wire.push({ side, message });
      if (
        side === 'host' &&
        'method' in message &&
        'id' in message &&
        message.method === 'session/prompt'
      )
        promptId = message.id;
      if (side === 'provider' && 'result' in message && message.id === promptId) promptResponse();
    }
  );
  const names = {
    initialize: ['InitializeRequest', 'InitializeResponse'],
    'session/new': ['NewSessionRequest', 'NewSessionResponse'],
    'session/prompt': ['PromptRequest', 'PromptResponse'],
  } as const;
  const seen = new Set<string>();
  const requests = new Map<string | number, keyof typeof names>();
  for (const { side, message } of wire) {
    if ('method' in message && 'id' in message) {
      expect(side).toBe('host');
      if (!(message.method in names)) throw new Error(`Unexpected request ${message.method}`);
      const method = message.method as keyof typeof names;
      checkAcp(names[method][0], message.params);
      requests.set(message.id, method);
      seen.add(names[method][0]);
    } else if ('result' in message) {
      expect(side).toBe('provider');
      const method = requests.get(message.id);
      if (!method) throw new Error('Unmatched ACP response');
      checkAcp(names[method][1], message.result);
      seen.add(names[method][1]);
    }
  }
  expect([...seen].sort()).toEqual(Object.values(names).flat().sort());
});

test('in-process and stream-pair conformance agree with live background evidence', async () => {
  let status: 'running' | 'completed' = 'running';
  let release = (): void => {};
  const provider = fixtureProvider({
    async *sendQuery(prompt) {
      if (prompt === 'failure') {
        yield* fixtureProvider().sendQuery(prompt, '/');
        return;
      }
      status = 'running';
      const barrier = new Promise<void>(resolve => {
        release = resolve;
      });
      for (const chunk of chunks) {
        if (chunk.type === 'subtask' && chunk.status === 'completed') {
          await barrier;
          status = 'completed';
        }
        yield chunk;
      }
    },
  });
  async function suite(client: IAgentProvider): Promise<string[]> {
    async function* run(): AsyncGenerator<ProviderChunk> {
      for await (const chunk of client.sendQuery('turn', '/')) {
        yield chunk;
        if (chunk.type === 'subtask' && chunk.status === 'running') release();
      }
    }
    return runProviderConformance({
      capabilities: descriptor.capabilities,
      turns: [{ name: 'whole turn', run }],
      toolTurn: { name: 'two tools', run },
      failureCases: [
        {
          name: 'auth failure',
          expected: 'auth',
          evidence: 'HTTP 401',
          run: () => client.sendQuery('failure', '/'),
        },
      ],
      backgroundCases: [{ name: 'background work', run, runtimeStatus: () => status }],
    });
  }
  const direct = await suite(provider);
  expect(direct).toEqual([]);
  await withProvider(provider, async client => {
    expect(await suite(client)).toEqual(direct);
  });
});

test('serializable options and container environment survive', async () => {
  let received:
    | { prompt: string; cwd: string; resume?: string; options?: SendQueryOptions }
    | undefined;
  const options: SendQueryOptions = {
    model: 'test-model',
    appendSystemPrompt: 'Guide',
    outputFormat: { type: 'json_schema', schema: { type: 'object' } },
    protectedEnvKeys: ['KEY'],
    userCredentialEnvKeys: ['KEY'],
    userCredentials: [{ vendor: 'openai', kind: 'oauth', grant: { refresh: 'grant-refresh' } }],
    maxBudgetUsd: 2,
    fallbackModel: 'fallback',
    forkSession: true,
    purpose: 'title-generation',
    nodeConfig: {
      mcp: 'test',
      skills: ['test'],
      plugins: ['test'],
      agents: { test: { prompt: 'Task', description: 'Task' } },
    },
    assistantConfig: { extensions: false },
    execContext: { kind: 'container', containerId: 'id', execUser: 'user' },
    env: { KEY: 'container-only' },
    onAdmission: () => {},
  };
  await withProvider(
    fixtureProvider({
      async *sendQuery(prompt, cwd, resume, requestOptions) {
        received = { prompt, cwd, resume, options: requestOptions };
        yield* chunks;
      },
    }),
    async client => {
      await collect(client.sendQuery('prompt', '/workspace', 'resume-native', options));
    }
  );
  expect(received?.prompt).toBe('prompt');
  expect(received?.cwd).toBe('/workspace');
  expect(received?.resume).toBe('resume-native');
  const { env: _env, onAdmission: _admission, ...data } = options;
  const {
    env,
    abortSignal: _signal,
    onAdmission: _observer,
    currentUserCredential: _current,
    ...actual
  } = received?.options ?? {};
  expect(actual).toEqual(data);
  // Request data, never env: the provider's env is exactly the container env sent.
  expect(env).toEqual(options.env);
  expect(received?.options?.abortSignal).toBeInstanceOf(AbortSignal);
  expect(received?.options?.onAdmission).toBeUndefined();
});

test("the plugin's provider reads a delivered credential's current value from the host during the turn", async () => {
  const delivered = { vendor: 'openai', kind: 'oauth', grant: { refresh: 'old' } } as const;
  const current = { vendor: 'openai', kind: 'oauth', grant: { refresh: 'new' } } as const;
  const asked: string[] = [];
  const answers: unknown[] = [];
  await withProvider(
    fixtureProvider({
      async *sendQuery(_prompt, _cwd, _resume, options) {
        answers.push(await options?.currentUserCredential?.('openai'));
        yield* chunks;
      },
    }),
    async client => {
      await collect(
        client.sendQuery('prompt', '/workspace', undefined, {
          userCredentials: [delivered],
          currentUserCredential: async vendor => {
            asked.push(vendor);
            return current;
          },
        })
      );
    }
  );
  expect(asked).toEqual(['openai']);
  expect(answers).toEqual([current]);
});

test('a turn message outcome reaches the host for the message it names, and a missing one is unconfirmed', async () => {
  const messages = createTurnMessageQueue();
  const outcomes = ['one', 'two', 'three'].map(text => messages.push(text));
  const provider = fixtureProvider({
    async *sendQuery(_prompt, _cwd, _resume, options) {
      const input = options?.turnMessages?.[Symbol.asyncIterator]();
      const read = async () => (await input?.next())?.value;
      const [one, two] = [await read(), await read()];
      await read();
      // Out of order: each report belongs to its own message.
      two?.refused('no active turn');
      one?.delivered();
      yield* chunks;
    },
  });
  const pair = streamPair();
  const serving = serveProvider(
    {
      descriptor: {
        ...descriptor,
        capabilities: { ...descriptor.capabilities, turnMessages: true },
      },
      create: () => provider,
    },
    pair.provider
  );
  const client = await connectProvider(pair.host);
  await collect(client.sendQuery('p', '/workspace', undefined, { turnMessages: messages }));
  messages.close();
  expect(await Promise.all(outcomes)).toEqual([
    { outcome: 'delivered' },
    { outcome: 'refused', error: 'no active turn' },
    { outcome: 'unconfirmed' },
  ]);
  await client.close();
  await serving;
});

test('a turn whose host names no owner of its credentials refuses a current credential request', async () => {
  let refusal: unknown;
  await withProvider(
    fixtureProvider({
      async *sendQuery(_prompt, _cwd, _resume, options) {
        refusal = await options?.currentUserCredential?.('openai').catch((err: unknown) => err);
        yield* chunks;
      },
    }),
    async client => {
      await collect(
        client.sendQuery('prompt', '/workspace', undefined, {
          userCredentials: [{ vendor: 'openai', kind: 'oauth', grant: { refresh: 'r' } }],
        })
      );
    }
  );
  expect(String(refusal)).toContain('the turn has no delivered credentials');
});

test('host abort reaches a suspended provider and ends without synthetic settled', async () => {
  let signal: AbortSignal | undefined;
  let cancelParams: unknown;
  await withProvider(
    fixtureProvider({
      async *sendQuery(_prompt, _cwd, _resume, options) {
        signal = options?.abortSignal;
        if (!signal) throw new Error('Missing signal');
        yield { type: 'state_update', state: 'running' };
        await new Promise<void>(resolve => {
          if (signal?.aborted) resolve();
          else
            signal?.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true }
            );
        });
      },
    }),
    async client => {
      const abort = new AbortController();
      const output: ProviderChunk[] = [];
      for await (const chunk of client.sendQuery('cancel', '/', undefined, {
        abortSignal: abort.signal,
      })) {
        output.push(chunk);
        abort.abort();
      }
      expect(output).toEqual([{ type: 'state_update', state: 'running' }]);
      expect(signal?.aborted).toBe(true);
    },
    (side, value) => {
      const message = rpcMessageSchema.parse(JSON.parse(new TextDecoder().decode(value)));
      if (side === 'host' && 'method' in message && message.method === 'session/cancel')
        cancelParams = message.params;
    }
  );
  checkAcp('CancelNotification', cancelParams);
});

test('credential states and credential model resolution round-trip without env on the wire', async () => {
  const provider = fixtureProvider({
    checkCredential: async request => {
      expect(matchesProcessEnvironment(request.env)).toBe(true);
      expect(request.cwd).toBe('/target-project');
      expect(request.settingSources).toEqual(['project']);
      const status = credentialStatuses.find(status => status.state === request.model);
      if (!status) throw new Error('Unknown fixture state');
      return status;
    },
  });
  await withProvider(provider, async client => {
    expect(
      await checkCredentialStatuses(
        credentialStatuses.map(status => ({
          name: status.state,
          expected: status.state,
          secret: 'host-secret-value',
          check: () =>
            client.checkCredential({
              model: status.state,
              cwd: '/target-project',
              settingSources: ['project'],
              env: { KEY: 'host-secret-value' },
              signal: new AbortController().signal,
            }),
        }))
      )
    ).toEqual([]);
    expect(await client.resolveCredentialModel({ cwd: '/', assistantConfig: { test: true } })).toBe(
      'credential-model'
    );
  });
  const { resolveCredentialModel: _resolve, ...withoutResolution } = provider;
  await withProvider(withoutResolution, async client => {
    expect(await client.resolveCredentialModel({ cwd: '/' })).toBeUndefined();
  });
});

test('an uncancelled stream ending before settled fails instead of inventing completion', async () => {
  await withProvider(
    fixtureProvider({
      async *sendQuery() {
        yield { type: 'result' };
      },
    }),
    async client => {
      await expect(collect(client.sendQuery('turn', '/'))).rejects.toThrow('ended before settled');
    }
  );
});

test('a provider rejection after settled still fails the remote turn', async () => {
  const provider = fixtureProvider({
    async *sendQuery() {
      yield { type: 'result', text: 'done' };
      yield { type: 'settled' };
      throw new Error('cleanup failed');
    },
  });
  await expect(collect(provider.sendQuery('turn', '/'))).rejects.toThrow('cleanup failed');
  await withProvider(provider, async client => {
    await expect(collect(client.sendQuery('turn', '/'))).rejects.toThrow('cleanup failed');
  });
});

test('closing a connection aborts a suspended provider and resolves serving', async () => {
  let signal: AbortSignal | undefined;
  const pair = streamPair();
  const serving = serveProvider(
    {
      descriptor,
      create: () =>
        fixtureProvider({
          async *sendQuery(_prompt, _cwd, _resume, options) {
            signal = options?.abortSignal;
            if (!signal) throw new Error('Missing abort signal');
            const aborted = new Promise<void>(resolve => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { type: 'state_update', state: 'running' };
            await aborted;
          },
        }),
    },
    pair.provider
  );
  const client = await connectProvider(pair.host);
  const stream = client.sendQuery('turn', '/');
  try {
    expect((await stream.next()).value).toEqual({ type: 'state_update', state: 'running' });
    expect(signal?.aborted).toBe(false);
    await client.close();
    await serving;
    expect(signal?.aborted).toBe(true);
    await expect(stream.next()).rejects.toThrow('connection closed');
  } finally {
    await client.close();
    await stream.return(undefined);
    await serving;
  }
});

test('returning early cancels the provider, drains in-flight chunks and leaves the connection usable', async () => {
  let cancelled = (): void => {};
  const cancelledAtProvider = new Promise<void>(resolve => {
    cancelled = resolve;
  });
  await withProvider(
    fixtureProvider({
      async *sendQuery(prompt, _cwd, _resume, options) {
        if (prompt !== 'early-return') {
          yield* chunks;
          return;
        }
        const signal = options?.abortSignal;
        if (!signal) throw new Error('Missing abort signal');
        yield { type: 'state_update', state: 'running' };
        await new Promise<void>(resolve => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true }
          );
        });
        cancelled();
        yield { type: 'agent_message_chunk', text: 'Already in flight when cancelled' };
      },
    }),
    async client => {
      const stream = client.sendQuery('early-return', '/');
      expect((await stream.next()).value).toEqual({ type: 'state_update', state: 'running' });
      await stream.return(undefined);
      await cancelledAtProvider;
      expect(await collect(client.sendQuery('next-turn', '/'))).toEqual(chunks);
    }
  );
});

test('concurrent sessions route their chunks and cancellations independently', async () => {
  await withProvider(
    fixtureProvider({
      async *sendQuery(prompt, _cwd, _resume, options) {
        const signal = options?.abortSignal;
        if (!signal) throw new Error('Missing abort signal');
        yield { type: 'agent_message_chunk', text: prompt };
        if (prompt === 'cancel-me') {
          await new Promise<void>(resolve => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true }
            );
          });
          return;
        }
        yield { type: 'result', text: prompt, sessionId: `native-${prompt}` };
        yield { type: 'settled' };
      },
    }),
    async client => {
      const abort = new AbortController();
      const cancelled = client.sendQuery('cancel-me', '/', undefined, {
        abortSignal: abort.signal,
      });
      expect((await cancelled.next()).value).toEqual({
        type: 'agent_message_chunk',
        text: 'cancel-me',
      });
      const completed = collect(client.sendQuery('complete-me', '/'));
      abort.abort();
      expect(await cancelled.next()).toEqual({ done: true, value: undefined });
      expect(await completed).toEqual([
        { type: 'agent_message_chunk', text: 'complete-me' },
        { type: 'result', text: 'complete-me', sessionId: 'native-complete-me' },
        { type: 'settled' },
      ]);
    }
  );
});

test('aborting a credential check fails only that check and leaves other turns running', async () => {
  let release = (): void => {};
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  await withProvider(
    fixtureProvider({
      checkCredential: request =>
        new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('check aborted')), {
            once: true,
          });
        }),
      async *sendQuery() {
        yield { type: 'state_update', state: 'running' };
        await released;
        yield { type: 'result', text: 'done' };
        yield { type: 'settled' };
      },
    }),
    async client => {
      const turn = client.sendQuery('turn', '/');
      expect((await turn.next()).value).toEqual({ type: 'state_update', state: 'running' });
      const abort = new AbortController();
      const check = client.checkCredential({ env: {}, signal: abort.signal });
      abort.abort(new Error('check timed out'));
      await expect(check).rejects.toThrow('check timed out');
      release();
      expect(await collect(turn)).toEqual([{ type: 'result', text: 'done' }, { type: 'settled' }]);
      await expect(client.resolveCredentialModel({ cwd: '/' })).resolves.toBe('credential-model');
    }
  );
});

test('optional undefined config fields are omitted before wire validation', async () => {
  await withProvider(fixtureProvider(), async client => {
    expect(
      await collect(
        client.sendQuery('turn', '/workspace', undefined, {
          nodeConfig: { skills: undefined, effort: undefined },
          assistantConfig: { model: undefined, nested: { unset: undefined, enabled: true } },
        })
      )
    ).toEqual(chunks);
  });
});

test('config normalization still refuses values that cannot cross the JSON wire', async () => {
  await withProvider(fixtureProvider(), async client => {
    for (const value of [new Date(), () => undefined]) {
      await expect(
        collect(
          client.sendQuery('turn', '/workspace', undefined, {
            assistantConfig: { invalid: value },
          })
        )
      ).rejects.toThrow();
    }
  });
});

test('tool callbacks reject unknown names and sessions, cancellation and settlement', async () => {
  const pair = streamPair();
  const rpc = new PluginRpc(pair.provider);
  async function rejected(call: Promise<unknown>, message: string): Promise<void> {
    let failure: unknown;
    try {
      await call;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error('callback unexpectedly succeeded');
    expect(failure.message).toContain(message);
  }
  rpc.handle('initialize', () => ({
    protocolVersion: 1,
    agentCapabilities: { _meta: { archon: descriptor } },
    authMethods: [],
  }));
  let next = 0;
  rpc.handle('session/new', () => ({ sessionId: String(next++) }));
  let calls = 0;
  rpc.handle('session/prompt', async () => {
    const call = (sessionId: string, name = 'host') =>
      rpc.request('_archon/tool_call', { sessionId, name, input: { action: 'inspect' } });
    await rejected(call('unknown'), 'inactive session');
    await rejected(call('0', 'unknown'), 'unknown tool');
    for (const input of [
      { action: 'wrong' },
      {},
      { action: true },
      { action: 'inspect', extra: 'value' },
    ]) {
      await rejected(
        rpc.request('_archon/tool_call', { sessionId: '0', name: 'host', input }),
        'invalid tool input'
      );
    }
    expect(calls).toBe(0);
    expect(await call('0')).toEqual({ text: 'host-result' });
    await rpc.notify('_archon/chunk', { sessionId: '0', chunk: { type: 'settled' } });
    await rejected(call('0'), 'inactive session');
    return { stopReason: 'end_turn' };
  });
  const client = await connectProvider(pair.host);
  try {
    expect(
      await collect(
        client.sendQuery('turn', '/', undefined, {
          nativeTools: [
            {
              name: 'host',
              description: 'Host tool',
              inputSchema: {
                properties: { action: { kind: 'enum', values: ['inspect'] } },
                required: ['action'],
              },
              handler: async () => {
                calls++;
                return 'host-result';
              },
            },
          ],
        })
      )
    ).toEqual([{ type: 'settled' }]);
    expect(calls).toBe(1);
    await expect(
      rpc.request('_archon/tool_call', { sessionId: '0', name: 'host', input: {} })
    ).rejects.toThrow('inactive session');
    const abort = new AbortController();
    rpc.handle('session/prompt', async () => {
      const cancelled = new Promise<void>(resolve => rpc.on('session/cancel', () => resolve()));
      await rpc.notify('_archon/chunk', {
        sessionId: '1',
        chunk: { type: 'state_update', state: 'running' },
      });
      await cancelled;
      await rejected(
        rpc.request('_archon/tool_call', { sessionId: '1', name: 'host', input: {} }),
        'inactive session'
      );
      return { stopReason: 'cancelled' };
    });
    const turn = client.sendQuery('cancel', '/', undefined, {
      abortSignal: abort.signal,
      nativeTools: [
        {
          name: 'host',
          description: 'Host tool',
          inputSchema: { properties: {}, required: [] },
          handler: async () => {
            calls++;
            return 'unexpected';
          },
        },
      ],
    });
    await turn.next();
    abort.abort();
    expect((await turn.next()).done).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await client.close();
    await rpc.done;
    await rpc.close();
  }
});

test('concurrent native tools remain scoped to their owning session', async () => {
  await withProvider(
    fixtureProvider({
      async *sendQuery(prompt, _cwd, _resume, options) {
        const tool = options?.nativeTools?.[0];
        if (!tool) throw new Error('missing tool');
        yield { type: 'result', text: await tool.handler({ prompt }) };
        yield { type: 'settled' };
      },
    }),
    async client => {
      const turn = (name: string) =>
        collect(
          client.sendQuery(name, '/', undefined, {
            nativeTools: [
              {
                name: 'host',
                description: 'Host tool',
                inputSchema: { properties: { prompt: { kind: 'string' } }, required: ['prompt'] },
                handler: async input => {
                  expect(input).toEqual({ prompt: name });
                  return name;
                },
              },
            ],
          })
        );
      expect(await Promise.all([turn('one'), turn('two')])).toEqual([
        [{ type: 'result', text: 'one' }, { type: 'settled' }],
        [{ type: 'result', text: 'two' }, { type: 'settled' }],
      ]);
    }
  );
});

test('host env stays off the wire while container env travels as request data', async () => {
  const requests: unknown[] = [];
  await withProvider(
    fixtureProvider(),
    async client => {
      await collect(client.sendQuery('host', '/', undefined, { env: { KEY: 'host-secret' } }));
      await collect(
        client.sendQuery('container', '/', undefined, {
          execContext: { kind: 'container', containerId: 'test' },
          env: { KEY: 'container-secret' },
        })
      );
    },
    (side, bytes) => {
      const message = rpcMessageSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
      if (side === 'host' && 'method' in message && message.method === 'session/new')
        requests.push(message.params);
    }
  );
  expect(JSON.stringify(requests[0])).not.toContain('host-secret');
  expect(requests[1]).toMatchObject({
    _meta: { archon: { request: { env: { KEY: 'container-secret' } } } },
  });
});

test('information hooks return all diagnostic states and optional model labels', async () => {
  const checks = (['ok', 'warn', 'fail', 'skip'] as const).map(status => ({
    id: status,
    label: status,
    status,
    message: 'Provider information',
  }));
  await withProvider(
    fixtureProvider({
      async diagnose(request) {
        expect(request.assistantConfig).toEqual({ nested: { enabled: true } });
        return { checks };
      },
      async listModels({ env, signal, ...request }) {
        expect(request).toEqual({
          scope: 'user',
          assistantConfig: { nested: { enabled: true } },
          userCredentialEnvKeys: ['USER_KEY'],
          userCredentials: [{ vendor: 'openai', kind: 'api_key', key: 'user-key' }],
        });
        // A host request's env is the serving process's own, never request data.
        expect(env.USER_KEY).toBeUndefined();
        expect(signal).toBeInstanceOf(AbortSignal);
        return {
          state: 'models',
          models: [
            { id: 'one', label: 'One', reasoningLevels: ['low', 'high'] },
            { id: 'two', label: 'Two' },
          ],
        };
      },
    }),
    async client => {
      expect(
        await client.diagnose({
          signal: new AbortController().signal,
          assistantConfig: { nested: { enabled: true, unset: undefined } },
        })
      ).toEqual({ checks });
      expect(
        await client.listModels({
          scope: 'user',
          assistantConfig: { nested: { enabled: true, unset: undefined } },
          env: { USER_KEY: 'user-secret' },
          userCredentialEnvKeys: ['USER_KEY'],
          userCredentials: [{ vendor: 'openai', kind: 'api_key', key: 'user-key' }],
          signal: new AbortController().signal,
        })
      ).toEqual({
        state: 'models',
        models: [
          { id: 'one', label: 'One', reasoningLevels: ['low', 'high'] },
          { id: 'two', label: 'Two' },
        ],
      });
    }
  );
});

test('every model catalog answer crosses the wire, and a not_connected answer carries no models', async () => {
  const answers = [
    { state: 'not_connected', models: [{ id: 'leaked', label: 'Leaked' }] },
    { state: 'unsupported' },
    { state: 'failed', reason: 'lookup failed' },
  ];
  let next = 0;
  await withProvider(
    fixtureProvider({
      // A plugin built against the contract cannot write the first answer; one that sends
      // it anyway has its models dropped by the host's parse.
      listModels: async () => answers[next++] as Awaited<ReturnType<IAgentProvider['listModels']>>,
    }),
    async client => {
      const list = () =>
        client.listModels({ scope: 'install', env: {}, signal: new AbortController().signal });
      expect(await list()).toEqual({ state: 'not_connected' });
      expect(await list()).toEqual({ state: 'unsupported' });
      expect(await list()).toEqual({ state: 'failed', reason: 'lookup failed' });
    }
  );
});

test('an absent diagnose hook reports unsupported rather than a successful empty result', async () => {
  await withProvider(fixtureProvider(), async client => {
    try {
      await client.diagnose({ signal: new AbortController().signal });
      throw new Error('accepted absent hook');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginRemoteError);
      if (error instanceof PluginRemoteError) expect(error.code).toBe(-32601);
    }
    expect(await collect(client.sendQuery('turn', '/'))).toEqual(chunks);
  });
});

test('client rejects malformed successful information responses from an independent peer', async () => {
  const pair = streamPair();
  const peer = new PluginRpc(pair.provider);
  peer.handle('initialize', () => ({
    protocolVersion: 1,
    agentCapabilities: { _meta: { archon: descriptor } },
    authMethods: [],
  }));
  peer.handle('_archon/diagnose', () => ({
    checks: [{ id: 'bad', status: 'ok', message: 'Info' }],
  }));
  // A list without its `state` is the shape before the result became a union.
  peer.handle('_archon/list_models', () => ({ models: [{ id: 'model', label: 'Model' }] }));
  const client = await connectProvider(pair.host);
  try {
    for (const [call, field] of [
      [() => client.diagnose({ signal: new AbortController().signal }), 'label'],
      [
        () =>
          client.listModels({ scope: 'install', env: {}, signal: new AbortController().signal }),
        'state',
      ],
    ] as const) {
      try {
        await call();
        throw new Error('accepted malformed information response');
      } catch (error) {
        expect(error).toBeInstanceOf(PluginProtocolError);
        if (error instanceof PluginProtocolError) {
          expect(error.plugin).toBe(descriptor.id);
          expect(error.message).toContain('invalid payload');
          expect(error.message).toContain(field);
        }
      }
    }
  } finally {
    await client.close();
    await peer.close();
  }
});

test('an in-flight model list abort leaves the shared connection usable after a late reply', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();
  let requestId: string | number | undefined;
  await withProvider(
    fixtureProvider({
      async listModels() {
        started.resolve();
        await release.promise;
        return { state: 'models', models: [{ id: 'late-model', label: 'Late model' }] };
      },
    }),
    async client => {
      const abort = new AbortController();
      const pending = client.listModels({ scope: 'install', env: {}, signal: abort.signal });
      await started.promise;
      abort.abort(new Error('catalog cancelled'));
      try {
        const outcome = await Promise.race([
          pending.then(
            () => 'models returned',
            (error: unknown) => error
          ),
          client.resolveCredentialModel({ cwd: '/' }).then(() => 'next RPC finished'),
        ]);
        expect(outcome).toEqual(new Error('catalog cancelled'));
      } finally {
        release.resolve();
      }
      await replied.promise;
      expect(await client.resolveCredentialModel({ cwd: '/' })).toBe('credential-model');
      expect(await collect(client.sendQuery('turn', '/'))).toEqual(chunks);
    },
    (side, bytes) => {
      const message = rpcMessageSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
      if (
        side === 'host' &&
        'method' in message &&
        'id' in message &&
        message.method === '_archon/list_models'
      )
        requestId = message.id;
      if (side === 'provider' && 'result' in message && message.id === requestId) replied.resolve();
    }
  );
});

test('a diagnostic caller can cancel while the shared connection remains usable', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await withProvider(
    fixtureProvider({
      async diagnose(request) {
        expect(request.signal).toBeInstanceOf(AbortSignal);
        started.resolve();
        await release.promise;
        return { checks: [] };
      },
    }),
    async client => {
      const abort = new AbortController();
      const pending = client.diagnose({ signal: abort.signal });
      await started.promise;
      abort.abort(new Error('diagnostic deadline'));
      try {
        await expect(pending).rejects.toThrow('diagnostic deadline');
        expect(await client.resolveCredentialModel({ cwd: '/' })).toBe('credential-model');
      } finally {
        release.resolve();
      }
    }
  );
});

test('container credential checks preserve the execution environment and context', async () => {
  const provider = fixtureProvider({
    checkCredential: async request => {
      expect(request.env).toEqual({ KEY: 'container-key' });
      expect(request.execContext).toEqual({
        kind: 'container',
        containerId: 'runner',
        execUser: 'worker',
      });
      expect(request.cwd).toBe('/runner');
      return { state: 'usable', source: 'native' };
    },
  });
  await withProvider(provider, async client => {
    expect(
      await client.checkCredential({
        env: { KEY: 'container-key' },
        signal: new AbortController().signal,
        execContext: { kind: 'container', containerId: 'runner', execUser: 'worker' },
        cwd: '/runner',
      })
    ).toEqual({ state: 'usable', source: 'native' });
  });
});
