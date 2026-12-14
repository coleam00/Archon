import {
  type FakeEvent,
  mockPrompt,
  createMockSessionResult,
  mockCreateAgentSession,
  type MockModelRuntime,
  mockModelRuntimeCreate,
  mockCatalog,
  runtimeOverrides,
  mockCatalogError,
  mockRefreshErrors,
  mockStoredCredentialAccepted,
  createMockModel,
  mockSessionList,
  mockDefineTool,
  consume,
  resetScript,
  readEnv,
  scriptedAgentEnd,
} from './provider-test-fixture';
import type { Api, Model } from '@earendil-works/pi-ai';
import { overStreams } from '../../test/plugin';
import { createProvider, descriptor } from './index';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, mock, test } from 'bun:test';
import { PiProvider } from './provider';
import { PI_CAPABILITIES } from './capabilities';
import { runProviderConformance } from '@archon/provider-contract/conformance';
describe('PiProvider contract', () => {
  test('getCapabilities matches PI_CAPABILITIES constant', () => {
    const caps = new PiProvider().getCapabilities();
    expect(caps).toEqual(PI_CAPABILITIES);
    expect(caps).toMatchObject({
      effortControl: true,
      toolRestrictions: true,
      skills: true,
      sessionResume: true,
      envInjection: true,
      structuredOutput: 'best-effort',
      mcp: false,
      hooks: false,
    });
  });

  test('sendQuery installs PI_PACKAGE_DIR shim before Pi SDK loads', async () => {
    // Runtime-safety regression: Pi's config.js reads `getPackageJsonPath()` at
    // its module init, which resolves to a non-existent path inside compiled
    // archon binaries. The shim writes a stub package.json to tmpdir and sets
    // PI_PACKAGE_DIR so Pi's short-circuit kicks in. Must run BEFORE the
    // dynamic imports in sendQuery — we verify by calling the fast-fail "no
    // model" path (which returns before any Pi SDK logic executes) and
    // asserting the env var was set regardless.
    delete process.env.PI_PACKAGE_DIR;
    expect(process.env.PI_PACKAGE_DIR).toBeUndefined();
    await consume(new PiProvider().sendQuery('hi', '/tmp'));
    expect(readEnv('PI_PACKAGE_DIR')).toBeDefined();
    expect(readEnv('PI_PACKAGE_DIR')).toContain('archon-pi-shim');

    // Stub contents are load-bearing: Pi reads `version` to populate its
    // user-agent and `piConfig` (even when empty) to opt into the defaults
    // path instead of erroring on missing config. Asserting on shape so a
    // regression here surfaces in the test suite, not in a Pi runtime crash.
    const shimDir = readEnv('PI_PACKAGE_DIR');
    expect(shimDir).toBe(join(tmpdir(), 'archon-pi-shim'));
    const stub = JSON.parse(readFileSync(join(shimDir!, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      piConfig: Record<string, unknown>;
    };
    expect(stub.name).toBe('archon-pi-shim');
    expect(stub.version).toBe('0.0.0');
    expect(stub.piConfig).toEqual({});
  });

  test.each([false, true])('conforms to the provider contract (streams: %s)', async remote => {
    const client = remote ? overStreams(createProvider, descriptor) : createProvider();
    process.env.GEMINI_API_KEY = 'sk-test';
    const erroredAgentEnd = (): FakeEvent[] => {
      const events = scriptedAgentEnd();
      const end = events[0] as { messages: Record<string, unknown>[] };
      end.messages[0].stopReason = 'error';
      end.messages[0].errorMessage = '429 Too Many Requests: rate limit exceeded';
      return events;
    };
    // Pi aborts mid-tool: `bash` started and never ended before the agent loop stopped.
    const interruptedToolTurn = (): FakeEvent[] => {
      const [agentEnd] = scriptedAgentEnd();
      if (agentEnd.type !== 'agent_end') throw new Error('scriptedAgentEnd changed shape');
      return [
        {
          type: 'tool_execution_start',
          toolCallId: 'read-1',
          toolName: 'read',
          args: { path: '/x' },
        },
        {
          type: 'tool_execution_end',
          toolCallId: 'read-1',
          toolName: 'read',
          result: 'contents',
          isError: false,
        },
        {
          type: 'tool_execution_start',
          toolCallId: 'bash-1',
          toolName: 'bash',
          args: { command: 'sleep 60' },
        },
        {
          ...agentEnd,
          messages: agentEnd.messages.map(m => ({ ...m, stopReason: 'aborted' }) as typeof m),
        },
      ];
    };
    const violations = await runProviderConformance({
      capabilities: client.getCapabilities(),
      turns: [
        {
          name: 'completed prompt',
          run: () => {
            resetScript(scriptedAgentEnd());
            return client.sendQuery('hi', '/tmp', undefined, {
              model: 'google/gemini-2.5-pro',
            });
          },
        },
      ],
      forkTurn: {
        name: 'forked session',
        source: 'source-id',
        run: () => {
          mockSessionList.mockImplementationOnce(async () => [
            { id: 'source-id', path: '/sessions/source-id.jsonl', cwd: '/tmp' },
          ]);
          resetScript(scriptedAgentEnd());
          return client.sendQuery('hi', '/tmp', 'source-id', {
            model: 'google/gemini-2.5-pro',
            forkSession: true,
          });
        },
      },
      toolTurn: {
        name: 'interrupted tool turn',
        run: () => {
          resetScript(interruptedToolTurn());
          return client.sendQuery('hi', '/tmp', undefined, {
            model: 'google/gemini-2.5-pro',
          });
        },
      },
      failureCases: [
        {
          // The status is the one structured signal Pi's message carries, so the class comes
          // from it; the vendor's words ride along as evidence.
          name: 'errored turn',
          expected: 'rate_limited',
          evidence: '429 Too Many Requests',
          run: () => {
            resetScript(erroredAgentEnd());
            return client.sendQuery('hi', '/tmp', undefined, {
              model: 'google/gemini-2.5-pro',
            });
          },
        },
        {
          name: 'rejected prompt',
          expected: 'unknown',
          evidence: 'pi backend exploded',
          run: () => {
            mockPrompt.mockImplementationOnce(async () => {
              throw new Error('pi backend exploded');
            });
            return client.sendQuery('hi', '/tmp', undefined, {
              model: 'google/gemini-2.5-pro',
            });
          },
        },
        {
          name: 'no model configured',
          expected: 'misconfigured',
          evidence: 'Pi provider requires a model',
          run: () => {
            delete process.env.GEMINI_API_KEY;
            return client.sendQuery('hi', '/tmp');
          },
        },
      ],
    });
    expect(violations).toEqual([]);
  });

  test('Pi native tools execute host callbacks and carry identical chunks over streams', async () => {
    process.env.GEMINI_API_KEY = 'fixture-key';
    const handler = mock(
      async (input: Record<string, unknown>, _call?: { providerCallId: string }) =>
        JSON.stringify(input)
    );
    const chunks: unknown[][] = [];
    try {
      for (const provider of [createProvider(), overStreams(createProvider, descriptor)]) {
        resetScript(scriptedAgentEnd());
        let toolResult: unknown;
        mockCreateAgentSession.mockImplementationOnce(async options => {
          const native = options?.customTools?.find(tool => tool.name === 'sample_tool');
          expect(native).toBeDefined();
          const defined = mockDefineTool.mock.calls.at(-1)![0];
          expect(defined.name).toBe(native!.name);
          toolResult = await defined.execute('native-call', { action: 'inspect' });
          return createMockSessionResult();
        });
        chunks.push(
          await Array.fromAsync(
            provider.sendQuery('inspect', '/tmp', undefined, {
              model: 'google/gemini-2.5-pro',
              nativeTools: [
                {
                  name: 'sample_tool',
                  description: 'Inspect a run',
                  inputSchema: { properties: { action: { kind: 'string' } }, required: ['action'] },
                  handler,
                },
              ],
            })
          )
        );
        expect(toolResult).toMatchObject({
          content: [{ type: 'text', text: '{"action":"inspect"}' }],
        });
      }
      expect(chunks[1]).toEqual(chunks[0]);
      expect(handler).toHaveBeenCalledTimes(2);
      // The provider's call id reaches the host handler in process and across the plugin wire.
      expect(handler.mock.calls.map(([, call]) => call)).toEqual([
        { providerCallId: 'native-call' },
        { providerCallId: 'native-call' },
      ]);
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
  });

  test.each(['direct', 'transport'] as const)(
    'Pi %s model listing stops when the caller cancels',
    async mode => {
      const started = Promise.withResolvers<AbortSignal>();
      const runtimeCancelled = Promise.withResolvers<void>();
      mockModelRuntimeCreate.mockImplementationOnce(async options => {
        const signal = options?.signal;
        if (!signal) throw new Error('catalog signal missing');
        started.resolve(signal);
        return await new Promise<MockModelRuntime>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              runtimeCancelled.resolve();
              reject(signal.reason);
            },
            { once: true }
          );
        });
      });
      const abort = new AbortController();
      const request = { scope: 'install' as const, env: {}, signal: abort.signal };
      if (mode === 'direct') {
        const pending = createProvider().listModels(request);
        expect(await started.promise).toBe(abort.signal);
        abort.abort(new Error('catalog deadline'));
        expect(await pending).toEqual({ state: 'failed', reason: 'catalog deadline' });
      } else {
        const pending = overStreams(createProvider, descriptor).listModels(request);
        await started.promise;
        abort.abort(new Error('catalog deadline'));
        await expect(pending).rejects.toThrow('catalog deadline');
      }
      await runtimeCancelled.promise;
      expect(mockModelRuntimeCreate).toHaveBeenCalledTimes(1);
    }
  );

  test('Pi information hooks preserve backend status and model lists over streams', async () => {
    process.env.GEMINI_API_KEY = 'p4-backend-secret';
    const request = {
      signal: new AbortController().signal,
      assistantConfig: { model: 'google/gemini-2.5-pro' },
    };
    const direct = createProvider();
    const remote = overStreams(createProvider, descriptor);
    const diagnostics = await direct.diagnose(request);
    expect(diagnostics.checks.map(check => check.status)).toEqual(['ok', 'ok']);
    expect(await remote.diagnose!(request)).toEqual(diagnostics);
    expect(JSON.stringify(diagnostics)).not.toContain('p4-backend-secret');
    const listing = { ...request, scope: 'install' as const, env: {} };
    const models = {
      state: 'models' as const,
      models: [{ id: 'google/gemini-2.5-pro', label: 'google/gemini-2.5-pro' }],
    };
    expect(await direct.listModels(listing)).toEqual(models);
    expect(await remote.listModels(listing)).toEqual(models);
  });

  test('Pi install listing with no backend login answers not_connected', async () => {
    expect(
      await createProvider().listModels({
        scope: 'install',
        env: {},
        signal: new AbortController().signal,
      })
    ).toEqual({ state: 'not_connected' });
  });

  test('a Pi catalog that did not load is failed with its reason, not not_connected', async () => {
    mockCatalogError.mockImplementationOnce(() => 'Failed to parse models.json');
    expect(
      await createProvider().listModels({
        scope: 'install',
        env: {},
        signal: new AbortController().signal,
      })
    ).toEqual({ state: 'failed', reason: 'Failed to parse models.json' });
  });

  /** Runs `body` with the mock runtimes reporting `models` as Pi's catalog. */
  async function withCatalog<T>(models: Model<Api>[], body: () => Promise<T>): Promise<T> {
    mockCatalog.mockImplementation(() => models);
    try {
      return await body();
    } finally {
      mockCatalog.mockImplementation(() => [createMockModel('google', 'gemini-2.5-pro')]);
    }
  }

  test('Pi user listing offers only what Pi accepts for the delivered backends, with their thinking levels', async () => {
    // Pi's default saved catalog is the install's models-store.json. It holds a model only the
    // install's own OpenRouter account sees, and a runtime reads it unless given another store.
    const installOnly = createMockModel('openrouter', 'acme/install-account-only');
    const installSavedCatalog = {
      read: async (backend: string) =>
        backend === 'openrouter' ? { models: [installOnly] } : undefined,
    };
    const fixtureCreate = mockModelRuntimeCreate.getMockImplementation();
    if (!fixtureCreate) throw new Error('the fixture runtime has no implementation');
    mockModelRuntimeCreate.mockImplementation(async options => {
      const runtime = await fixtureCreate(options);
      const saved = await (options?.modelsStore ?? installSavedCatalog).read('openrouter');
      const savedIds = new Set(saved?.models.map(model => model.id));
      const savedModels = [installOnly].filter(model => savedIds.has(model.id));
      return {
        ...runtime,
        getModels: (backend?: string) => [
          ...runtime.getModels(backend),
          ...savedModels.filter(model => backend === undefined || model.provider === backend),
        ],
        // A saved model is available when Pi accepts its backend's credential.
        getAvailable: async (...args: Parameters<MockModelRuntime['getAvailable']>) => {
          const available = await runtime.getAvailable(...args);
          return available.some(model => model.provider === 'openrouter')
            ? [...available, ...savedModels]
            : available;
        },
      };
    });
    // Pi counts the host's own Gemini and OpenRouter keys as available; they must not reach the
    // user's list.
    runtimeOverrides.google = 'host-backend-secret';
    runtimeOverrides.openrouter = 'host-openrouter-secret';
    const signal = new AbortController().signal;
    try {
      const [install, personal] = await withCatalog(
        [
          createMockModel('google', 'gemini-2.5-pro'),
          { ...createMockModel('openai', 'gpt-5'), reasoning: true },
          createMockModel('openrouter', 'qwen/qwen3-coder'),
        ],
        async () => [
          await createProvider().listModels({ scope: 'install', env: {}, signal }),
          await createProvider().listModels({
            scope: 'user',
            env: {},
            userCredentials: [
              { vendor: 'openai', kind: 'api_key', key: 'sk-user-key' },
              { vendor: 'openrouter', kind: 'api_key', key: 'sk-or-user-key' },
            ],
            signal,
          }),
        ]
      );
      // The install lists its own saved OpenRouter model; the user's list never does.
      const ids = (catalog: typeof install): string[] =>
        catalog.state === 'models' ? catalog.models.map(model => model.id) : [];
      expect(ids(install)).toContain('openrouter/acme/install-account-only');
      expect(ids(personal)).not.toContain('openrouter/acme/install-account-only');
      expect(personal).toEqual({
        state: 'models',
        models: [
          {
            id: 'openai/gpt-5',
            label: 'openai/gpt-5',
            reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high'],
          },
          { id: 'openrouter/qwen/qwen3-coder', label: 'openrouter/qwen/qwen3-coder' },
        ],
      });
      // OpenAI is available only through the delivered key in the runtime's credential store.
      const options = mockModelRuntimeCreate.mock.calls.at(-1)?.[0];
      expect(await options?.credentials?.read('openai')).toEqual({
        type: 'api_key',
        key: 'sk-user-key',
      });
    } finally {
      mockModelRuntimeCreate.mockImplementation(fixtureCreate);
    }
  });

  test('a Pi saved catalog that did not load is failed with its reason', async () => {
    mockRefreshErrors.mockImplementationOnce(
      () =>
        new Map([
          ['openrouter', new Error('Invalid model catalog for provider "openrouter"')],
          ['groq', new Error('JSON Parse error')],
          ['google', new Error('JSON Parse error')],
        ])
    );
    expect(
      await createProvider().listModels({
        scope: 'install',
        env: {},
        signal: new AbortController().signal,
      })
    ).toEqual({
      state: 'failed',
      reason:
        'Pi could not load its saved model catalog: openrouter: Invalid model catalog for provider "openrouter"; JSON Parse error (2 providers)',
    });
  });

  test('a delivered credential Pi does not accept is failed, never an empty list', async () => {
    mockStoredCredentialAccepted.mockImplementation(() => false);
    const catalog = await withCatalog([createMockModel('anthropic', 'claude-opus')], () =>
      createProvider().listModels({
        scope: 'user',
        env: {},
        userCredentials: [{ vendor: 'anthropic', kind: 'api_key', key: 'sk-rejected-key' }],
        signal: new AbortController().signal,
      })
    ).finally(() => mockStoredCredentialAccepted.mockImplementation(() => true));
    expect(catalog).toEqual({
      state: 'failed',
      reason: 'Pi does not accept the connected credential for anthropic.',
    });
  });

  test('Pi user listing with no delivered credential answers not_connected', async () => {
    expect(
      await createProvider().listModels({
        scope: 'user',
        env: {},
        signal: new AbortController().signal,
      })
    ).toEqual({ state: 'not_connected' });
    expect(mockModelRuntimeCreate).not.toHaveBeenCalled();
  });

  test('a Pi runtime error answers failed without the credential, never an empty list', async () => {
    mockModelRuntimeCreate.mockImplementationOnce(async () => {
      throw new Error('auth.json unreadable near sk-user-key');
    });
    expect(
      await createProvider().listModels({
        scope: 'user',
        env: {},
        userCredentials: [{ vendor: 'openai', kind: 'api_key', key: 'sk-user-key' }],
        signal: new AbortController().signal,
      })
    ).toEqual({ state: 'failed', reason: 'auth.json unreadable near [REDACTED]' });
  });

  test('Pi diagnostics check the model the host resolved when the config names none', async () => {
    process.env.GEMINI_API_KEY = 'p4-backend-secret';
    const request = { signal: new AbortController().signal, model: 'google/gemini-2.5-pro' };
    const diagnostics = await createProvider().diagnose(request);
    expect(diagnostics.checks.map(check => check.status)).toEqual(['ok', 'ok']);
    expect(await overStreams(createProvider, descriptor).diagnose!(request)).toEqual(diagnostics);
  });

  test('Pi diagnostics fail for a model whose backend has no credential, as run preflight refuses it', async () => {
    process.env.GEMINI_API_KEY = 'p4-backend-secret';
    const signal = new AbortController().signal;
    const credentials = async (model: string) =>
      (await createProvider().diagnose({ signal, model })).checks.find(
        check => check.id === 'pi-credentials'
      );
    expect((await credentials('google/gemini-2.5-pro'))?.status).toBe('ok');
    const missing = await credentials('anthropic/claude-sonnet-4-5');
    expect(missing?.status).toBe('fail');
    expect(missing?.message).toContain('not_connected');
    expect(missing?.remedy).toBeDefined();
  });

  test('Pi diagnostics fail with a remedy when no model resolves anywhere', async () => {
    const { checks } = await createProvider().diagnose({ signal: new AbortController().signal });
    const credentials = checks.find(check => check.id === 'pi-credentials');
    expect(credentials?.status).toBe('fail');
    expect(credentials?.remedy).toBeDefined();
  });
});
