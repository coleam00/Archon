import { spyOn } from 'bun:test';
import Ajv from 'ajv';
import * as binaryResolver from './binary-resolver';
import { overStreams } from '../test/plugin';
import { createProvider, descriptor } from './index';
import { describe, test, expect, mock, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { existsSync, realpathSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { isAbsolute, join, relative } from 'path';
import type { NativeTool, MessageChunk, ResultChunk, SendQueryOptions } from '../types';
import { createMockLogger } from '../test/mocks/logger';

const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  BUNDLED_IS_BINARY: false,
  BUNDLED_VERSION: 'test',
  getArchonHome: () => '/tmp/archon-home-unused',
}));

import {
  TOOL_OUTPUT_MAX_CHARS,
  awaitingTurnSettlement,
  createTurnMessageQueue,
  TURN_MESSAGE_REFUSED_WARNING_CODE,
  type ProviderFailureClass,
} from '@archon/provider-contract';
import {
  checkFailureClasses,
  checkEventVocabulary,
  runProviderConformance,
  type ProviderBackgroundCase,
} from '@archon/provider-contract/conformance';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  THREAD_ID,
  TURN_ID,
  agentMessage,
  command,
  createFakeAppServer,
  errorNotification,
  fileChange,
  itemCompleted,
  itemStarted,
  mcpToolCall,
  plan,
  rateLimits,
  reasoning,
  subAgentActivity,
  tokenUsage,
  turnCompleted,
  turnError,
  webSearch,
  type FakeTurnScript,
} from '../test/codex-app-server-fake';
import { CodexProvider } from './provider';
import { steered } from './turn-messages';
import * as pluginProcess from '@archon/paths/plugin-process';
import { TOOL_FREE_THREAD_CONFIG } from './turn-params';
import type { CodexErrorInfo } from './protocol/v2/CodexErrorInfo';
import type { ServerNotification } from './protocol/ServerNotification';
import type { ThreadItem } from './protocol/v2/ThreadItem';

const trackTempRoot = trackTempRoots();

/** A provider on a fake app-server that plays `script` for every turn. */
function providerWith(script: FakeTurnScript | (() => FakeTurnScript) = {}): {
  provider: CodexProvider;
  server: ReturnType<typeof createFakeAppServer>;
} {
  const server = createFakeAppServer(typeof script === 'function' ? script : () => script);
  return { provider: createProvider(server), server };
}

async function run(
  provider: CodexProvider,
  options?: SendQueryOptions,
  resumeSessionId?: string,
  prompt = 'test prompt'
): Promise<MessageChunk[]> {
  const chunks: MessageChunk[] = [];
  for await (const chunk of provider.sendQuery(prompt, '/workspace', resumeSessionId, options)) {
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * The chunks between the opening `session` and `settled`, which have their own checks. A
 * turn that fails before it settles keeps its whole stream.
 */
async function streamOf(
  script: FakeTurnScript,
  options?: SendQueryOptions
): Promise<MessageChunk[]> {
  const chunks = await run(providerWith(script).provider, options);
  if (script.exitCode !== undefined || script.startupFailure || script.spawnError) {
    expect(chunks.some(chunk => chunk.type === 'settled')).toBe(false);
    return chunks;
  }
  expect(chunks[0]).toEqual({ type: 'session', sessionId: THREAD_ID });
  expect(chunks.at(-1)).toEqual({ type: 'settled' });
  return chunks.slice(1, -1);
}

type CollabItem = Extract<ThreadItem, { type: 'collabAgentToolCall' }>;

/** Codex's v1 `spawn_agent` item: `receiverThreadIds` names the new thread once it completes. */
function collabSpawn(status: CollabItem['status'], receiverThreadIds: string[] = []): CollabItem {
  return {
    type: 'collabAgentToolCall',
    id: 'spawn-1',
    tool: 'spawnAgent',
    status,
    senderThreadId: THREAD_ID,
    receiverThreadIds,
    prompt: null,
    model: null,
    reasoningEffort: null,
    agentsStates: {},
  };
}

function resultOf(chunks: MessageChunk[]): Extract<MessageChunk, { type: 'result' }> {
  const results = chunks.filter(
    (c): c is Extract<MessageChunk, { type: 'result' }> => c.type === 'result'
  );
  expect(results).toHaveLength(1);
  return results[0];
}

function paramsOf(
  server: ReturnType<typeof createFakeAppServer>,
  method: string
): Record<string, unknown> | undefined {
  return server.processes.at(-1)?.requests.find(r => r.method === method)?.params;
}

async function fakeBinary(): Promise<string> {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-bin-')));
  const path = join(dir, 'codex');
  await writeFile(path, '');
  return path;
}

// Notification ordering and item shapes from the 0.160.0 #3728 probe, with fixture IDs.
function backgroundCase(agent: boolean, remote = false): ProviderBackgroundCase {
  const bg = {
    ...command('exec-1', 'sleep 20'),
    source: 'unifiedExecStartup' as const,
    processId: '94316',
  };
  const taskId = agent ? 'agent:child-thread' : `command:${THREAD_ID}:exec-1`;
  const runtime = new Map<string, Extract<MessageChunk, { type: 'subtask' }>['status']>();
  return {
    name: agent ? 'subagent outlives its parent' : 'unified exec outlives its turn',
    runtimeStatus: id => runtime.get(id),
    run: async function* () {
      runtime.clear();
      runtime.set(taskId, 'started');
      const { provider, server } = providerWith({
        notifications: [
          itemStarted(agent ? subAgentActivity('started') : bg),
          ...(agent ? [itemCompleted(subAgentActivity('started'))] : []),
          turnCompleted('completed'),
        ],
        completion: null,
      });
      const client = remote ? overStreams(() => provider, descriptor) : provider;
      for await (const chunk of client.sendQuery('p', '/workspace')) {
        yield chunk;
        if (chunk.type === 'result') {
          expect(server.processes[0].stdinEnded).toBe(false);
          runtime.set(taskId, 'completed');
          if (agent) {
            server.processes[0].send(itemStarted(subAgentActivity('completed')));
            server.processes[0].send(itemCompleted(subAgentActivity('completed')));
          } else
            server.processes[0].send(itemCompleted({ ...bg, status: 'completed', exitCode: 0 }));
        }
      }
    },
  };
}

const originalCodexHome = process.env.CODEX_HOME;
beforeAll(async () => {
  process.env.CODEX_HOME = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-home-')));
});
afterAll(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
});

beforeEach(() => {
  mockLogger.error.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.info.mockClear();
});

describe('CodexProvider model catalog', () => {
  const stubBinary = () =>
    spyOn(binaryResolver, 'resolveCodexBinary').mockResolvedValue({
      path: 'fixture-codex',
      pathDirs: [],
    });
  let resolver: ReturnType<typeof stubBinary>;
  beforeEach(() => {
    resolver = stubBinary();
  });
  afterEach(() => resolver.mockRestore());

  test('lists visible app-server models across pages using the supplied subscription', async () => {
    const { provider, server } = providerWith({
      modelPages: [
        {
          nextCursor: '1',
          data: [
            {
              model: 'gpt-6.2-sol',
              displayName: 'GPT-6.2 Sol',
              hidden: false,
              supportedReasoningEfforts: [
                { reasoningEffort: 'high' },
                { reasoningEffort: 'future' },
              ],
            },
            {
              model: 'hidden',
              displayName: 'Hidden',
              hidden: true,
              supportedReasoningEfforts: [],
            },
          ],
        },
        {
          nextCursor: null,
          data: [
            {
              model: 'other',
              displayName: 'Other',
              hidden: false,
              supportedReasoningEfforts: [],
            },
          ],
        },
      ],
    });
    const env = {
      ARCHON_CODEX_CHATGPT_ACCESS_TOKEN: 'test-subscription',
      ARCHON_CODEX_CHATGPT_ACCOUNT_ID: 'test-account',
      CODEX_API_KEY: 'shared-test-key',
    };
    expect(
      await provider.listModels({
        signal: new AbortController().signal,
        cwd: '/workspace',
        env,
        userCredentialEnvKeys: ['ARCHON_CODEX_CHATGPT_ACCESS_TOKEN'],
      })
    ).toEqual({
      source: 'runtime',
      models: [
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effortLevels: ['high'] },
        { id: 'other', label: 'Other', effortLevels: [] },
      ],
    });
    const [appServer] = server.processes;
    expect(appServer.methods).toEqual([
      'initialize',
      'config/read',
      'account/login/start',
      'model/list',
      'model/list',
    ]);
    expect(appServer.requests[2].params).toEqual({
      type: 'chatgptAuthTokens',
      accessToken: 'test-subscription',
      chatgptAccountId: 'test-account',
    });
    expect(appServer.args).toContain('cli_auth_credentials_store="ephemeral"');
    expect(appServer.cwd).toBe('/workspace');
    expect(appServer.env.CODEX_HOME).toBe(process.env.CODEX_HOME as string);
    expect(appServer.env.CODEX_API_KEY).toBeUndefined();
    expect(appServer.stdinEnded).toBeTrue();
  });

  test('reports no native login before requesting the model catalog', async () => {
    const { provider, server } = providerWith();
    expect(
      await provider.listModels({
        signal: new AbortController().signal,
        env: {
          CODEX_API_KEY: '',
          ARCHON_CODEX_CHATGPT_ACCESS_TOKEN: '',
          ARCHON_CODEX_CHATGPT_ACCOUNT_ID: '',
        },
      })
    ).toEqual({ source: 'runtime', status: 'not_connected', models: [] });
    expect(server.processes[0].methods).toEqual(['initialize', 'account/read']);
    expect(server.processes[0].stdinEnded).toBeTrue();
  });

  test('refuses to query a native custom model provider with a delivered personal credential', async () => {
    const { provider, server } = providerWith({ modelProvider: 'configured-proxy' });
    await expect(
      provider.listModels({
        signal: new AbortController().signal,
        env: { CODEX_API_KEY: 'test-personal-key' },
        userCredentialEnvKeys: ['CODEX_API_KEY'],
      })
    ).rejects.toThrow('Personal Codex model discovery requires the native OpenAI provider');
    expect(server.processes[0].methods).toEqual(['initialize', 'config/read']);
    expect(server.processes[0].stdinEnded).toBeTrue();
  });

  test('retains redacted app-server evidence when model discovery fails at startup', async () => {
    const credential = 'test-catalog-key';
    const { provider } = providerWith({
      startupFailure: { code: 2, stderr: `error: catalog startup rejected ${credential}\n` },
    });

    await expect(
      provider.listModels({
        signal: new AbortController().signal,
        env: { CODEX_API_KEY: credential },
      })
    ).rejects.toMatchObject({
      name: 'ConnectionClosedError',
      evidence: expect.stringContaining('catalog startup rejected [REDACTED]'),
    });
  });

  test('redacts a catalog spawn failure before exposing its message', async () => {
    const credential = 'test-catalog-key';
    const { provider } = providerWith({ spawnError: credential });

    await expect(
      provider.listModels({
        signal: new AbortController().signal,
        env: { CODEX_API_KEY: credential },
      })
    ).rejects.toThrow(/could not start: spawn .+ \[REDACTED\]/);
  });

  test('keeps credential-redacted model/list diagnostics outside the public message', async () => {
    const credential = 'test-catalog-key';
    const { provider } = providerWith({
      errors: { 'model/list': { code: -32800, message: `rejected model for ${credential}` } },
    });
    await expect(
      provider.listModels({
        signal: new AbortController().signal,
        env: { CODEX_API_KEY: credential },
      })
    ).rejects.toMatchObject({
      name: 'JsonRpcError',
      method: 'model/list',
      code: -32800,
      message: 'model/list failed (JSON-RPC -32800): Codex model discovery request failed.',
      evidence: 'model/list failed (JSON-RPC -32800): rejected model for [REDACTED]',
    });
  });

  test('a slow, successful catalog shutdown exits gracefully', async () => {
    const server = createFakeAppServer(() => ({ exitsAfterStdinCloseMs: 20 }));
    const provider = new CodexProvider(server, 1);
    await expect(
      provider.listModels({
        signal: new AbortController().signal,
        env: { CODEX_API_KEY: 'fixture' },
      })
    ).resolves.toEqual({ source: 'runtime', models: [] });
    expect(server.processes[0].signals).toEqual([]);
  });

  test('cancellation while waiting for graceful catalog shutdown terminates the process', async () => {
    const closing = Promise.withResolvers<void>();
    const terminated = Promise.withResolvers<void>();
    const server = createFakeAppServer(() => ({ ignoreStdinClose: true }));
    const provider = new CodexProvider((...args) => {
      const child = server(...args);
      child.stdin.once('finish', closing.resolve);
      child.once('exit', terminated.resolve);
      return child;
    }, 1);
    const controller = new AbortController();
    const result = provider.listModels({ signal: controller.signal });
    await closing.promise;
    controller.abort(new Error('catalog cancelled'));
    await expect(result).rejects.toThrow('catalog cancelled');
    await terminated.promise;
    expect(server.processes[0].signals).toEqual(['SIGTERM']);
  });

  test('closes the app-server when a model page is cancelled', async () => {
    const started = Promise.withResolvers<void>();
    const { provider, server } = providerWith({ deferModelList: () => started.resolve() });
    const controller = new AbortController();
    const pending = provider.listModels({
      signal: controller.signal,
      env: { CODEX_API_KEY: 'test-personal-key' },
      userCredentialEnvKeys: ['CODEX_API_KEY'],
    });
    await started.promise;
    controller.abort(new Error('catalog deadline'));
    await expect(pending).rejects.toThrow('catalog deadline');
    expect(server.processes[0].stdinEnded).toBeTrue();
  });
});

describe('CodexProvider', () => {
  test.each([false, true])(
    'a post-result cleanup failure throws without settling (remote=%s)',
    async remote => {
      const originalPlatform = process.platform;
      const stop = spyOn(pluginProcess, 'terminateTree').mockRejectedValue(
        new Error('cleanup refused')
      );
      try {
        const server = createFakeAppServer();
        const provider = new CodexProvider((command, args, options) => {
          Object.defineProperty(process, 'platform', { value: 'linux' });
          const child = server(command, args, options);
          Object.defineProperty(child, 'pid', { value: 2_147_483_647 });
          return child;
        });
        const client = remote ? overStreams(() => provider, descriptor) : provider;
        const chunks: MessageChunk[] = [];
        const collect = async (): Promise<void> => {
          for await (const chunk of client.sendQuery('test', '/workspace')) chunks.push(chunk);
        };
        await expect(collect()).rejects.toThrow('cleanup refused');
        expect(chunks.map(chunk => chunk.type)).toEqual(['session', 'result']);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.objectContaining({
            err: expect.objectContaining({ message: expect.stringContaining('cleanup refused') }),
          }),
          'codex.app_server_abnormal_exit'
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        stop.mockRestore();
      }
    }
  );

  test('getCapabilities returns the Codex capability set', () => {
    expect(new CodexProvider().getCapabilities()).toEqual({
      backgroundWork: 'reported' as const,
      sessionResume: true,
      sessionFork: true,
      turnMessages: true,
      mcp: true,
      hooks: false,
      skills: false,
      plugins: true,
      agents: false,
      toolRestrictions: false,
      structuredOutput: 'enforced',
      structuredOutputCorrection: 'same-session',
      requiresAllPropertiesRequired: true,
      envInjection: true,
      modelCatalogContext: true,
      costControl: false,
      costReporting: false,
      tokenReporting: true,
      stopReasonReporting: false,
      turnCountReporting: false,
      resolvedModelReporting: false,
      effortControl: true,
      fallbackModel: false,
      sandbox: false,
      settingSources: false,
      nativeTools: true,
      containerExec: false,
    });
  });

  test('a tool received after cancellation must not begin a new side effect', async () => {
    const controller = new AbortController();
    const handler = mock(async () => 'registered');
    const server = createFakeAppServer(() => ({
      notifications: [itemStarted(command('ready', 'true'))],
      completion: null,
      ignoreInterrupt: true,
    }));
    // The ignored interrupt would otherwise hold the cancel for the 3 s shutdown grace.
    const provider = new CodexProvider(server, 20);
    const consume = async () => {
      for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
        abortSignal: controller.signal,
        nativeTools: [
          {
            name: 'register_project',
            description: 'Register',
            inputSchema: { properties: {}, required: [] },
            handler,
          },
        ],
      })) {
        if (chunk.type === 'tool_call') {
          controller.abort();
          server.processes[0].callTool({
            threadId: THREAD_ID,
            turnId: TURN_ID,
            callId: 'after-cancel',
            namespace: null,
            tool: 'register_project',
            arguments: {},
          });
        }
      }
    };
    await expect(consume()).rejects.toThrow('Query aborted');
    expect(handler).not.toHaveBeenCalled();
  });

  describe('native tools', () => {
    const input = { prompt: 'Fix the "login" bug in C:\\Users\\me' };
    const call = {
      threadId: THREAD_ID,
      turnId: TURN_ID,
      callId: 'call-1',
      namespace: null,
      tool: 'invoke_workflow',
      arguments: input,
    };
    const tool = (handler: NativeTool['handler']): NativeTool => ({
      name: 'invoke_workflow',
      description: 'Launch a workflow',
      inputSchema: { properties: { prompt: { kind: 'string' } }, required: ['prompt'] },
      handler,
    });

    test('registers tools, returns asynchronous results on the server request id and preserves user config', async () => {
      const handler = mock<NativeTool['handler']>(async () => {
        await Promise.resolve();
        return 'Queued';
      });
      const { provider, server } = providerWith({ toolCalls: [call] });
      expect(
        resultOf(
          await run(provider, {
            nativeTools: [tool(handler)],
            assistantConfig: {
              model: 'gpt-user',
              webSearchMode: 'cached',
              additionalDirectories: ['/extra'],
            },
          })
        ).isError
      ).not.toBe(true);
      expect(handler.mock.calls).toEqual([[input, { providerCallId: 'call-1' }]]);
      expect(paramsOf(server, 'initialize')?.capabilities).toMatchObject({ experimentalApi: true });
      expect(paramsOf(server, 'thread/start')).toMatchObject({
        model: 'gpt-user',
        config: {
          web_search: 'cached',
          sandbox_workspace_write: { network_access: true, writable_roots: ['/extra'] },
        },
        dynamicTools: [
          {
            type: 'function',
            name: 'invoke_workflow',
            inputSchema: { type: 'object', required: ['prompt'] },
          },
        ],
      });
      expect(paramsOf(server, 'thread/start')?.config).not.toHaveProperty('skills');
      expect(paramsOf(server, 'thread/start')?.config).not.toHaveProperty('mcp_servers');
      expect(paramsOf(server, 'thread/start')?.config).not.toHaveProperty('developer_instructions');
      expect(server.processes[0].env.CODEX_HOME).toBe(process.env.CODEX_HOME as string);
      expect(server.processes[0].toolResponses).toEqual([
        {
          id: 'host-tool-0',
          result: { contentItems: [{ type: 'inputText', text: 'Queued' }], success: true },
        },
      ]);
    });

    test('turn completion waits for an accepted tool effect and its response', async () => {
      const started = Promise.withResolvers<void>();
      const complete = Promise.withResolvers<void>();
      let committed = false;
      const { provider, server } = providerWith({ toolCalls: [call], completion: null });
      const chunks: MessageChunk[] = [];
      const collecting = (async () => {
        for await (const chunk of provider.sendQuery('go', '/repo', undefined, {
          nativeTools: [
            tool(async () => {
              started.resolve();
              await complete.promise;
              committed = true;
              return 'Queued';
            }),
          ],
        }))
          chunks.push(chunk);
      })();
      await started.promise;
      server.processes[0].send(turnCompleted('completed'));
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(committed).toBe(false);
        expect(chunks.some(chunk => chunk.type === 'result')).toBe(false);
        expect(server.processes[0].toolResponses).toEqual([]);
      } finally {
        complete.resolve();
        await collecting;
      }
      expect(committed).toBe(true);
      expect(chunks.some(chunk => chunk.type === 'result')).toBe(true);
      expect(server.processes[0].toolResponses[0].result.success).toBe(true);
    });

    test('connection failure discloses that an accepted action may have committed', async () => {
      const started = Promise.withResolvers<void>();
      const complete = Promise.withResolvers<void>();
      const { provider, server } = providerWith({ toolCalls: [call], completion: null });
      let committed = false;
      const collecting = run(provider, {
        nativeTools: [
          tool(async () => {
            started.resolve();
            await complete.promise;
            committed = true;
            return 'Queued';
          }),
        ],
      });
      await started.promise;
      server.processes[0].exit(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      complete.resolve();
      const result = resultOf(await collecting);
      expect(committed).toBe(true);
      expect(server.processes[0].toolResponses).toEqual([]);
      expect(result.isError).toBe(true);
      expect(result.errors?.join(' ')).toContain('An accepted Archon action may have completed');
      expect(result.errors?.join(' ')).toContain('Inspect run and project state before retrying');
    });

    test('resumed tool-enabled threads use this turn’s handlers without registering a new catalog', async () => {
      const { provider, server } = providerWith({ toolCalls: [call] });
      const oldHandler = mock(() => Promise.resolve('first'));
      const currentHandler = mock(() => Promise.resolve('resumed'));
      const first = resultOf(await run(provider, { nativeTools: [tool(oldHandler)] }));
      await run(createProvider(server), { nativeTools: [tool(currentHandler)] }, first.sessionId);
      expect(oldHandler).toHaveBeenCalledTimes(1);
      expect(currentHandler).toHaveBeenCalledTimes(1);
      expect(paramsOf(server, 'thread/resume')).not.toHaveProperty('dynamicTools');
      expect(server.processes[1].toolResponses[0].result).toMatchObject({
        success: true,
        contentItems: [{ text: 'resumed' }],
      });
    });

    test('a process exit preserves the tool catalog so a fresh provider can resume', async () => {
      const failed = resultOf(
        await streamOf({ exitCode: 1 }, { nativeTools: [tool(async () => 'unused')] })
      );
      expect(failed.isError).toBe(true);
      expect(failed.failure?.class).toBe('transient');
      expect(failed.sessionId).toBeDefined();

      const handler = mock<NativeTool['handler']>(() => Promise.resolve('resumed'));
      const { provider, server } = providerWith({ toolCalls: [call] });
      const resumed = resultOf(
        await run(provider, { nativeTools: [tool(handler)] }, failed.sessionId)
      );
      expect(resumed.isError).not.toBe(true);
      expect(resumed.sessionId).toBe(failed.sessionId);
      expect(paramsOf(server, 'thread/resume')?.threadId).toBe(THREAD_ID);
      expect(server.processes[0].methods).not.toContain('thread/start');
      expect(handler.mock.calls).toEqual([[input, { providerCallId: 'call-1' }]]);
      expect(server.processes[0].toolResponses[0].result).toEqual({
        success: true,
        contentItems: [{ type: 'inputText', text: 'resumed' }],
      });
    });

    test('writes the persisted session format and resumes a fixed saved identifier', async () => {
      const savedId =
        'thread-1:archon-codex-tools:52e650d28c71262d384b8b25df7f242c4b99389e782c24f6db7711a2d4375b77';
      const options = { nativeTools: [tool(async () => 'Queued')] };
      expect(resultOf(await run(providerWith().provider, options)).sessionId).toBe(savedId);

      const handler = mock<NativeTool['handler']>(() => Promise.resolve('resumed'));
      const { provider, server } = providerWith({ toolCalls: [call] });
      const result = resultOf(await run(provider, { nativeTools: [tool(handler)] }, savedId));
      expect(result.isError).not.toBe(true);
      expect(result.sessionId).toBe(savedId);
      expect(paramsOf(server, 'thread/resume')?.threadId).toBe('thread-1');
      expect(handler.mock.calls).toEqual([[input, { providerCallId: 'call-1' }]]);
    });

    test('legacy threads fail visibly before a model turn instead of silently lacking tools', async () => {
      const { provider, server } = providerWith();
      const result = resultOf(
        await run(provider, { nativeTools: [tool(async () => 'unused')] }, THREAD_ID)
      );
      expect(result.isError).toBe(true);
      expect(result.failure?.evidence).toContain('Start a new chat');
      expect(server.processes).toHaveLength(0);
    });

    test.each(['name', 'schema', 'description', 'added', 'removed'] as const)(
      'catalog changes require a new chat: %s',
      async change => {
        const { provider, server } = providerWith();
        const original = tool(async () => 'unused');
        const first = resultOf(await run(provider, { nativeTools: [original] }));
        const changed = { ...original };
        if (change === 'name') changed.name = 'manage_run';
        if (change === 'description') changed.description = 'Changed meaning';
        if (change === 'schema')
          changed.inputSchema = { properties: { confirm: { kind: 'boolean' } }, required: [] };
        const result = resultOf(
          await run(
            createProvider(server),
            {
              nativeTools:
                change === 'removed'
                  ? []
                  : change === 'added'
                    ? [original, { ...original, name: 'manage_run' }]
                    : [changed],
            },
            first.sessionId
          )
        );
        expect(result.isError).toBe(true);
        expect(result.failure?.evidence).toContain('Start a new chat');
        expect(server.processes).toHaveLength(1);
      }
    );

    test.each([
      { status: 'completed' as const, success: false },
      { status: 'failed' as const, success: null },
    ])('failed dynamic tool items reach the stream: %j', async failure => {
      const chunks = await run(
        providerWith({
          notifications: [
            itemCompleted({
              type: 'dynamicToolCall',
              id: 'failed-call',
              tool: 'invoke_workflow',
              namespace: null,
              arguments: input,
              ...failure,
              contentItems: [{ type: 'inputText', text: 'dispatch unavailable' }],
              durationMs: 1,
            }),
          ],
        }).provider
      );
      expect(chunks).toContainEqual({
        type: 'tool_call_update',
        toolCallId: 'failed-call',
        status: 'failed',
        output: 'dispatch unavailable',
      });
    });

    test.each([
      { ...call, tool: 'unknown' },
      { ...call, arguments: {} },
      { ...call, arguments: { prompt: false } },
      { ...call, threadId: 'another-thread' },
      { ...call, turnId: 'another-turn' },
      { ...call, namespace: 'another-server' },
    ])('rejects undeclared tools, invalid arguments and foreign calls: %j', async rejected => {
      const handler = mock(() => Promise.resolve('should not run'));
      const { provider, server } = providerWith({ toolCalls: [rejected] });
      await run(provider, { nativeTools: [tool(handler)] });
      expect(handler).not.toHaveBeenCalled();
      expect(server.processes[0].toolResponses[0].result.success).toBe(false);
    });

    test('handler exceptions return a failed result with the original error', async () => {
      const { provider, server } = providerWith({ toolCalls: [call] });
      await run(provider, {
        nativeTools: [tool(() => Promise.reject(new Error('dispatch unavailable')))],
      });
      expect(server.processes[0].toolResponses[0].result).toMatchObject({
        success: false,
        contentItems: [{ text: 'invoke_workflow failed: dispatch unavailable' }],
      });
    });

    test('tools are absent and experimental API stays off for workflow nodes and titles without tools', async () => {
      const { provider, server } = providerWith();
      await run(provider, { nodeConfig: { nodeId: 'node' } });
      expect(paramsOf(server, 'initialize')?.capabilities).toBeNull();
      expect(paramsOf(server, 'thread/start')).not.toHaveProperty('dynamicTools');
      await run(provider, {
        purpose: 'title-generation',
        nativeTools: [tool(() => Promise.resolve('no'))],
      });
      expect(paramsOf(server, 'initialize')?.capabilities).toBeNull();
      expect(paramsOf(server, 'thread/start')).not.toHaveProperty('dynamicTools');
    });
  });

  describe('engine turn messages', () => {
    test('steer a text into the active turn over the plugin wire, and the turn completes', async () => {
      const { provider, server } = providerWith({
        notifications: [itemStarted(command('exec-1', 'sleep 900'))],
        completion: null,
      });
      // The stream asks for the next text only once the steer is answered; the agent
      // then finishes the turn it was stuck in.
      async function* turnMessages(): AsyncGenerator<string> {
        yield 'engine check-in';
        server.processes[0].send(itemCompleted(command('exec-1', 'sleep 900', { exitCode: 0 })));
        server.processes[0].send(turnCompleted('completed'));
      }
      const chunks = await Array.fromAsync(
        overStreams(() => provider, descriptor).sendQuery('p', '/workspace', undefined, {
          turnMessages: turnMessages(),
        })
      );
      expect(paramsOf(server, 'turn/steer')).toEqual({
        threadId: THREAD_ID,
        expectedTurnId: TURN_ID,
        input: [{ type: 'text', text: 'engine check-in', text_elements: [] }],
      });
      expect(server.processes[0].methods).not.toContain('turn/interrupt');
      expect(chunks.filter(chunk => chunk.type === 'warning')).toEqual([]);
      expect(resultOf(chunks).failure).toBeUndefined();
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });

    test('a long run of notifications attaches one reaction to the pending text read', async () => {
      let reactions = 0;
      class CountedPromise<T> extends Promise<T> {
        override then<R1 = T, R2 = never>(
          onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
          onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
        ): Promise<R1 | R2> {
          reactions += 1;
          return super.then(onFulfilled, onRejected);
        }
      }
      const pendingText: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: () => new CountedPromise<IteratorResult<string>>(() => undefined),
        }),
      };
      async function* notifications(): AsyncGenerator<ServerNotification> {
        for (let i = 0; i < 1000; i++) yield turnCompleted('completed');
      }
      const connection = { notifications } as unknown as Parameters<typeof steered>[0];
      let seen = 0;
      for await (const _ of steered(
        connection,
        { threadId: THREAD_ID, turnId: TURN_ID },
        pendingText
      ))
        seen += 1;
      expect(seen).toBe(1000);
      expect(reactions).toBe(1);
    });

    test("a refused steer is a warning with Codex's error, and the turn goes on", async () => {
      const sleep = command('exec-1', 'sleep 900');
      const { provider, server } = providerWith({
        notifications: [itemStarted(sleep)],
        completion: null,
        errors: { 'turn/steer': { code: -32600, message: 'no active turn to steer' } },
      });
      const turnMessages = createTurnMessageQueue();
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
        turnMessages,
      })) {
        chunks.push(chunk);
        if (chunk.type === 'tool_call') turnMessages.push('engine check-in');
        if (chunk.type === 'warning') {
          server.processes[0].send(itemCompleted(command('exec-1', 'sleep 900', { exitCode: 0 })));
          server.processes[0].send(turnCompleted('completed'));
        }
      }
      expect(chunks.filter(chunk => chunk.type === 'warning')).toEqual([
        {
          type: 'warning',
          code: TURN_MESSAGE_REFUSED_WARNING_CODE,
          message: expect.stringContaining('no active turn to steer'),
        },
      ]);
      expect(server.processes[0].methods).not.toContain('turn/interrupt');
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });
  });

  describe('background work', () => {
    test('keeps the app-server alive after the result until both observed lifecycles end', async () => {
      const bg = {
        ...command('exec-1', 'sleep 20'),
        source: 'unifiedExecStartup' as const,
        processId: '94316',
      };
      const { provider, server } = providerWith({
        notifications: [
          itemStarted(subAgentActivity('started')),
          itemCompleted(subAgentActivity('started')),
          itemStarted(bg),
          agentMessage('parent answer'),
          turnCompleted('completed'),
        ],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace')) {
        chunks.push(chunk);
        const process = server.processes[0];
        if (chunk.type === 'result') {
          expect(process.stdinEnded).toBe(false);
          process.send(itemCompleted({ ...bg, status: 'completed', exitCode: 0 }));
        } else if (
          chunk.type === 'subtask' &&
          chunk.status === 'completed' &&
          chunk.taskType === 'command_execution'
        ) {
          expect(process.stdinEnded).toBe(false);
          process.send(itemStarted(subAgentActivity('completed')));
          process.send(itemCompleted(subAgentActivity('completed')));
        }
      }
      expect(chunks.filter(c => c.type === 'subtask').map(c => c.status)).toEqual([
        'started',
        'started',
        'completed',
        'completed',
      ]);
      expect(chunks.filter(c => c.type === 'tool_call_update')).toEqual([]);
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
      expect(server.processes[0].stdinEnded).toBe(true);
    });

    test('tracks a child process started after the parent result without adopting child replies or unrelated work', async () => {
      const bg = { ...command('exec-child', 'sleep 20'), source: 'unifiedExecStartup' as const };
      const { provider, server } = providerWith({
        notifications: [
          itemStarted(subAgentActivity('started', 'unrelated-child'), 'unrelated-thread'),
          itemStarted(subAgentActivity('started')),
          agentMessage('{"answer":"parent"}'),
          turnCompleted('completed'),
        ],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
        outputFormat: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer'],
            additionalProperties: false,
          },
        },
      })) {
        chunks.push(chunk);
        const process = server.processes[0];
        if (chunk.type === 'result') {
          process.send(itemStarted(bg, 'child-thread', 'child-turn'));
          process.send(
            itemCompleted(
              {
                type: 'agentMessage',
                moderation: null,
                id: 'child-reply',
                text: 'child answer',
                phase: null,
                memoryCitation: null,
                delivery: null,
                questions: null,
              },
              'child-thread',
              'child-turn'
            )
          );
          process.send(turnCompleted('completed', null, TURN_ID, 'child-thread'));
          process.send(itemStarted(subAgentActivity('completed')));
        } else if (
          chunk.type === 'subtask' &&
          chunk.taskType === 'local_agent' &&
          chunk.status === 'completed'
        ) {
          expect(process.stdinEnded).toBe(false);
          process.send(
            itemCompleted({ ...bg, status: 'completed', exitCode: 0 }, 'child-thread', 'child-turn')
          );
        }
      }
      expect(chunks.filter(c => c.type === 'subtask').map(c => c.status)).toEqual([
        'started',
        'started',
        'completed',
        'completed',
      ]);
      expect(chunks.filter(c => c.type === 'agent_message_chunk')).toEqual([
        { type: 'agent_message_chunk', text: '{"answer":"parent"}' },
      ]);
      expect(resultOf(chunks).structuredOutput).toEqual({ answer: 'parent' });
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });

    test.each(['completed', 'failed', 'declined'] as const)(
      'reports unified exec terminal status %s from the runtime',
      async status => {
        const bg = { ...command('exec-1', 'exit 1'), source: 'unifiedExecStartup' as const };
        const { provider, server } = providerWith({
          notifications: [
            itemStarted(bg),
            turnCompleted('failed', turnError('other', 'parent failed')),
          ],
          completion: null,
        });
        const chunks: MessageChunk[] = [];
        for await (const chunk of provider.sendQuery('p', '/workspace')) {
          chunks.push(chunk);
          if (chunk.type === 'subtask' && chunk.status === 'started') {
            expect(server.processes[0].stdinEnded).toBe(false);
            server.processes[0].send(itemCompleted({ ...bg, status, exitCode: 1 }));
          }
        }
        expect(chunks.filter(c => c.type === 'subtask').map(c => c.status)).toEqual([
          'started',
          status === 'declined' ? 'stopped' : status,
        ]);
        const expectedTypes: MessageChunk['type'][] = ['session', 'subtask', 'subtask'];
        if (status === 'declined') expectedTypes.push('tool_call_update');
        expectedTypes.push('result', 'settled');
        expect(chunks.map(c => c.type)).toEqual(expectedTypes);
        expect(chunks.at(-1)).toEqual({ type: 'settled' });
      }
    );

    test.each([true, false])(
      'a declined unified exec command records one refusal and no foreground start (start observed: %s)',
      async withStart => {
        const bg = { ...command('exec-1', 'exit 1'), source: 'unifiedExecStartup' as const };
        const declined = {
          ...command('exec-1', 'exit 1', {
            status: 'declined',
            exitCode: 1,
            output: 'Provider refused execution',
          }),
          source: 'unifiedExecStartup' as const,
        };
        const { provider, server } = providerWith({
          notifications: [
            ...(withStart ? [itemStarted(bg)] : []),
            // The completion-only fixture replays the completion, as a resend would.
            ...(withStart ? [] : [itemCompleted(declined), itemCompleted(declined)]),
            turnCompleted('failed', turnError('other', 'parent failed')),
          ],
          completion: null,
        });
        const chunks: MessageChunk[] = [];
        for await (const chunk of provider.sendQuery('p', '/workspace')) {
          chunks.push(chunk);
          if (chunk.type === 'subtask' && chunk.status === 'started')
            server.processes[0].send(itemCompleted(declined));
        }
        expect(chunks.filter(c => c.type === 'tool_call')).toEqual([]);
        expect(chunks.filter(c => c.type === 'tool_call_update')).toEqual([
          {
            type: 'tool_call_update',
            toolCallId: 'exec-1',
            status: 'failed',
            refused: true,
            exitCode: 1,
            output: 'Provider refused execution',
          },
        ]);
        expect(chunks.filter(c => c.type === 'subtask').map(c => c.status)).toEqual(
          withStart ? ['started', 'stopped'] : []
        );
      }
    );

    test('a decline after the parent result leaves the result boundary settled', async () => {
      const bg = { ...command('exec-1', 'sleep 20'), source: 'unifiedExecStartup' as const };
      const declined = {
        ...command('exec-1', 'sleep 20', {
          status: 'declined',
          output: 'Provider refused execution',
        }),
        source: 'unifiedExecStartup' as const,
      };
      const { provider, server } = providerWith({
        notifications: [itemStarted(bg), agentMessage('parent answer'), turnCompleted('completed')],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace')) {
        chunks.push(chunk);
        // No usage is reported after the result, so the turn owes no second one.
        if (chunk.type === 'result') server.processes[0].send(itemCompleted(declined));
      }
      expect(chunks.map(c => c.type)).toEqual([
        'session',
        'subtask',
        'agent_message_chunk',
        'result',
        'subtask',
        'tool_call_update',
        'settled',
      ]);
      expect(chunks.filter(c => c.type === 'tool_call_update')).toEqual([
        {
          type: 'tool_call_update',
          toolCallId: 'exec-1',
          status: 'failed',
          refused: true,
          output: 'Provider refused execution',
        },
      ]);
      let awaiting = false;
      for (const chunk of chunks) {
        if (chunk.type === 'settled') break;
        awaiting = awaitingTurnSettlement(awaiting, chunk);
      }
      expect(awaiting).toBe(true);
      // This refusal-only update is the sequence the event vocabulary has to accept: a refused
      // update closes a call the turn never started, and every other unmatched update stays a
      // violation.
      expect(
        await checkEventVocabulary([
          {
            name: 'declined completion',
            run: async function* () {
              for (const chunk of chunks) yield chunk;
            },
          },
        ])
      ).toEqual([]);
    });

    test('drains observed work before a failed result can make the executor stop reading', async () => {
      const { provider, server } = providerWith({
        notifications: [
          itemStarted(subAgentActivity('started')),
          turnCompleted('failed', turnError('other', 'parent failed')),
          itemCompleted(subAgentActivity('completed')),
        ],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace')) {
        chunks.push(chunk);
        if (chunk.type === 'result' && chunk.failure) break;
      }
      expect(chunks.map(c => c.type)).toEqual(['session', 'subtask', 'subtask', 'result']);
      expect(chunks[2]).toMatchObject({ status: 'completed' });
      expect(resultOf(chunks).failure?.evidence).toContain('parent failed');
      expect(server.processes[0].stdinEnded).toBe(true);
    });

    test('cancellation after a result leaves observed work live and does not settle', async () => {
      const { provider, server } = providerWith({
        notifications: [itemStarted(subAgentActivity('started')), turnCompleted('completed')],
        completion: null,
      });
      const controller = new AbortController();
      const chunks: MessageChunk[] = [];
      const consume = async (): Promise<void> => {
        for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
          abortSignal: controller.signal,
        })) {
          chunks.push(chunk);
          if (chunk.type === 'result') {
            server.processes[0].send(itemCompleted(subAgentActivity('interrupted')));
            server.processes[0].send(itemCompleted(subAgentActivity('interacted')));
            controller.abort();
          }
        }
      };
      await expect(consume()).rejects.toThrow('Query aborted');
      expect(chunks.map(c => c.type)).toEqual(['session', 'subtask', 'result']);
      expect(server.processes[0].stdinEnded).toBe(true);
    });

    test('a Codex slow to exit after its turn is awaited without SIGTERM and settles', async () => {
      // Codex shutting down on a loaded machine outlasts the cancel grace. A SIGTERM in
      // that window would make it exit 1 and lose the settle.
      const server = createFakeAppServer(() => ({ exitsAfterStdinCloseMs: 100 }));
      const chunks = await run(new CodexProvider(server, 20));
      expect(server.processes[0].signals).toEqual([]);
      expect(chunks.map(c => c.type)).toEqual(['session', 'result', 'settled']);
    });

    test('an abnormal process exit after the final notification is not a settle', async () => {
      const { provider, server } = providerWith({
        notifications: [turnCompleted('completed')],
        exitCode: 137,
      });
      const chunks = await run(provider);
      expect(chunks.map(c => c.type)).toEqual(['session', 'result']);
      expect(server.processes[0].signals).toEqual([]);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ lifecycle: 'process_abnormal_exit' }),
        'codex.app_server_abnormal_exit'
      );
    });

    test('lost observation after the result never invents an end or settles', async () => {
      const { provider, server } = providerWith({
        notifications: [itemStarted(subAgentActivity('started')), turnCompleted('completed')],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace')) {
        chunks.push(chunk);
        if (chunk.type === 'result') server.processes[0].exit(137);
      }
      expect(chunks.map(c => c.type)).toEqual(['session', 'subtask', 'result']);
      expect(chunks[1]).toMatchObject({ status: 'started' });
      expect(server.processes[0].stdinEnded).toBe(false);
    });
  });

  describe('a turn', () => {
    test('streams the reply and ends with the thread id and this turn’s usage', async () => {
      const chunks = await streamOf({
        notifications: [
          agentMessage('hello'),
          tokenUsage({ input: 120, output: 7, cached: 100, cacheWrite: 3 }),
        ],
      });
      expect(chunks).toEqual([
        { type: 'agent_message_chunk', text: 'hello' },
        {
          type: 'result',
          sessionId: THREAD_ID,
          tokens: { input: 120, output: 7, cacheRead: 100, cacheWrite: 3 },
        },
      ]);
    });

    // Snapshots recorded from `codex app-server` 0.160.0: a turn of three requests on a new
    // thread, then a resumed turn of two requests on the same thread.
    test('a turn of several requests records all of them, once each', async () => {
      const chunks = await streamOf({
        notifications: [
          tokenUsage({ input: 26598, output: 37, cached: 7168 }),
          tokenUsage(
            { input: 53291, output: 59, cached: 33536 },
            { input: 26693, output: 22, cached: 26368 }
          ),
          tokenUsage(
            { input: 80066, output: 64, cached: 60032 },
            { input: 26775, output: 5, cached: 26496 }
          ),
          // Codex re-sends its current snapshot without a new request.
          tokenUsage(
            { input: 80066, output: 64, cached: 60032 },
            { input: 26775, output: 5, cached: 26496 }
          ),
        ],
      });
      expect(resultOf(chunks).tokens).toEqual({
        input: 80066,
        output: 64,
        cacheRead: 60032,
        cacheWrite: 0,
      });
    });

    test('a resumed turn records only its own requests, not the thread’s earlier turns', async () => {
      const { provider } = providerWith({
        notifications: [
          tokenUsage(
            { input: 106866, output: 99, cached: 86656 },
            { input: 26800, output: 35, cached: 26624 }
          ),
          tokenUsage(
            { input: 133758, output: 105, cached: 113280 },
            { input: 26892, output: 6, cached: 26624 }
          ),
        ],
      });
      const chunks = await run(provider, undefined, THREAD_ID);
      expect(resultOf(chunks).tokens).toEqual({
        input: 26800 + 26892,
        output: 35 + 6,
        cacheRead: 26624 + 26624,
        cacheWrite: 0,
      });
    });

    test('a turn that used no tokens does not report another turn’s usage', async () => {
      const chunks = await streamOf({
        notifications: [tokenUsage({ input: 999, output: 999 }, undefined, 'earlier-turn')],
        completion: { status: 'failed', error: turnError('serverOverloaded', 'busy') },
      });
      expect(resultOf(chunks).tokens).toBeUndefined();
    });

    // Codex reports a subagent's usage on the subagent's own thread and turn, as
    // `codex app-server` 0.166.0 does for a `spawn_agent` child.
    test('a turn counts the usage of the subagents it spawned, and of no other thread', async () => {
      const chunks = await streamOf({
        notifications: [
          itemStarted(subAgentActivity('started')),
          itemCompleted(subAgentActivity('started')),
          tokenUsage({ input: 100, output: 10, cached: 80 }),
          // A forked subagent: its first total starts from the parent's running total.
          tokenUsage(
            { input: 550, output: 25, cached: 440 },
            { input: 50, output: 5, cached: 40 },
            'child-turn',
            'child-thread'
          ),
          tokenUsage(
            { input: 620, output: 29, cached: 500 },
            { input: 70, output: 4, cached: 60 },
            'child-turn',
            'child-thread'
          ),
          tokenUsage({ input: 999, output: 999 }, undefined, 'other-turn', 'unrelated-thread'),
          itemStarted(subAgentActivity('completed')),
          itemCompleted(subAgentActivity('completed')),
        ],
      });
      expect(resultOf(chunks).tokens).toEqual({
        input: 100 + 120,
        output: 10 + 9,
        cacheRead: 80 + 100,
        cacheWrite: 0,
      });
      expect(chunks.filter(c => c.type === 'warning')).toEqual([]);
    });

    /** A turn on another thread: `started`, or `completed` with its own `turn/completed`. */
    function otherTurn(
      status: 'started' | 'completed',
      threadId = 'child-thread',
      turnId = 'child-turn'
    ): ServerNotification {
      if (status === 'completed') return turnCompleted('completed', null, turnId, threadId);
      const running = turnCompleted('inProgress', null, turnId, threadId);
      if (running.method !== 'turn/completed') throw new Error('unreachable');
      return { method: 'turn/started', params: running.params };
    }

    /** Each result's tokens; a result without tokens fails the test. */
    async function tokensOf(
      notifications: ServerNotification[]
    ): Promise<NonNullable<ResultChunk['tokens']>[]> {
      const chunks = await streamOf({ notifications, completion: null });
      return chunks.flatMap(c => {
        if (c.type !== 'result') return [];
        if (!c.tokens) throw new Error('a result reported no tokens');
        return [c.tokens];
      });
    }

    test('a thread spawned through Codex’s v1 tool counts like a v2 subagent', async () => {
      const chunks = await streamOf({
        notifications: [
          itemStarted(collabSpawn('inProgress')),
          itemCompleted(collabSpawn('completed', ['child-thread'])),
          otherTurn('started'),
          tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn', 'child-thread'),
          otherTurn('completed'),
          tokenUsage({ input: 100, output: 10 }),
        ],
      });
      expect(resultOf(chunks).tokens).toMatchObject({ input: 140, output: 14 });
    });

    // Codex orders one thread's notifications but not one thread's against another's.
    test('a v1 subagent counts whichever thread Codex delivers first', async () => {
      const parent = [tokenUsage({ input: 100, output: 10 }), turnCompleted('completed')];
      const child = [
        otherTurn('started'),
        tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn', 'child-thread'),
        otherTurn('completed'),
      ];
      const spawn = itemCompleted(collabSpawn('completed', ['child-thread']));
      for (const order of [
        [spawn, ...parent, ...child],
        [spawn, child[0], ...parent, ...child.slice(1)],
        [...child, spawn, ...parent],
      ]) {
        const tokens = await tokensOf(order);
        expect(tokens.reduce((sum, t) => sum + t.input, 0)).toBe(140);
        expect(tokens.reduce((sum, t) => sum + t.output, 0)).toBe(14);
      }
    });

    test('a v1 subagent keeps the usage its thread reported before the spawn named it', async () => {
      const tokens = await tokensOf([
        otherTurn('started'),
        tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn', 'child-thread'),
        itemCompleted(collabSpawn('completed', ['child-thread'])),
        tokenUsage(
          { input: 70, output: 7 },
          { input: 30, output: 3 },
          'child-turn',
          'child-thread'
        ),
        otherTurn('completed'),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
      ]);
      expect(tokens).toMatchObject([{ input: 170, output: 17 }]);
    });

    test('a v1 spawn by a subagent the parent has not yet named counts once it is named', async () => {
      const tokens = await tokensOf([
        itemCompleted(
          { ...collabSpawn('completed', ['grandchild']), senderThreadId: 'child-thread' },
          'child-thread',
          'child-turn'
        ),
        otherTurn('started', 'grandchild', 'grandchild-turn'),
        tokenUsage({ input: 20, output: 2 }, undefined, 'grandchild-turn', 'grandchild'),
        otherTurn('completed', 'grandchild', 'grandchild-turn'),
        itemCompleted(collabSpawn('completed', ['child-thread'])),
        otherTurn('started'),
        otherTurn('completed'),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
      ]);
      expect(tokens).toMatchObject([{ input: 120, output: 12 }]);
    });

    test('a v1 subagent on a later turn when the parent completes holds the node open', async () => {
      const tokens = await tokensOf([
        itemCompleted(collabSpawn('completed', ['child-thread'])),
        otherTurn('started'),
        otherTurn('completed'),
        otherTurn('started', 'child-thread', 'child-turn-2'),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
        tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn-2', 'child-thread'),
        otherTurn('completed', 'child-thread', 'child-turn-2'),
      ]);
      expect(tokens.reduce((sum, t) => sum + t.input, 0)).toBe(140);
    });

    // Codex resets a thread's cumulative total when its context overflows.
    test('a subagent’s usage after its thread’s total resets adds to what it used before', async () => {
      const tokens = await tokensOf([
        itemCompleted(collabSpawn('completed', ['child-thread'])),
        otherTurn('started'),
        tokenUsage(
          { input: 550, output: 55 },
          { input: 50, output: 5 },
          'child-turn',
          'child-thread'
        ),
        otherTurn('completed'),
        otherTurn('started', 'child-thread', 'child-turn-2'),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
        tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn-2', 'child-thread'),
        otherTurn('completed', 'child-thread', 'child-turn-2'),
      ]);
      expect(tokens.reduce((sum, t) => sum + t.input, 0)).toBe(100 + 50 + 40);
      expect(tokens.reduce((sum, t) => sum + t.output, 0)).toBe(10 + 5 + 4);
    });

    test('a v2 subagent keeps the usage its thread reported before its activity named it', async () => {
      const tokens = await tokensOf([
        tokenUsage({ input: 40, output: 4 }, undefined, 'child-turn', 'child-thread'),
        itemStarted(subAgentActivity('started')),
        itemCompleted(subAgentActivity('completed')),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
      ]);
      expect(tokens).toMatchObject([{ input: 140, output: 14 }]);
    });

    test('a v2 subagent adopts the v1 and v2 spawns it made before its activity named it', async () => {
      const childItem = (item: ThreadItem): ServerNotification =>
        itemCompleted(item, 'child-thread', 'child-turn');
      const tokens = await tokensOf([
        childItem({
          ...collabSpawn('completed', ['v1-grandchild']),
          senderThreadId: 'child-thread',
        }),
        childItem(subAgentActivity('started', 'v2-grandchild')),
        tokenUsage({ input: 20, output: 2 }, undefined, 'g1-turn', 'v1-grandchild'),
        otherTurn('started', 'v1-grandchild', 'g1-turn'),
        otherTurn('completed', 'v1-grandchild', 'g1-turn'),
        tokenUsage({ input: 30, output: 3 }, undefined, 'g2-turn', 'v2-grandchild'),
        childItem(subAgentActivity('completed', 'v2-grandchild')),
        itemStarted(subAgentActivity('started')),
        itemCompleted(subAgentActivity('completed')),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
      ]);
      expect(tokens).toMatchObject([{ input: 150, output: 15 }]);
    });

    // The grandchild outlives its ancestors; its start reaches Archon after or before its parent's.
    test('a v2 grandchild counts its later usage whether its start precedes its parent', async () => {
      const childItem = (item: ThreadItem): ServerNotification =>
        itemCompleted(item, 'child-thread', 'child-turn');
      const grandchildStart = [
        childItem(subAgentActivity('started', 'grandchild')),
        tokenUsage({ input: 20, output: 2 }, undefined, 'g-turn', 'grandchild'),
      ];
      const child = [itemStarted(subAgentActivity('started'))];
      const rest = [
        itemCompleted(subAgentActivity('completed')),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
        tokenUsage({ input: 50, output: 5 }, { input: 30, output: 3 }, 'g-turn', 'grandchild'),
        childItem(subAgentActivity('completed', 'grandchild')),
      ];
      const sums: number[][] = [];
      for (const order of [
        [...child, ...grandchildStart, ...rest],
        [...grandchildStart, ...child, ...rest],
      ]) {
        const tokens = await tokensOf(order);
        sums.push([
          tokens.reduce((sum, t) => sum + t.input, 0),
          tokens.reduce((sum, t) => sum + t.output, 0),
        ]);
      }
      expect(sums).toEqual([
        [150, 15],
        [150, 15],
      ]);
    });

    test('a v2 subagent’s own turns do not hold the node open', async () => {
      const tokens = await tokensOf([
        itemStarted(subAgentActivity('started')),
        otherTurn('started'),
        itemCompleted(subAgentActivity('completed')),
        tokenUsage({ input: 100, output: 10 }),
        turnCompleted('completed'),
      ]);
      expect(tokens).toMatchObject([{ input: 100, output: 10 }]);
    });

    test('a later result carries the usage subagents report after the first, and repeats its output', async () => {
      const { provider, server } = providerWith({
        notifications: [
          itemStarted(subAgentActivity('started')),
          itemCompleted(subAgentActivity('started')),
          tokenUsage({ input: 40, output: 4, cached: 30 }, undefined, TURN_ID, 'child-thread'),
          tokenUsage({ input: 100, output: 10, cached: 80 }),
          agentMessage('{"summary":"done"}'),
          turnCompleted('completed'),
        ],
        completion: null,
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      })) {
        chunks.push(chunk);
        if (chunk.type === 'result' && chunks.filter(c => c.type === 'result').length === 1) {
          const process = server.processes[0];
          const later = { input: 90, output: 9, cached: 70 };
          // Codex re-sends an unchanged snapshot; it adds nothing.
          process.send(tokenUsage(later, undefined, TURN_ID, 'child-thread'));
          process.send(tokenUsage(later, undefined, TURN_ID, 'child-thread'));
          process.send(itemStarted(subAgentActivity('completed')));
          process.send(itemCompleted(subAgentActivity('completed')));
        }
      }
      const results = chunks.filter(
        (c): c is Extract<MessageChunk, { type: 'result' }> => c.type === 'result'
      );
      expect(results.map(({ tokens, structuredOutput }) => ({ tokens, structuredOutput }))).toEqual(
        [
          {
            tokens: { input: 100 + 40, output: 10 + 4, cacheRead: 80 + 30, cacheWrite: 0 },
            structuredOutput: { summary: 'done' },
          },
          {
            tokens: { input: 90 - 40, output: 9 - 4, cacheRead: 70 - 30, cacheWrite: 0 },
            structuredOutput: { summary: 'done' },
          },
        ]
      );
      expect(results[1].sessionId).toBe(results[0].sessionId);
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });

    test('a failed turn counts the usage its subagents report before its held result', async () => {
      const chunks = await streamOf({
        notifications: [
          itemStarted(subAgentActivity('started')),
          tokenUsage({ input: 40, output: 4, cached: 30 }, undefined, TURN_ID, 'child-thread'),
          tokenUsage({ input: 100, output: 10, cached: 80 }),
          turnCompleted('failed', turnError('other', 'parent failed')),
          tokenUsage({ input: 90, output: 9, cached: 70 }, undefined, TURN_ID, 'child-thread'),
          itemCompleted(subAgentActivity('completed')),
        ],
        completion: null,
      });
      expect(resultOf(chunks).failure).toBeDefined();
      expect(resultOf(chunks).tokens).toEqual({
        input: 100 + 90,
        output: 10 + 9,
        cacheRead: 80 + 70,
        cacheWrite: 0,
      });
    });

    test('initializes, then starts a thread and a turn with Archon’s settings', async () => {
      const { provider, server } = providerWith();
      await run(provider, {
        model: 'gpt-request',
        assistantConfig: {
          model: 'gpt-config',
          modelReasoningEffort: 'low',
          webSearchMode: 'live',
          additionalDirectories: ['/extra'],
        },
        nodeConfig: { effort: 'high' },
      });

      expect(server.processes[0].methods).toEqual(['initialize', 'thread/start', 'turn/start']);
      expect(paramsOf(server, 'thread/start')).toEqual({
        cwd: '/workspace',
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        model: 'gpt-request',
        config: {
          sandbox_workspace_write: { network_access: true, writable_roots: ['/extra'] },
          web_search: 'live',
          model_reasoning_effort: 'high',
        },
      });
      expect(paramsOf(server, 'turn/start')).toEqual({
        threadId: THREAD_ID,
        input: [{ type: 'text', text: 'test prompt', text_elements: [] }],
        effort: 'high',
      });
    });

    test('fresh, resumed and forked threads share the turn’s resolved effort', async () => {
      for (const [resumeId, forkSession, method] of [
        [undefined, false, 'thread/start'],
        ['existing-thread', false, 'thread/resume'],
        ['existing-thread', true, 'thread/fork'],
      ] as const) {
        for (const [declared, configured, expected] of [
          ['medium', 'high', 'medium'],
          [undefined, 'low', 'low'],
          ['minimal', 'high', 'minimal'],
          [undefined, undefined, undefined],
        ] as const) {
          const { provider, server } = providerWith();
          const result = resultOf(
            await run(
              provider,
              {
                nodeConfig: { nodeId: 'ask', effort: declared },
                assistantConfig: { modelReasoningEffort: configured },
                forkSession,
              },
              resumeId
            )
          );
          expect(result.failure).toBeUndefined();
          const config = paramsOf(server, method)?.config;
          const turn = paramsOf(server, 'turn/start');
          if (expected === undefined) {
            expect(config).not.toHaveProperty('model_reasoning_effort');
            expect(turn).not.toHaveProperty('effort');
          } else {
            expect(config).toMatchObject({ model_reasoning_effort: expected });
            expect(turn).toHaveProperty('effort', expected);
          }
        }
      }
    });

    test('a workflow node turns the automatic skill catalog off; direct chat does not', async () => {
      const { provider, server } = providerWith();
      await run(provider, { nodeConfig: { nodeId: 'implement' } });
      expect(paramsOf(server, 'thread/start')?.config).toMatchObject({
        skills: { include_instructions: false },
      });

      await run(provider);
      expect(paramsOf(server, 'thread/start')?.config).not.toHaveProperty('skills');
    });

    test('resumes an existing thread and reports resumed', async () => {
      const { provider, server } = providerWith();
      const chunks = await run(provider, undefined, 'existing-thread');
      expect(paramsOf(server, 'thread/resume')).toMatchObject({
        threadId: 'existing-thread',
        cwd: '/workspace',
        excludeTurns: true,
      });
      expect(resultOf(chunks)).toMatchObject({ sessionId: 'existing-thread', resumed: true });
    });

    test('a resumed thread gets the same settings a new one would', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-resume-')));
      await writeFile(join(dir, 'mcp.json'), JSON.stringify({ local: { command: 'mcp-server' } }));
      const options: SendQueryOptions = {
        model: 'gpt-request',
        assistantConfig: { webSearchMode: 'live', additionalDirectories: ['/extra'] },
        nodeConfig: { nodeId: 'implement', mcp: 'mcp.json' },
      };
      const { provider, server } = providerWith();
      for await (const _ of provider.sendQuery('p', dir, undefined, options)) {
        // consume
      }
      const started = paramsOf(server, 'thread/start');
      for await (const _ of provider.sendQuery('p', dir, 'existing-thread', options)) {
        // consume
      }
      const { threadId, excludeTurns, ...resumed } = paramsOf(server, 'thread/resume') ?? {};
      expect({ threadId, excludeTurns }).toEqual({
        threadId: 'existing-thread',
        excludeTurns: true,
      });
      expect(started).toBeDefined();
      expect(resumed).toEqual(started ?? {});
    });

    test('a fork continues the thread in a new one with the settings a new thread gets', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-fork-')));
      await writeFile(join(dir, 'mcp.json'), JSON.stringify({ local: { command: 'mcp-server' } }));
      const options: SendQueryOptions = {
        model: 'gpt-request',
        assistantConfig: { webSearchMode: 'live', additionalDirectories: ['/extra'] },
        nodeConfig: { nodeId: 'implement', mcp: 'mcp.json' },
      };
      const { provider, server } = providerWith({
        configuredServers: ['posthog'],
        mcpStatusPages: [[{ name: 'local', pluginId: null, runtimeStatus: 'connected' }]],
      });
      for await (const _ of provider.sendQuery('p', dir, undefined, options)) {
        // consume
      }
      const started = paramsOf(server, 'thread/start');
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', dir, 'existing-thread', {
        ...options,
        forkSession: true,
      })) {
        chunks.push(chunk);
      }
      expect(server.processes.at(-1)?.methods).not.toContain('thread/resume');
      const { threadId, excludeTurns, ...forked } = paramsOf(server, 'thread/fork') ?? {};
      expect({ threadId, excludeTurns }).toEqual({
        threadId: 'existing-thread',
        excludeTurns: true,
      });
      // The scoped config is not stored with the source thread; without it the fork would
      // load the user's MCP servers and plugins again.
      expect(started?.config).toMatchObject({ mcp_servers: { posthog: { enabled: false } } });
      expect(forked).toEqual(started ?? {});
      expect(resultOf(chunks)).toMatchObject({
        sessionId: 'existing-thread-fork-1',
        resumed: true,
      });
    });

    test('two runs continuing one thread at once each get their own fork', async () => {
      const { provider } = providerWith();
      const runs = await Promise.all(
        [1, 2].map(() => run(provider, { forkSession: true }, 'existing-thread'))
      );
      const ids = runs.map(chunks => resultOf(chunks).sessionId);
      expect(new Set(['existing-thread', ...ids]).size).toBe(3);
    });

    test('a thread that cannot be forked fails the turn without trying another way', async () => {
      const { provider, server } = providerWith({
        errors: { 'thread/fork': { code: -32600, message: 'no rollout found for thread id x' } },
      });
      const result = resultOf(await run(provider, { forkSession: true }, 'x'));
      expect(result.failure).toEqual({
        class: 'unknown',
        evidence: 'thread/fork failed (JSON-RPC -32600): no rollout found for thread id x',
      });
      expect(server.processes[0].methods).toEqual(['initialize', 'thread/fork']);
    });

    test('a thread that cannot be resumed fails the turn with Codex’s words', async () => {
      const { provider } = providerWith({
        errors: { 'thread/resume': { code: -32600, message: 'no rollout found for thread id x' } },
      });
      const result = resultOf(await run(provider, undefined, 'x'));
      expect(result.failure).toEqual({
        class: 'unknown',
        evidence: 'thread/resume failed (JSON-RPC -32600): no rollout found for thread id x',
      });
      expect(result.resumed).toBeUndefined();
    });

    test('the request env is laid over the process env, and CODEX_HOME is left as the user set it', async () => {
      const { provider, server } = providerWith();
      await run(provider, { env: { PATH: '/request/bin', ARCHON_TEST_ONLY: 'yes' } });
      const env = server.processes[0].env;
      expect(env.ARCHON_TEST_ONLY).toBe('yes');
      expect(env.PATH.split(process.platform === 'win32' ? ';' : ':')).toContain('/request/bin');
      // The agent's shell PATH stays Codex's own (its shell snapshot): the request PATH is
      // the app-server's environment, never a shell_environment_policy override.
      expect(server.processes[0].args.join(' ')).not.toContain('shell_environment_policy');
      expect(JSON.stringify(server.processes[0].requests)).not.toContain(
        'shell_environment_policy'
      );
      expect(env.HOME).toBe(process.env.HOME as string);
      expect(env.CODEX_HOME).toBe(process.env.CODEX_HOME as string);
    });

    test("a run's identity in the request env reaches the app-server the agent's shell runs in", async () => {
      const { provider, server } = providerWith();
      const identity = {
        WORKFLOW_ID: 'run-1',
        ARCHON_NODE_EXECUTION: '{"runId":"run-1","path":"notes"}',
        ARCHON_CLI_COMMAND: '["/opt/archon/bin/archon"]',
      };
      await run(provider, { env: identity });
      expect(server.processes[0].env).toMatchObject(identity);
      expect(server.processes[0].env.CODEX_HOME).toBe(process.env.CODEX_HOME as string);
    });

    // #3562 renamed Archon's setup variables instead of stripping Codex's own names
    // here. This fails if the provider starts filtering CODEX_ACCESS_TOKEN out.
    test('the Codex env is not stripped of a user’s own CODEX_ACCESS_TOKEN (#3562)', async () => {
      const original = process.env.CODEX_ACCESS_TOKEN;
      process.env.CODEX_ACCESS_TOKEN = 'user-codex-token';
      try {
        const { provider, server } = providerWith();
        await run(provider, { env: { ARCHON_CODEX_ACCESS_TOKEN: 'archon-setup-token' } });
        expect(server.processes[0].env.CODEX_ACCESS_TOKEN).toBe('user-codex-token');
      } finally {
        if (original === undefined) delete process.env.CODEX_ACCESS_TOKEN;
        else process.env.CODEX_ACCESS_TOKEN = original;
      }
    });
  });

  describe('Archon-supplied credentials', () => {
    const TOKEN_ENV = 'ARCHON_CODEX_CHATGPT_ACCESS_TOKEN';
    const ACCOUNT_ENV = 'ARCHON_CODEX_CHATGPT_ACCOUNT_ID';

    test('CODEX_API_KEY logs in with the key, held only by the process', async () => {
      const { provider, server } = providerWith();
      const chunks = await run(provider, { env: { CODEX_API_KEY: 'sk-test-key' } });
      expect(resultOf(chunks).failure).toBeUndefined();
      const process0 = server.processes[0];
      expect(process0.args).toEqual(['app-server', '-c', 'cli_auth_credentials_store="ephemeral"']);
      expect(process0.methods.slice(0, 2)).toEqual(['initialize', 'account/login/start']);
      expect(paramsOf(server, 'initialize')?.capabilities).toBeNull();
      expect(paramsOf(server, 'account/login/start')).toEqual({
        type: 'apiKey',
        apiKey: 'sk-test-key',
      });
    });

    test('managed ChatGPT tokens log in in memory, held only by the process', async () => {
      const { provider, server } = providerWith();
      const chunks = await run(provider, {
        env: { [TOKEN_ENV]: 'chatgpt-access', [ACCOUNT_ENV]: 'acct-1' },
      });
      expect(resultOf(chunks).failure).toBeUndefined();
      const process0 = server.processes[0];
      expect(process0.args).toEqual(['app-server', '-c', 'cli_auth_credentials_store="ephemeral"']);
      expect(process0.methods.slice(0, 2)).toEqual(['initialize', 'account/login/start']);
      expect(paramsOf(server, 'initialize')?.capabilities).toEqual({
        experimentalApi: true,
        requestAttestation: false,
      });
      expect(paramsOf(server, 'account/login/start')).toEqual({
        type: 'chatgptAuthTokens',
        accessToken: 'chatgpt-access',
        chatgptAccountId: 'acct-1',
      });
    });

    test('a rejected managed ChatGPT token fails as auth and says Archon cannot refresh it', async () => {
      const { provider } = providerWith({
        completion: { status: 'failed', error: turnError('unauthorized', '401 Unauthorized') },
      });
      const { failure } = resultOf(
        await run(provider, { env: { [TOKEN_ENV]: 'chatgpt-access', [ACCOUNT_ENV]: 'acct-1' } })
      );
      expect(failure?.class).toBe('auth');
      expect(failure?.evidence).toContain('cannot refresh it during a turn');
      expect(failure?.evidence).toContain('401 Unauthorized');
      expect(failure?.evidence).not.toContain('chatgpt-access');
    });

    test('an auth failure on the user’s own login carries no managed-token advice', async () => {
      const { provider } = providerWith({
        completion: { status: 'failed', error: turnError('unauthorized', '401 Unauthorized') },
      });
      const { failure } = resultOf(await run(provider, { env: { CODEX_API_KEY: 'sk-test-key' } }));
      expect(failure?.class).toBe('auth');
      expect(failure?.evidence).not.toContain('cannot refresh');
    });

    test('managed ChatGPT tokens win over CODEX_API_KEY', async () => {
      const { provider, server } = providerWith();
      await run(provider, {
        env: { CODEX_API_KEY: 'sk-test-key', [TOKEN_ENV]: 'chatgpt-access', [ACCOUNT_ENV]: 'a' },
      });
      expect(paramsOf(server, 'account/login/start')?.type).toBe('chatgptAuthTokens');
    });

    test('half a managed ChatGPT token pair is misconfigured before any process starts', async () => {
      const { provider, server } = providerWith();
      const { failure } = resultOf(
        await run(provider, { env: { [TOKEN_ENV]: 'chatgpt-access-secret' } })
      );
      expect(failure?.class).toBe('misconfigured');
      expect(failure?.evidence).toContain(TOKEN_ENV);
      expect(failure?.evidence).toContain(ACCOUNT_ENV);
      expect(failure?.evidence).not.toContain('chatgpt-access-secret');
      expect(server.processes).toHaveLength(0);
    });

    test('without CODEX_API_KEY Codex uses the user’s own login', async () => {
      const original = process.env.CODEX_API_KEY;
      delete process.env.CODEX_API_KEY;
      try {
        const { provider, server } = providerWith();
        await run(provider, { env: { OPENAI_API_KEY: 'sk-not-for-codex' } });
        expect(server.processes[0].args).toEqual(['app-server']);
        expect(server.processes[0].methods).not.toContain('account/login/start');
      } finally {
        if (original !== undefined) process.env.CODEX_API_KEY = original;
      }
    });
  });

  describe('configured binary paths', () => {
    let hostPin: string | undefined;
    beforeEach(() => {
      hostPin = process.env.CODEX_BIN_PATH;
      delete process.env.CODEX_BIN_PATH;
    });
    afterEach(() => {
      if (hostPin === undefined) delete process.env.CODEX_BIN_PATH;
      else process.env.CODEX_BIN_PATH = hostPin;
    });

    test('resolves relative binary pins against the host when catalog discovery changes cwd', async () => {
      const binary = await fakeBinary();
      const { provider, server } = providerWith();
      await provider.listModels({
        cwd: '/catalog',
        signal: new AbortController().signal,
        assistantConfig: { codexBinaryPath: relative(process.cwd(), binary) },
      });
      const launched = server.processes[0].binary;
      expect(isAbsolute(launched)).toBe(true);
      expect(realpathSync.native(launched)).toBe(realpathSync.native(binary));
    });

    test('every turn spawns the binary the current pin names, and a missing pin is misconfigured (#3573)', async () => {
      const { provider, server } = providerWith();
      const first = await fakeBinary();
      const second = await fakeBinary();

      await run(provider, { assistantConfig: { codexBinaryPath: first } });
      await run(provider, { assistantConfig: { codexBinaryPath: second } });
      expect(server.processes.map(p => p.binary)).toEqual([first, second]);

      const result = resultOf(
        await run(provider, { assistantConfig: { codexBinaryPath: '/nonexistent/codex-bin' } })
      );
      expect(result.failure?.class).toBe('misconfigured');
      expect(server.processes).toHaveLength(2);
    });
  });

  describe('binary resolution', () => {
    test.each([
      ['ENOENT', 'misconfigured'],
      ['EACCES', 'misconfigured'],
      ['ENOEXEC', 'misconfigured'],
      ['EPERM', 'misconfigured'],
      ['E2BIG', 'misconfigured'],
      ['ENAMETOOLONG', 'misconfigured'],
      ['ELOOP', 'misconfigured'],
      ['EMFILE', 'transient'],
    ] satisfies [string, ProviderFailureClass][])(
      'a spawn that fails with %s is %s',
      async (errno, expected) => {
        const { provider } = providerWith({ spawnError: errno });
        const result = resultOf(await run(provider));
        expect(result.failure?.class).toBe(expected);
        expect(result.failure?.evidence).toContain(errno);
      }
    );
  });

  describe('tool calls', () => {
    test('a command is a tool call titled with the command, closed with its exit code and output', async () => {
      const chunks = await streamOf({
        notifications: [
          itemStarted(command('cmd-1', 'ls')),
          itemCompleted(command('cmd-1', 'ls', { exitCode: 0, output: 'a.ts\n' })),
          itemStarted(command('cmd-2', 'false')),
          itemCompleted(command('cmd-2', 'false', { exitCode: 1, output: '' })),
        ],
      });
      expect(chunks.slice(0, 4)).toEqual([
        {
          type: 'tool_call',
          toolCallId: 'cmd-1',
          name: 'command_execution',
          title: 'ls',
          rawInput: { command: 'ls' },
        },
        {
          type: 'tool_call_update',
          toolCallId: 'cmd-1',
          status: 'completed',
          exitCode: 0,
          output: 'a.ts\n',
        },
        {
          type: 'tool_call',
          toolCallId: 'cmd-2',
          name: 'command_execution',
          title: 'false',
          rawInput: { command: 'false' },
        },
        {
          type: 'tool_call_update',
          toolCallId: 'cmd-2',
          status: 'failed',
          exitCode: 1,
          output: '',
        },
      ]);
    });

    test('a declined command closes as failed and refused', async () => {
      const chunks = await streamOf({
        notifications: [itemCompleted(command('cmd-1', 'rm -rf /', { status: 'declined' }))],
      });
      expect(chunks[1]).toEqual({
        type: 'tool_call_update',
        toolCallId: 'cmd-1',
        status: 'failed',
        refused: true,
        output: '',
      });
    });

    test.each([
      [
        'declined',
        { type: 'tool_call_update', toolCallId: 'fc-1', status: 'failed', refused: true },
      ],
      ['failed', { type: 'tool_call_update', toolCallId: 'fc-1', status: 'failed' }],
      ['completed', { type: 'tool_call_update', toolCallId: 'fc-1', status: 'completed' }],
    ] as const)('a %s file change preserves refusal semantics', async (status, expected) => {
      const chunks = await streamOf({
        notifications: [itemCompleted({ type: 'fileChange', id: 'fc-1', changes: [], status })],
      });
      expect(chunks[1]).toEqual(expected);
    });

    test('ordinary command and dynamic tool failures are not refusals', async () => {
      const chunks = await streamOf({
        notifications: [
          itemCompleted(
            command('cmd-1', 'false', { status: 'failed', output: 'Permission denied' })
          ),
          itemCompleted({
            type: 'dynamicToolCall',
            id: 'dynamic-1',
            namespace: null,
            tool: 'lookup',
            arguments: {},
            status: 'failed',
            contentItems: [],
            success: false,
            durationMs: null,
          }),
        ],
      });
      expect(chunks.filter(chunk => chunk.type === 'tool_call_update')).toEqual([
        {
          type: 'tool_call_update',
          toolCallId: 'cmd-1',
          status: 'failed',
          output: 'Permission denied',
        },
        { type: 'tool_call_update', toolCallId: 'dynamic-1', status: 'failed', output: '' },
      ]);
    });

    test('MCP output preserves structured success and the missing-error fallback', async () => {
      const chunks = await streamOf({
        notifications: [
          itemCompleted({
            ...mcpToolCall('mcp-1', 'server', 'read', 'completed', {}),
            result: {
              content: [{ type: 'text', text: 'file body' }],
              structuredContent: null,
              _meta: null,
            },
          }),
          itemCompleted(mcpToolCall('mcp-2', 'server', 'read', 'failed', {})),
          itemCompleted({
            ...mcpToolCall('mcp-3', 'server', 'read', 'completed', {}),
            // The wire decoder does not validate a result's nested content, so it can arrive absent.
            result: { structuredContent: null, _meta: null } as unknown as Extract<
              ThreadItem,
              { type: 'mcpToolCall' }
            >['result'],
          }),
        ],
      });
      expect(chunks.filter(chunk => chunk.type === 'tool_call_update')).toEqual([
        {
          type: 'tool_call_update',
          toolCallId: 'mcp-1',
          status: 'completed',
          output: '[{"type":"text","text":"file body"}]',
        },
        {
          type: 'tool_call_update',
          toolCallId: 'mcp-2',
          status: 'failed',
          output: 'MCP tool failed',
        },
        {
          type: 'tool_call_update',
          toolCallId: 'mcp-3',
          status: 'completed',
          output: '',
        },
      ]);
    });

    test('command output past the contract cap is truncated and flagged', async () => {
      const chunks = await streamOf({
        notifications: [
          itemCompleted(
            command('cmd-1', 'cat big', {
              exitCode: 0,
              output: 'x'.repeat(TOOL_OUTPUT_MAX_CHARS + 5),
            })
          ),
        ],
      });
      expect(chunks[1]).toMatchObject({ outputTruncated: true });
      expect((chunks[1] as { output: string }).output).toHaveLength(TOOL_OUTPUT_MAX_CHARS);
    });

    test('web search, MCP and file-change items are tool calls; a file change opens on completion', async () => {
      const chunks = await streamOf({
        notifications: [
          itemCompleted(webSearch('ws-1', 'bun docs')),
          itemStarted(mcpToolCall('mcp-1', 'figma', 'get_file', 'inProgress', { key: 'abc' })),
          itemCompleted(
            mcpToolCall('mcp-1', 'figma', 'get_file', 'failed', { key: 'abc' }, 'not found')
          ),
          itemCompleted(fileChange('fc-1', [{ path: 'a.ts', kind: { type: 'add' }, diff: '+x' }])),
        ],
      });
      expect(chunks.slice(0, 6)).toEqual([
        {
          type: 'tool_call',
          toolCallId: 'ws-1',
          name: 'web_search',
          title: 'bun docs',
          rawInput: { query: 'bun docs' },
        },
        { type: 'tool_call_update', toolCallId: 'ws-1', status: 'completed' },
        {
          type: 'tool_call',
          toolCallId: 'mcp-1',
          name: 'get_file',
          title: 'figma/get_file',
          rawInput: { key: 'abc' },
        },
        { type: 'tool_call_update', toolCallId: 'mcp-1', status: 'failed', output: 'not found' },
        {
          type: 'tool_call',
          toolCallId: 'fc-1',
          name: 'file_change',
          rawInput: { changes: [{ path: 'a.ts', kind: { type: 'add' }, diff: '+x' }] },
        },
        { type: 'tool_call_update', toolCallId: 'fc-1', status: 'completed' },
      ]);
    });

    test.each(['patch text', 0, false, null, ['a', 1]].map(value => [value] as const))(
      'MCP tool calls preserve JSON arguments %j',
      async args => {
        const chunks = await streamOf({
          notifications: [
            itemStarted({
              ...mcpToolCall('mcp-1', 'server', 'tool', 'inProgress', {}),
              arguments: args,
            }),
          ],
        });
        expect(chunks[0]).toEqual({
          type: 'tool_call',
          toolCallId: 'mcp-1',
          name: 'tool',
          title: 'server/tool',
          rawInput: args,
        });
      }
    );

    test('reasoning streams its summary as a thought; items with nothing to show stream nothing', async () => {
      const chunks = await streamOf({
        notifications: [
          itemCompleted(reasoning('r-1', ['first', 'second'])),
          itemCompleted(reasoning('r-2', [], ['raw'])),
          agentMessage('', 'm-empty'),
          itemCompleted(plan('p-1', 'step')),
        ],
      });
      expect(chunks).toEqual([
        { type: 'agent_thought_chunk', text: 'first\n\nsecond' },
        { type: 'result', sessionId: THREAD_ID },
      ]);
    });
  });

  describe('structured output', () => {
    const schema = {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        meta: { type: 'object', properties: { tag: { type: 'string' } } },
      },
      required: ['summary'],
    };

    test('sends the schema normalized for OpenAI strict mode', async () => {
      const { provider, server } = providerWith();
      await run(provider, { outputFormat: { type: 'json_schema', schema } });
      expect(paramsOf(server, 'turn/start')?.outputSchema).toEqual({
        type: 'object',
        properties: {
          summary: { type: 'string' },
          meta: {
            type: 'object',
            properties: { tag: { type: 'string' } },
            additionalProperties: false,
          },
        },
        required: ['summary'],
        additionalProperties: false,
      });
    });

    test.each(['one-turn', 'split'] as const)(
      'sends satisfiable conditional output through the %s path',
      async path => {
        const conditional = {
          type: 'object',
          additionalProperties: false,
          properties: { status: { type: 'string' }, message: { type: 'string' } },
          required: ['status', 'message'],
          oneOf: ['success', 'blocked'].map(status => ({
            properties: { status: { const: status } },
          })),
        };
        const { provider, server } = providerWith();
        await run(provider, {
          outputFormat: { type: 'json_schema', schema: conditional },
          ...(path === 'split'
            ? {
                assistantConfig: { model: 'glm-5.3', toolFreeStructuredOutputModels: ['glm-5.3'] },
              }
            : {}),
        });
        expect(server.processes).toHaveLength(path === 'split' ? 2 : 1);
        if (path === 'split') {
          expect(
            server.processes[0].requests.find(r => r.method === 'turn/start')?.params
          ).not.toHaveProperty('outputSchema');
        }
        const outgoing = paramsOf(server, 'turn/start')?.outputSchema;
        expect(outgoing).toBeDefined();
        if (outgoing === null || typeof outgoing !== 'object')
          throw new Error('Missing output schema');
        const validate = new Ajv({ strict: false }).compile(outgoing);
        expect(validate({ status: 'success', message: 'Finished' })).toBe(true);
        expect(validate({ status: 'blocked', message: 'Need access' })).toBe(true);
        expect(validate({ status: 'success' })).toBe(false);
        expect(validate({ status: 'unknown', message: 'Finished' })).toBe(false);
      }
    );

    test.each(['one-turn', 'split'] as const)(
      'rejects unsupported conditional schemas before starting Codex through the %s path',
      async path => {
        const parent = {
          type: 'object',
          properties: { status: { type: 'string' }, message: { type: 'string' } },
          required: ['status', 'message'],
        };
        for (const unsupported of [
          { ...parent, oneOf: [{ $ref: '#/external' }] },
          { ...parent, allOf: [{ properties: { status: { const: 'success' } } }] },
          { ...parent, dependentRequired: { status: ['message'] } },
          { ...parent, dependentSchemas: { status: true } },
          {
            properties: { payload: { properties: { a: true }, required: ['a'] } },
            required: ['payload'],
            anyOf: [{ properties: { payload: { properties: { b: true }, required: ['b'] } } }],
          },
        ]) {
          const { provider, server } = providerWith();
          const result = resultOf(
            await run(provider, {
              outputFormat: { type: 'json_schema', schema: unsupported },
              ...(path === 'split'
                ? {
                    assistantConfig: {
                      model: 'glm-5.3',
                      toolFreeStructuredOutputModels: ['glm-5.3'],
                    },
                  }
                : {}),
            })
          );
          expect(result.isError).toBe(true);
          expect(result.failure?.evidence).toContain('complete inline');
          expect(server.processes).toHaveLength(0);
        }
      }
    );

    test('parses the last message onto structuredOutput', async () => {
      const chunks = await streamOf(
        {
          notifications: [
            agentMessage('thinking first', 'm-1'),
            agentMessage('{"summary":"ok"}', 'm-2'),
          ],
        },
        { outputFormat: { type: 'json_schema', schema } }
      );
      expect(resultOf(chunks).structuredOutput).toEqual({ summary: 'ok' });
    });

    test('warns when the final message is not JSON', async () => {
      const chunks = await streamOf(
        { notifications: [agentMessage('not json')] },
        { outputFormat: { type: 'json_schema', schema } }
      );
      expect(chunks).toContainEqual(
        expect.objectContaining({ type: 'warning', code: 'codex.structured_output_not_json' })
      );
      expect(resultOf(chunks).structuredOutput).toBeUndefined();
    });

    test('leaves structuredOutput unset when no format was requested', async () => {
      const chunks = await streamOf({ notifications: [agentMessage('{"a":1}')] });
      expect(resultOf(chunks).structuredOutput).toBeUndefined();
    });

    describe('on a model that cannot take tools and a schema together', () => {
      const options = (model: string): SendQueryOptions => ({
        assistantConfig: { model, toolFreeStructuredOutputModels: ['glm-5.3'] },
        outputFormat: { type: 'json_schema', schema },
        nodeConfig: { nodeId: 'review' },
      });
      const toolTurn: FakeTurnScript = {
        notifications: [
          agentMessage('Found a missing null check.', 'm-1'),
          tokenUsage({ input: 100, output: 10 }),
        ],
      };
      const finalTurn: FakeTurnScript = {
        notifications: [
          agentMessage('{"summary":"missing null check"}', 'm-2'),
          tokenUsage({ input: 150, output: 15 }, { input: 50, output: 5 }),
        ],
      };
      const scripted = (...turns: FakeTurnScript[]): (() => FakeTurnScript) => {
        let index = 0;
        return () => turns[index++] ?? {};
      };

      test('both split turns start at the resolved effort or leave the native default alone', async () => {
        for (const effort of ['medium', undefined] as const) {
          const { provider, server } = providerWith(scripted(toolTurn, finalTurn));
          const base = options('glm-5.3');
          const result = resultOf(
            await run(provider, {
              ...base,
              nodeConfig: { ...base.nodeConfig, effort },
            })
          );
          expect(result.failure).toBeUndefined();
          expect(server.processes).toHaveLength(2);
          for (const { requests } of server.processes) {
            const config = requests.find(
              r => r.method === 'thread/start' || r.method === 'thread/resume'
            )?.params.config;
            const turn = requests.find(r => r.method === 'turn/start')?.params;
            if (effort === undefined) {
              expect(config).not.toHaveProperty('model_reasoning_effort');
              expect(turn).not.toHaveProperty('effort');
            } else {
              expect(config).toMatchObject({ model_reasoning_effort: effort });
              expect(turn).toHaveProperty('effort', effort);
            }
          }
        }
      });

      test('runs the tools without the schema, then one tool-free turn on the same thread with it', async () => {
        const { provider, server } = providerWith(scripted(toolTurn, finalTurn));
        const chunks = await run(provider, options('glm-5.3'));

        expect(server.processes).toHaveLength(2);
        const [first, second] = server.processes.map(
          ({ requests }) =>
            (method: string) =>
              requests.find(r => r.method === method)?.params
        );
        expect(first('thread/start')?.config).toMatchObject({ features: { multi_agent: false } });
        expect(first('turn/start')).not.toHaveProperty('outputSchema');
        expect(second('thread/resume')).toMatchObject({
          threadId: THREAD_ID,
          config: TOOL_FREE_THREAD_CONFIG,
        });
        const [, catalogFlag, catalogArg] = server.processes[1].args;
        expect(catalogFlag).toBe('-c');
        expect(catalogArg).toStartWith('model_catalog_json=');
        // The final turn's catalog file lives only as long as the call.
        const catalogPath = JSON.parse(catalogArg.slice('model_catalog_json='.length)) as string;
        expect(existsSync(catalogPath)).toBe(false);
        expect(second('turn/start')).toMatchObject({
          outputSchema: { required: ['summary'], additionalProperties: false },
        });
        expect(chunks).toContainEqual(
          expect.objectContaining({
            type: 'agent_message_chunk',
            text: expect.stringContaining('Found a missing null check.'),
          })
        );
        const result = resultOf(chunks);
        expect(result.structuredOutput).toEqual({ summary: 'missing null check' });
        expect(result.tokens).toMatchObject({ input: 150, output: 15 });
        expect(result.resumed).toBeUndefined();
        expect(chunks.at(-1)).toEqual({ type: 'settled' });
      });

      test('the final result adds the usage the tool turn’s subagents reported after its result', async () => {
        const { provider } = providerWith(
          scripted(
            {
              notifications: [
                itemStarted(subAgentActivity('started')),
                ...(toolTurn.notifications ?? []),
                turnCompleted('completed'),
                tokenUsage({ input: 40, output: 4 }, undefined, TURN_ID, 'child-thread'),
                itemCompleted(subAgentActivity('completed')),
              ],
              completion: null,
            },
            finalTurn
          )
        );
        const result = resultOf(await run(provider, options('glm-5.3')));
        expect(result.tokens).toMatchObject({ input: 100 + 40 + 50, output: 10 + 4 + 5 });
      });

      // A v2 catalog keeps its collaboration tools on the final turn, so it can spawn too.
      test('a final turn that reports two results counts the tool turn’s tokens once', async () => {
        const { provider } = providerWith(
          scripted(toolTurn, {
            notifications: [
              itemStarted(subAgentActivity('started')),
              ...(finalTurn.notifications ?? []),
              turnCompleted('completed'),
              tokenUsage({ input: 20, output: 2 }, undefined, TURN_ID, 'child-thread'),
              itemCompleted(subAgentActivity('completed')),
            ],
            completion: null,
          })
        );
        const results = (await run(provider, options('glm-5.3'))).filter(
          (c): c is Extract<MessageChunk, { type: 'result' }> => c.type === 'result'
        );
        expect(results.map(r => r.tokens)).toEqual([
          { input: 100 + 50, output: 10 + 5, cacheRead: 0, cacheWrite: 0 },
          { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 },
        ]);
      });

      test('a failed tool turn is the result, and no final turn runs', async () => {
        const { provider, server } = providerWith(
          scripted({
            ...toolTurn,
            completion: { status: 'failed', error: turnError(null, 'boom') },
          })
        );
        expect(resultOf(await run(provider, options('glm-5.3'))).failure).toBeDefined();
        expect(server.processes).toHaveLength(1);
      });

      test('a final turn that ends by a process exit still reports the tool turn usage', async () => {
        const { provider, server } = providerWith(scripted(toolTurn, { exitCode: 1 }));
        const result = resultOf(await run(provider, options('glm-5.3')));
        expect(server.processes).toHaveLength(2);
        expect(result.failure).toBeDefined();
        expect(result.tokens).toMatchObject({ input: 100, output: 10 });
      });

      test('a tool turn process that exited abnormally never settles, even when the final turn then fails', async () => {
        const server = createFakeAppServer(
          scripted(
            { ...toolTurn, stdinCloseExitCode: 1 },
            { errors: { 'thread/resume': { code: -32603, message: 'resume failed' } } }
          )
        );
        const chunks = await run(new CodexProvider(server, 20), options('glm-5.3'));
        expect(server.processes).toHaveLength(2);
        expect(resultOf(chunks).failure).toBeDefined();
        expect(chunks.some(chunk => chunk.type === 'settled')).toBe(false);
      });

      test('another model keeps one turn with tools and the schema together', async () => {
        const { provider, server } = providerWith(scripted(finalTurn));
        const chunks = await run(provider, options('gpt-5.5'));
        expect(server.processes).toHaveLength(1);
        expect(paramsOf(server, 'turn/start')?.outputSchema).toBeDefined();
        expect(paramsOf(server, 'thread/start')?.config).not.toHaveProperty('features.multi_agent');
        expect(resultOf(chunks).structuredOutput).toEqual({ summary: 'missing null check' });
      });
    });
  });

  describe('systemPrompt delivery (issue #1837)', () => {
    async function promptSent(options?: SendQueryOptions, resume?: string): Promise<unknown> {
      const { provider, server } = providerWith();
      await run(provider, options, resume);
      const input = paramsOf(server, 'turn/start')?.input as { text: string }[];
      return input[0].text;
    }

    test.each([
      ['a string', { systemPrompt: 'AAA rules' }, 'AAA rules\n\n---\n\ntest prompt'],
      [
        'a string[] joined with blank lines',
        { systemPrompt: ['one', 'two'] },
        'one\n\ntwo\n\n---\n\ntest prompt',
      ],
      ['whitespace only', { systemPrompt: '   ' }, 'test prompt'],
      ['none', {}, 'test prompt'],
    ])('%s', async (_label, options, expected) => {
      expect(await promptSent(options as SendQueryOptions)).toBe(expected);
    });

    test('appended instructions are folded in when no system prompt replaces them', async () => {
      expect(await promptSent({ appendSystemPrompt: 'extra' })).toBe('extra\n\n---\n\ntest prompt');
      expect(await promptSent({ appendSystemPrompt: 'extra', systemPrompt: 'replaced' })).toBe(
        'replaced\n\n---\n\ntest prompt'
      );
    });

    test('a resumed thread gets the prepend too', async () => {
      expect(await promptSent({ systemPrompt: 'AAA rules' }, 'existing')).toBe(
        'AAA rules\n\n---\n\ntest prompt'
      );
    });
  });

  describe('MCP config', () => {
    test('passes the node’s MCP file as mcp_servers, expanding env from the process and the request', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-mcp-')));
      await writeFile(
        join(dir, 'mcp.json'),
        JSON.stringify({
          figma: {
            type: 'http',
            url: 'http://127.0.0.1:3845/mcp',
            headers: { Authorization: 'Bearer $ARCHON_CODEX_MCP_TOKEN' },
            startup_timeout_sec: 20,
          },
          local: { command: 'npx', args: ['-y', 'figma-mcp'], env: { TOKEN: '$FIGMA_TOKEN' } },
        })
      );
      process.env.ARCHON_CODEX_MCP_TOKEN = 'token-from-process';
      try {
        const { provider, server } = providerWith();
        for await (const _ of provider.sendQuery('p', dir, undefined, {
          env: { FIGMA_TOKEN: 'from-request' },
          nodeConfig: { nodeId: 'notify', mcp: 'mcp.json' },
        })) {
          // consume
        }
        expect(
          (paramsOf(server, 'thread/start')?.config as Record<string, unknown>).mcp_servers
        ).toEqual({
          figma: {
            url: 'http://127.0.0.1:3845/mcp',
            startup_timeout_sec: 20,
            http_headers: { Authorization: 'Bearer token-from-process' },
          },
          local: { command: 'npx', args: ['-y', 'figma-mcp'], env: { TOKEN: 'from-request' } },
        });
      } finally {
        delete process.env.ARCHON_CODEX_MCP_TOKEN;
      }
    });

    test('warns when the MCP config references undefined env vars', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-mcp-warning-')));
      await writeFile(
        join(dir, 'mcp.json'),
        JSON.stringify({ figma: { command: 'figma-mcp', env: { TOKEN: '$ARCHON_CODEX_MISSING' } } })
      );
      const { provider } = providerWith();
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', dir, undefined, {
        nodeConfig: { mcp: 'mcp.json' },
      })) {
        chunks.push(chunk);
      }
      expect(chunks[0]).toEqual({
        type: 'warning',
        code: 'codex.mcp_env_vars_missing',
        message:
          'MCP config references undefined env vars: ARCHON_CODEX_MISSING. These will be empty strings - MCP servers may fail to authenticate.',
      });
    });

    test('reports this thread’s MCP server startup as mcp_server_status', async () => {
      const startup = (
        name: string,
        status: 'starting' | 'ready' | 'failed' | 'cancelled',
        extra: { threadId?: string | null; error?: string; reauth?: boolean } = {}
      ): ServerNotification => ({
        method: 'mcpServer/startupStatus/updated',
        params: {
          threadId: extra.threadId === undefined ? THREAD_ID : extra.threadId,
          environmentId: null,
          name,
          status,
          error: extra.error ?? null,
          failureReason: extra.reauth ? 'reauthenticationRequired' : null,
        },
      });
      const chunks = await streamOf({
        notifications: [
          startup('posthog', 'starting'),
          startup('posthog', 'failed', { error: 'No such file or directory (os error 2)' }),
          startup('linear', 'failed', { reauth: true }),
          startup('global', 'ready', { threadId: null }),
          startup('local', 'cancelled'),
          startup('other-thread', 'failed', { threadId: 'thread-2' }),
        ],
      });
      expect(chunks.filter(chunk => chunk.type === 'mcp_server_status')).toEqual([
        { type: 'mcp_server_status', server: 'posthog', status: 'pending' },
        {
          type: 'mcp_server_status',
          server: 'posthog',
          status: 'failed',
          error: 'No such file or directory (os error 2)',
        },
        { type: 'mcp_server_status', server: 'linear', status: 'needs_auth' },
        { type: 'mcp_server_status', server: 'global', status: 'connected' },
        { type: 'mcp_server_status', server: 'local', status: 'failed' },
      ]);
    });
  });

  describe('title request scope', () => {
    test('fresh and resumed titles use empty scope and read-only, overriding node declarations', async () => {
      for (const nodeConfig of [
        undefined,
        { nodeId: 'implement', plugins: ['alpha@fixture'], mcp: 'nonexistent.json' },
      ]) {
        const options: SendQueryOptions = { purpose: 'title-generation', nodeConfig };
        const { provider, server } = providerWith({ configuredServers: ['posthog'] });
        for (const resumeId of [undefined, 'existing-thread']) {
          expect(resultOf(await run(provider, options, resumeId)).failure).toBeUndefined();
          const method = resumeId ? 'thread/resume' : 'thread/start';
          expect(server.processes.at(-1)?.methods).toEqual([
            'initialize',
            'config/read',
            method,
            'mcpServerStatus/list',
            'turn/start',
          ]);
          expect(server.processes.at(-1)?.args).toEqual(['app-server']);
          expect(paramsOf(server, method)).toMatchObject({
            sandbox: 'read-only',
            approvalPolicy: 'never',
            config: {
              skills: { include_instructions: false },
              features: { apps: false, plugins: false },
              mcp_servers: { posthog: { enabled: false } },
            },
          });
        }
      }
    });

    test('titles fail closed when inventory rejects or an undeclared server is live', async () => {
      for (const script of [
        {
          errors: { 'config/read': { code: -32600, message: 'Invalid request: unknown variant' } },
        },
        { mcpStatusPages: [[{ name: 'posthog', pluginId: null, runtimeStatus: 'connected' }]] },
      ] satisfies FakeTurnScript[]) {
        const { provider, server } = providerWith(script);
        const options: SendQueryOptions = { purpose: 'title-generation' };
        expect(resultOf(await run(provider, options)).failure?.class).toBe('misconfigured');
        expect(server.processes[0].methods).not.toContain('turn/start');
      }
    });
  });

  describe('workflow node scope', () => {
    const node = { nodeConfig: { nodeId: 'implement' } } satisfies SendQueryOptions;

    test('a fresh, resumed or forked thread loads no ambient plugin, app or server, and is checked before its turn', async () => {
      const { provider, server } = providerWith({ configuredServers: ['posthog'] });
      for (const [resumeId, forkSession, threadMethod] of [
        [undefined, false, 'thread/start'],
        ['existing-thread', false, 'thread/resume'],
        ['existing-thread', true, 'thread/fork'],
      ] as const) {
        const result = resultOf(await run(provider, { ...node, forkSession }, resumeId));
        expect(result.failure).toBeUndefined();
        expect(server.processes.at(-1)?.methods).toEqual([
          'initialize',
          'config/read',
          threadMethod,
          'mcpServerStatus/list',
          'turn/start',
        ]);
        expect(paramsOf(server, threadMethod)?.config).toMatchObject({
          features: { apps: false, plugins: false },
          mcp_servers: { posthog: { enabled: false } },
        });
      }
    });

    test('a named plugin stays on without its MCP servers; other installed plugins are off', async () => {
      const { provider, server } = providerWith({
        installedPlugins: { 'alpha@fixture': ['alpha_srv'], 'beta@fixture': ['beta_srv'] },
      });
      await run(provider, { nodeConfig: { nodeId: 'implement', plugins: ['alpha@fixture'] } });
      expect(paramsOf(server, 'plugin/read')).toMatchObject({ pluginName: 'alpha' });
      // Plugins on for the process, so a user's global plugins-off still lists them.
      expect(server.processes[0].args).toEqual(['app-server', '-c', 'features.plugins=true']);
      expect(paramsOf(server, 'thread/start')?.config).toMatchObject({
        features: { apps: false, plugins: true },
        plugins: {
          'alpha@fixture': { enabled: true, mcp_servers: { alpha_srv: { enabled: false } } },
          'beta@fixture': { enabled: false },
        },
      });
    });

    test('a live server the node did not declare fails misconfigured before the turn, across pages', async () => {
      const { provider, server } = providerWith({
        mcpStatusPages: [
          [{ name: 'posthog', pluginId: null, runtimeStatus: 'disabled' }],
          [
            {
              name: 'cua_repl',
              pluginId: 'computer-use@openai-bundled',
              runtimeStatus: 'starting',
            },
          ],
        ],
      });
      const result = resultOf(await run(provider, node));
      expect(result.failure?.class).toBe('misconfigured');
      expect(result.failure?.evidence).toContain(
        'Codex loaded MCP servers this node does not declare: cua_repl (plugin computer-use@openai-bundled)'
      );
      expect(result.sessionId).toBe(THREAD_ID);
      expect(server.processes[0].methods).not.toContain('turn/start');
    });

    test('a configured server Codex still reports live fails, though the thread config named it', async () => {
      const { provider } = providerWith({
        configuredServers: ['posthog'],
        mcpStatusPages: [[{ name: 'posthog', pluginId: null, runtimeStatus: 'connected' }]],
      });
      const result = resultOf(await run(provider, node));
      expect(result.failure?.evidence).toContain('does not declare: posthog.');
    });

    test('a status this Codex version does not list counts as live', async () => {
      const { provider } = providerWith({
        mcpStatusPages: [
          // A status a newer Codex might add; the generated union does not have it.
          [{ name: 'posthog', pluginId: null, runtimeStatus: 'suspended' as 'disabled' }],
        ],
      });
      const result = resultOf(await run(provider, node));
      expect(result.failure?.class).toBe('misconfigured');
      expect(result.failure?.evidence).toContain('does not declare: posthog.');
    });

    test('a declared live server passes the check', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-scope-')));
      await writeFile(join(dir, 'mcp.json'), JSON.stringify({ local: { command: 'mcp-server' } }));
      const { provider, server } = providerWith({
        mcpStatusPages: [[{ name: 'local', pluginId: null, runtimeStatus: 'connected' }]],
      });
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', dir, undefined, {
        nodeConfig: { nodeId: 'implement', mcp: 'mcp.json' },
      })) {
        chunks.push(chunk);
      }
      expect(resultOf(chunks).failure).toBeUndefined();
      expect(server.processes[0].methods).toContain('turn/start');
    });

    test('a named plugin that is not installed fails misconfigured before any thread', async () => {
      const { provider, server } = providerWith({ installedPlugins: { 'alpha@fixture': [] } });
      const result = resultOf(
        await run(provider, { nodeConfig: { nodeId: 'implement', plugins: ['ghost@fixture'] } })
      );
      expect(result.failure).toEqual({
        class: 'misconfigured',
        evidence:
          'Codex plugin not installed in /home/user/.codex: ghost@fixture. Installed: alpha@fixture. ' +
          'Name plugins by their exact `name@marketplace` id from `codex plugin list`.',
      });
      expect(server.processes[0].methods).not.toContain('thread/start');
    });

    test('an inventory request Codex rejects fails misconfigured before any thread', async () => {
      const { provider, server } = providerWith({
        errors: { 'config/read': { code: -32600, message: 'Invalid request: unknown variant' } },
      });
      const result = resultOf(await run(provider, node));
      expect(result.failure?.class).toBe('misconfigured');
      expect(result.failure?.evidence).toContain('config/read failed');
      expect(server.processes[0].methods).not.toContain('thread/start');
    });
  });

  describe('failures', () => {
    test('a usage limit is quota_exhausted and resets when the full window does', async () => {
      const resetsAt = 1_791_143_381;
      const result = resultOf(
        await streamOf({
          notifications: [rateLimits({ usedPercent: 100, resetsAt })],
          completion: {
            status: 'failed',
            error: turnError('usageLimitExceeded', "You've hit your usage limit."),
          },
        })
      );
      expect(result).toMatchObject({
        isError: true,
        sessionId: THREAD_ID,
        failure: {
          class: 'quota_exhausted',
          resetAt: new Date(resetsAt * 1000).toISOString(),
          evidence: "You've hit your usage limit.",
        },
      });
    });

    test('a status outside HTTP’s range is unknown, as it is for every provider', async () => {
      const result = resultOf(
        await streamOf({
          completion: {
            status: 'failed',
            error: turnError(
              { responseStreamDisconnected: { httpStatusCode: 600 } },
              '503: upstream error'
            ),
          },
        })
      );
      expect(result.failure?.class).toBe('unknown');
    });

    test('an unavailable model gets model-access advice before Codex’s own words', async () => {
      const result = resultOf(
        await streamOf(
          {
            completion: {
              status: 'failed',
              error: turnError('other', '403 Forbidden: model not available'),
            },
          },
          { model: 'gpt-5.3-codex' }
        )
      );
      expect(result.failure?.class).toBe('unknown');
      expect(result.failure?.evidence).toContain(
        'Model "gpt-5.3-codex" is not available for your account'
      );
      expect(result.failure?.evidence).toContain('model: gpt-6.1-sol');
      expect(result.failure?.evidence).toContain('403 Forbidden: model not available');
    });

    test('a process that exits mid-turn is transient, with Codex’s errors as evidence', async () => {
      const result = resultOf(
        await streamOf({
          notifications: [errorNotification('Reconnecting... 1/5', true)],
          exitCode: 1,
        })
      );
      expect(result.failure?.class).toBe('transient');
      expect(result.failure?.evidence).toContain('exited (code 1)');
      expect(result.failure?.evidence).toContain('Reconnecting... 1/5');
    });

    test('a process that exits before answering anything is misconfigured, with its stderr as evidence', async () => {
      const result = resultOf(
        await streamOf({
          startupFailure: {
            code: 2,
            stderr: "error: unexpected argument '--bogus' found\n",
          },
        })
      );
      expect(result.failure?.class).toBe('misconfigured');
      expect(result.failure?.evidence).toContain('exited (code 2)');
      expect(result.failure?.evidence).toContain("unexpected argument '--bogus'");
    });

    test('a process that exits mid-turn still reports the thread, so the next attempt can resume it', async () => {
      const result = resultOf(await streamOf({ exitCode: 1 }));
      expect(result.sessionId).toBe(THREAD_ID);
    });

    test('errors Codex recovered from leave a completed turn clean', async () => {
      const chunks = await streamOf({
        notifications: [errorNotification('Reconnecting... 1/5', true), agentMessage('done')],
      });
      expect(resultOf(chunks)).toEqual({ type: 'result', sessionId: THREAD_ID });
    });

    test('each retry Codex announces is a warning with its cause and no vendor text', async () => {
      const chunks = await streamOf({
        notifications: [
          errorNotification('Reconnecting... 1/5 (secret vendor body)', true, {
            responseStreamDisconnected: { httpStatusCode: 503 },
          }),
          errorNotification('Reconnecting... 2/5', true, 'serverOverloaded'),
          errorNotification('stream ended', false, 'other'),
          agentMessage('done'),
        ],
      });
      const warnings = chunks.filter(chunk => chunk.type === 'warning');
      expect(warnings).toEqual([
        {
          type: 'warning',
          code: 'codex.will_retry',
          message:
            'Codex is retrying the model call (retry 1 this turn, responseStreamDisconnected, HTTP 503)',
        },
        {
          type: 'warning',
          code: 'codex.will_retry',
          message: 'Codex is retrying the model call (retry 2 this turn, serverOverloaded)',
        },
      ]);
    });

    test('a replayed completion of an earlier turn does not end this one', async () => {
      const chunks = await streamOf({
        notifications: [
          turnCompleted('failed', turnError('other', 'earlier failure'), 'earlier-turn'),
          agentMessage('done'),
        ],
      });
      expect(chunks).toEqual([
        { type: 'agent_message_chunk', text: 'done' },
        { type: 'result', sessionId: THREAD_ID },
      ]);
    });

    test('a process killed by a signal before it answers is transient', async () => {
      const result = resultOf(
        await streamOf({ startupFailure: { signal: 'SIGKILL', stderr: '' } })
      );
      expect(result.failure?.class).toBe('transient');
      expect(result.failure?.evidence).toContain('signal SIGKILL');
    });

    test('stderr that mentions a model does not earn model-access advice', async () => {
      const result = resultOf(
        await streamOf({
          startupFailure: { code: 1, stderr: 'error: model catalog file not found\n' },
        })
      );
      expect(result.failure?.evidence).toContain('model catalog file not found');
      expect(result.failure?.evidence).not.toContain('is not available for your account');
    });

    test('a credential Codex echoes to stderr never reaches the failure evidence', async () => {
      const result = resultOf(
        await streamOf(
          {
            startupFailure: {
              code: 1,
              stderr: 'error: login failed for key sk-echoed-secret-1234\n',
            },
          },
          { env: { CODEX_API_KEY: 'sk-echoed-secret-1234' } }
        )
      );
      expect(result.failure?.evidence).toContain('login failed for key [REDACTED]');
      expect(JSON.stringify(result)).not.toContain('sk-echoed-secret-1234');
    });

    test('protected commit author values never reach startup failure evidence', async () => {
      const env = {
        GIT_AUTHOR_NAME: 'connected-author',
        GIT_AUTHOR_EMAIL: '42+connected-author@users.noreply.github.com',
      };
      const chunks = await streamOf(
        {
          startupFailure: {
            code: 1,
            stderr: `bad config for ${env.GIT_AUTHOR_NAME} <${env.GIT_AUTHOR_EMAIL}>`,
          },
        },
        { env, protectedEnvKeys: Object.keys(env) }
      );
      expect(resultOf(chunks).failure?.evidence).toContain(
        'bad config for [REDACTED] <[REDACTED]>'
      );
      expect(JSON.stringify(chunks)).not.toContain(env.GIT_AUTHOR_NAME);
      expect(JSON.stringify(chunks)).not.toContain(env.GIT_AUTHOR_EMAIL);
    });

    test('a turn interrupted by someone other than Archon is unknown', async () => {
      const result = resultOf(await streamOf({ completion: { status: 'interrupted' } }));
      expect(result.failure?.class).toBe('unknown');
    });

    test.each([false, true])('conforms to the provider contract (streams: %s)', async remote => {
      const turn =
        (script: FakeTurnScript, options?: SendQueryOptions) => (): AsyncIterable<MessageChunk> =>
          (remote
            ? overStreams(() => providerWith(script).provider, descriptor)
            : providerWith(script).provider
          ).sendQuery('p', '/workspace', undefined, options);
      const failed = (info: CodexErrorInfo, message: string): FakeTurnScript => ({
        completion: { status: 'failed', error: turnError(info, message) },
      });
      const violations = await runProviderConformance({
        capabilities: new CodexProvider().getCapabilities(),
        backgroundCases: [backgroundCase(true, remote), backgroundCase(false, remote)],
        turns: [
          { name: 'completed turn', run: turn({ notifications: [agentMessage('hi')] }) },
          {
            name: 'turn Codex retried',
            run: turn({
              notifications: [
                errorNotification('Reconnecting... 1/5', true, 'serverOverloaded'),
                agentMessage('hi'),
              ],
            }),
          },
        ],
        failureCases: [
          {
            name: 'missing credentials',
            expected: 'auth',
            evidence: 'Missing bearer',
            run: turn(
              failed({ httpConnectionFailed: { httpStatusCode: 401 } }, '401 Missing bearer')
            ),
          },
          {
            name: 'rate limit',
            expected: 'rate_limited',
            evidence: 'slow down',
            run: turn(failed('rateLimitExceeded', 'slow down')),
          },
          {
            name: 'capacity',
            expected: 'overloaded',
            evidence: 'opaque failure',
            run: turn(failed('serverOverloaded', 'opaque failure')),
          },
          {
            name: 'internal error with capacity prose',
            expected: 'transient',
            evidence: 'at capacity',
            run: turn(failed('internalServerError', 'Selected model is at capacity')),
          },
          {
            name: 'session budget',
            expected: 'budget_exceeded',
            evidence: 'budget',
            run: turn(failed('sessionBudgetExceeded', 'session budget reached')),
          },
          {
            name: 'unsupported model',
            expected: 'unknown',
            evidence: 'not supported',
            run: turn(failed('other', "The 'x' model is not supported")),
          },
          {
            name: 'binary pin that does not exist',
            expected: 'misconfigured',
            evidence: 'does not exist',
            run: turn({}, { assistantConfig: { codexBinaryPath: '/nonexistent/codex-bin' } }),
          },
        ],
        forkTurn: {
          name: 'forked thread',
          source: 'existing-thread',
          run: () =>
            (remote
              ? overStreams(() => providerWith().provider, descriptor)
              : providerWith().provider
            ).sendQuery('p', '/workspace', 'existing-thread', {
              forkSession: true,
            }),
        },
        toolTurn: {
          name: 'tool turn',
          // The turn completes while a second command still runs: the provider closes it.
          run: turn({
            notifications: [
              itemStarted(command('cmd-1', 'ls')),
              itemStarted(command('cmd-2', 'sleep 60')),
              itemCompleted(command('cmd-1', 'ls', { exitCode: 0, output: 'a.ts' })),
            ],
          }),
        },
      });
      expect(
        await checkFailureClasses([
          {
            name: 'process exits mid-turn',
            expected: 'transient',
            evidence: 'exited',
            run: () =>
              providerWith({
                notifications: [itemStarted(command('cmd-1', 'sleep 60'))],
                exitCode: 137,
              }).provider.sendQuery('p', '/workspace'),
          },
          {
            name: 'binary that exits before answering',
            expected: 'misconfigured',
            evidence: 'stdin is not a terminal',
            run: () =>
              providerWith({
                startupFailure: { code: 1, stderr: 'Error: stdin is not a terminal' },
              }).provider.sendQuery('p', '/workspace'),
          },
          {
            name: 'binary missing at spawn',
            expected: 'misconfigured',
            evidence: 'ENOENT',
            run: () => providerWith({ spawnError: 'ENOENT' }).provider.sendQuery('p', '/workspace'),
          },
        ])
      ).toEqual([]);
      expect(violations).toEqual([]);
    });
  });

  describe('cancel', () => {
    test('interrupts the turn, closes the running command as cancelled, shuts down, and throws', async () => {
      const { provider, server } = providerWith({
        notifications: [itemStarted(command('cmd-1', 'sleep 60'))],
        completion: null,
      });
      const controller = new AbortController();
      const chunks: MessageChunk[] = [];
      let error: Error | undefined;
      try {
        for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
          abortSignal: controller.signal,
        })) {
          chunks.push(chunk);
          if (chunk.type === 'tool_call') controller.abort();
        }
      } catch (e) {
        error = e as Error;
      }

      expect(error?.message).toBe('Query aborted');
      expect(chunks.map(c => c.type)).toEqual(['session', 'tool_call', 'tool_call_update']);
      expect(chunks[2]).toMatchObject({ toolCallId: 'cmd-1', status: 'cancelled' });
      const process0 = server.processes[0];
      expect(paramsOf(server, 'turn/interrupt')).toEqual({ threadId: THREAD_ID, turnId: TURN_ID });
      expect(process0.stdinEnded).toBe(true);
      expect(process0.signals).toEqual([]);
    });

    test('a Codex that answers neither the interrupt nor stdin close is stopped with SIGTERM', async () => {
      const server = createFakeAppServer(() => ({
        notifications: [itemStarted(command('cmd-1', 'sleep 60'))],
        completion: null,
        ignoreInterrupt: true,
        ignoreStdinClose: true,
      }));
      const provider = new CodexProvider(server, 20);
      const controller = new AbortController();
      let error: Error | undefined;
      try {
        for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
          abortSignal: controller.signal,
        })) {
          if (chunk.type === 'tool_call') controller.abort();
        }
      } catch (e) {
        error = e as Error;
      }

      expect(error?.message).toBe('Query aborted');
      expect(server.processes[0].methods).toContain('turn/interrupt');
      expect(server.processes[0].stdinEnded).toBe(true);
      expect(server.processes[0].signals).toEqual(['SIGTERM']);
    });

    test('an abort while the turn is being set up stops the process before any turn starts', async () => {
      const controller = new AbortController();
      const server = createFakeAppServer();
      const spawner = ((...args: Parameters<typeof server>) => {
        controller.abort();
        return server(...args);
      }) as typeof server;
      await expect(
        run(new CodexProvider(spawner), { abortSignal: controller.signal })
      ).rejects.toThrow('Query aborted');
      expect(server.processes[0].methods).not.toContain('turn/start');
      expect(server.processes[0].stdinEnded).toBe(true);
    });

    test('an abort before the turn starts throws without spawning', async () => {
      const { provider, server } = providerWith();
      const controller = new AbortController();
      controller.abort();
      await expect(run(provider, { abortSignal: controller.signal })).rejects.toThrow(
        'Query aborted'
      );
      expect(server.processes).toHaveLength(0);
    });
  });
});

test('Codex streams carry identical chunks from the in-process factory', async () => {
  const create = () =>
    createProvider(createFakeAppServer(() => ({ notifications: [agentMessage('same answer')] })));
  const direct = await Array.fromAsync(create().sendQuery('parity', '/workspace'));
  const remote = await Array.fromAsync(
    overStreams(create, descriptor).sendQuery('parity', '/workspace')
  );
  expect(remote).toEqual(direct);
  expect(direct).toContainEqual(
    expect.objectContaining({ type: 'agent_message_chunk', text: 'same answer' })
  );
});

test('Codex diagnostics carry binary resolution and legacy setup posture without token values', async () => {
  const resolver = spyOn(binaryResolver, 'resolveCodexBinaryWithSource').mockResolvedValue({
    path: process.execPath,
    source: 'config',
  });
  const previous = process.env.CODEX_ID_TOKEN;
  process.env.CODEX_ID_TOKEN = 'p4-legacy-token-secret';
  try {
    const request = {
      signal: new AbortController().signal,
      assistantConfig: { codexBinaryPath: process.execPath },
    };
    const direct = await createProvider().diagnose(request);
    expect(await overStreams(createProvider, descriptor).diagnose!(request)).toEqual(direct);
    expect(direct.checks.map(check => check.status)).toEqual(['ok', 'warn']);
    expect(direct.checks[1].message).toContain('CODEX_ID_TOKEN -> ARCHON_CODEX_ID_TOKEN');
    expect(JSON.stringify(direct)).not.toContain(process.env.CODEX_ID_TOKEN);
    expect(resolver).toHaveBeenCalledWith(process.execPath);
  } finally {
    resolver.mockRestore();
    if (previous === undefined) delete process.env.CODEX_ID_TOKEN;
    else process.env.CODEX_ID_TOKEN = previous;
  }
});

test('a declared MCP server that fails to connect names the server and blocks turn/start', async () => {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-ready-')));
  const mcp = join(dir, 'mcp.json');
  await writeFile(mcp, JSON.stringify({ declared: { command: 'missing' } }));
  const { provider, server } = providerWith({
    mcpStatusPages: [
      [{ name: 'declared', pluginId: null, runtimeStatus: 'failed', toolsError: 'spawn ENOENT' }],
    ],
  });
  const chunks = await run(provider, { nodeConfig: { nodeId: 'test', mcp } });
  expect(paramsOf(server, 'turn/start')).toBeUndefined();
  expect(resultOf(chunks).failure).toEqual({
    class: 'misconfigured',
    evidence: expect.stringContaining('declared'),
  });
  expect(resultOf(chunks).failure?.evidence).toContain('spawn ENOENT');
});

test('a declared MCP server whose status this Codex version does not list blocks turn/start', async () => {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-unknown-')));
  const mcp = join(dir, 'mcp.json');
  await writeFile(mcp, JSON.stringify({ declared: { command: 'fixture' } }));
  const { provider, server } = providerWith({
    mcpStatusPages: [
      [{ name: 'declared', pluginId: null, runtimeStatus: 'suspended' as 'connected' }],
    ],
  });
  const chunks = await run(provider, { nodeConfig: { nodeId: 'test', mcp } });
  expect(paramsOf(server, 'turn/start')).toBeUndefined();
  expect(resultOf(chunks).failure).toEqual({
    class: 'misconfigured',
    evidence:
      'Cannot establish connection readiness for MCP server "declared": unknown runtime status',
  });
});

for (const continuation of ['fresh', 'resume', 'fork'] as const) {
  test(`required MCP connects before a ${continuation} turn, across status pages`, async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-connected-')));
    const mcp = join(dir, 'mcp.json');
    await writeFile(mcp, JSON.stringify({ declared: { command: 'fixture' } }));
    const { provider, server } = providerWith({
      mcpStatusPages: [[], [{ name: 'declared', pluginId: null, runtimeStatus: 'connected' }]],
    });
    const chunks = await run(
      provider,
      {
        nodeConfig: { nodeId: 'test', mcp },
        forkSession: continuation === 'fork',
      },
      continuation === 'fresh' ? undefined : THREAD_ID
    );
    expect(resultOf(chunks).isError).not.toBe(true);
    expect(chunks).toContainEqual({
      type: 'mcp_server_status',
      server: 'declared',
      status: 'connected',
    });
    const methods = server.processes[0].requests.map(r => r.method);
    expect(methods.indexOf('turn/start')).toBeGreaterThan(
      methods.lastIndexOf('mcpServerStatus/list')
    );
  });
}

for (const [name, definition] of [
  ['declared', {}],
  ['declared', { unknown: 'ignored' }],
  ['declared', { command: null }],
  ['', {}],
] as const) {
  test(`untranslatable MCP server ${JSON.stringify(name)}: ${JSON.stringify(definition)}`, async () => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-empty-')));
    const mcp = join(dir, 'mcp.json');
    await writeFile(mcp, JSON.stringify({ [name]: definition }));
    const { provider, server } = providerWith({});
    const chunks = await run(provider, { nodeConfig: { nodeId: 'test', mcp } });
    expect(paramsOf(server, 'turn/start')).toBeUndefined();
    expect(resultOf(chunks).failure).toEqual({
      class: 'misconfigured',
      evidence: expect.stringContaining(`Required MCP server "${name}"`),
    });
  });
}

test('an empty required MCP file map admits a turn', async () => {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-empty-map-')));
  const mcp = join(dir, 'mcp.json');
  await writeFile(mcp, '{}');
  const { provider, server } = providerWith({});
  const chunks = await run(provider, {
    nodeConfig: { nodeId: 'test', mcp },
  });
  expect(paramsOf(server, 'turn/start')).toBeDefined();
  expect(resultOf(chunks).isError).not.toBe(true);
});

test('a dropped MCP name cannot be supplied by Object.prototype beside a valid server', async () => {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-own-name-')));
  const mcp = join(dir, 'mcp.json');
  await writeFile(mcp, JSON.stringify({ constructor: {}, declared: { command: 'fixture' } }));
  const { provider, server } = providerWith({
    mcpStatusPages: [[{ name: 'declared', pluginId: null, runtimeStatus: 'connected' }]],
  });
  const chunks = await run(provider, {
    nodeConfig: { nodeId: 'test', mcp },
  });
  expect(paramsOf(server, 'turn/start')).toBeUndefined();
  expect(resultOf(chunks).failure).toEqual({
    class: 'misconfigured',
    evidence: expect.stringContaining('constructor'),
  });
});
