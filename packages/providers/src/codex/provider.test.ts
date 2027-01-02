import { spyOn } from 'bun:test';
import Ajv from 'ajv';
import * as binaryResolver from './binary-resolver';
import { overStreams } from '../test/plugin';
import { createProvider, descriptor } from './index';
import { describe, test, expect, mock, beforeAll, afterAll } from 'bun:test';
import { existsSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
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
  type TurnMessage,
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

/** `model/rerouted`: Codex moves a turn to another model. */
function modelRerouted(toModel: string, threadId = THREAD_ID): ServerNotification {
  return {
    method: 'model/rerouted',
    params: {
      threadId,
      turnId: TURN_ID,
      fromModel: 'gpt-fake',
      toModel,
      reason: 'highRiskCyberActivity',
    },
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

describe('CodexProvider', () => {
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
            name: 'projectAdd',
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
            tool: 'projectAdd',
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
      tool: 'runStart',
      arguments: input,
    };
    const tool = (handler: NativeTool['handler']): NativeTool => ({
      name: 'runStart',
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
            name: 'runStart',
            inputSchema: { type: 'object', required: ['prompt'] },
          },
        ],
      });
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

    // A fixed identifier, so a session saved by an older binary still resumes.
    const savedId =
      'thread-1:archon-codex-tools:c9b36eead1a5594d852af753365bd5861798c6c0e36fad3079b4e9c9700c1937';

    test('a process exit still reports the resumable tool session', async () => {
      const failed = resultOf(
        await streamOf({ exitCode: 1 }, { nativeTools: [tool(async () => 'unused')] })
      );
      expect(failed.failure?.class).toBe('transient');
      expect(failed.sessionId).toBe(savedId);
    });

    test('writes the persisted session format and a fresh provider resumes it with this turn’s handlers', async () => {
      const options = { nativeTools: [tool(async () => 'Queued')] };
      expect(resultOf(await run(providerWith().provider, options)).sessionId).toBe(savedId);

      const handler = mock<NativeTool['handler']>(() => Promise.resolve('resumed'));
      const { provider, server } = providerWith({ toolCalls: [call] });
      const result = resultOf(await run(provider, { nativeTools: [tool(handler)] }, savedId));
      expect(result.isError).not.toBe(true);
      expect(result.sessionId).toBe(savedId);
      expect(paramsOf(server, 'thread/resume')?.threadId).toBe('thread-1');
      expect(paramsOf(server, 'thread/resume')).not.toHaveProperty('dynamicTools');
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
        if (change === 'name') changed.name = 'sample_tool';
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
                    ? [original, { ...original, name: 'sample_tool' }]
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
              tool: 'runStart',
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
        contentItems: [{ text: 'runStart failed: dispatch unavailable' }],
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
      const delivered = mock();
      // The stream asks for the next message only once the steer is answered; the agent
      // then finishes the turn it was stuck in.
      async function* turnMessages(): AsyncGenerator<TurnMessage> {
        yield { text: 'engine check-in', delivered, refused: mock() };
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
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(resultOf(chunks).failure).toBeUndefined();
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });

    test('a long run of notifications attaches one reaction to the pending message read', async () => {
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
      const pendingMessage: AsyncIterable<TurnMessage> = {
        [Symbol.asyncIterator]: () => ({
          next: () => new CountedPromise<IteratorResult<TurnMessage>>(() => undefined),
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
        pendingMessage
      ))
        seen += 1;
      expect(seen).toBe(1000);
      expect(reactions).toBe(1);
    });

    test("a refused steer refuses the message with Codex's error, and the turn goes on", async () => {
      const sleep = command('exec-1', 'sleep 900');
      const { provider, server } = providerWith({
        notifications: [itemStarted(sleep)],
        completion: null,
        errors: { 'turn/steer': { code: -32600, message: 'no active turn to steer' } },
      });
      const turnMessages = createTurnMessageQueue();
      let outcome: ReturnType<typeof turnMessages.push>;
      const chunks: MessageChunk[] = [];
      for await (const chunk of provider.sendQuery('p', '/workspace', undefined, {
        turnMessages,
      })) {
        chunks.push(chunk);
        if (chunk.type === 'tool_call')
          outcome = turnMessages.push('engine check-in')?.then(settled => {
            server.processes[0].send(
              itemCompleted(command('exec-1', 'sleep 900', { exitCode: 0 }))
            );
            server.processes[0].send(turnCompleted('completed'));
            return settled;
          });
      }
      expect(await outcome).toEqual({
        outcome: 'refused',
        error: expect.stringContaining('no active turn to steer'),
      });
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
          process.send(agentMessage('child answer', 'child-reply', 'child-thread', 'child-turn'));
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
      expect(chunks).toContainEqual(
        expect.objectContaining({ type: 'tool_call_update', refused: true })
      );
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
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
          turnId: TURN_ID,
          tokens: { input: 120, output: 7, cacheRead: 100, cacheWrite: 3 },
          resolvedModel: { id: 'gpt-fake' },
        },
      ]);
    });

    test.each([
      ['new', undefined, false],
      ['resumed', 'existing-thread', false],
      ['forked', 'existing-thread', true],
    ] as const)(
      'a %s thread records the model Codex names, not the requested one',
      async (_label, resumeId, forkSession) => {
        const { provider } = providerWith({ model: 'gpt-answered' });
        const chunks = await run(provider, { model: 'gpt-request', forkSession }, resumeId);
        expect(resultOf(chunks).resolvedModel).toEqual({ id: 'gpt-answered' });
      }
    );

    test('a turn moved to another model records the new one; a subagent’s move does not count', async () => {
      const chunks = await streamOf({
        notifications: [
          modelRerouted('gpt-rerouted'),
          modelRerouted('gpt-child', 'child-thread'),
          agentMessage('done'),
        ],
      });
      expect(resultOf(chunks).resolvedModel).toEqual({ id: 'gpt-rerouted' });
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

    // A v1 subagent's later turn, still running when the parent completes, holds the node
    // open. Codex resets a thread's cumulative total when its context overflows.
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
      expect(results.map(r => r.resolvedModel?.id)).toEqual(['gpt-fake', 'gpt-fake']);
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

    test('a resumed thread gets the same settings a new one would and reports resumed', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-resume-')));
      await writeFile(join(dir, 'mcp.json'), JSON.stringify({ local: { command: 'mcp-server' } }));
      const options: SendQueryOptions = {
        model: 'gpt-request',
        assistantConfig: { webSearchMode: 'live', additionalDirectories: ['/extra'] },
        nodeConfig: { nodeId: 'implement', mcp: 'mcp.json' },
      };
      const { provider, server } = providerWith({
        mcpStatusPages: [[{ name: 'local', pluginId: null, runtimeStatus: 'connected' }]],
      });
      for await (const _ of provider.sendQuery('p', dir, undefined, options)) {
        // consume
      }
      const started = paramsOf(server, 'thread/start');
      const chunks = await Array.fromAsync(
        provider.sendQuery('p', dir, 'existing-thread', options)
      );
      const { threadId, excludeTurns, ...resumed } = paramsOf(server, 'thread/resume') ?? {};
      expect({ threadId, excludeTurns }).toEqual({
        threadId: 'existing-thread',
        excludeTurns: true,
      });
      expect(started).toBeDefined();
      expect(resumed).toEqual(started ?? {});
      expect(resultOf(chunks)).toMatchObject({ sessionId: 'existing-thread', resumed: true });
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

    test('a fork stops at the named turn, which a resumed or new thread never sends', async () => {
      for (const [resumeId, forkSession, method, lastTurnId] of [
        ['existing-thread', true, 'thread/fork', 'turn-3'],
        ['existing-thread', false, 'thread/resume', undefined],
        [undefined, true, 'thread/start', undefined],
      ] as const) {
        const { provider, server } = providerWith();
        const result = resultOf(
          await run(provider, { forkSession, forkAtTurnId: 'turn-3' }, resumeId)
        );
        expect(paramsOf(server, method)?.lastTurnId).toBe(lastTurnId);
        expect(result.turnId).toBe(TURN_ID);
      }
    });

    test('two runs continuing one thread at once each get their own fork', async () => {
      const { provider } = providerWith();
      const runs = await Promise.all(
        [1, 2].map(() => run(provider, { forkSession: true }, 'existing-thread'))
      );
      const ids = runs.map(chunks => resultOf(chunks).sessionId);
      expect(new Set(['existing-thread', ...ids]).size).toBe(3);
    });

    describe.each(['thread/fork', 'thread/resume'] as const)('when Codex refuses %s', method => {
      const refusal = { code: -32600, message: 'no rollout found for thread id x' };
      const refused = async (script: FakeTurnScript) => {
        const { provider, server } = providerWith({
          ...script,
          errors: { [method]: refusal, ...script.errors },
        });
        const result = resultOf(
          await run(provider, { forkSession: method === 'thread/fork' }, 'x')
        );
        return { result, requests: server.processes[0].requests };
      };

      test('a thread in no list is reported gone, with Codex’s refusal as the failure', async () => {
        const { result, requests } = await refused({});
        expect(result.sessionNotFound).toBe(true);
        expect(result.failure?.class).toBe('unknown');
        expect(result.failure?.evidence).toContain(refusal.message);
        expect(result.resumed).toBeUndefined();
        expect(requests.map(r => r.method)).toEqual([
          'initialize',
          method,
          'thread/list',
          'thread/list',
        ]);
        // Codex's default filters leave out other sources, model providers and archived threads.
        const lists = requests.slice(2).map(r => r.params);
        expect(lists.map(params => params.archived)).toEqual([false, true]);
        for (const params of lists) {
          expect(params).toMatchObject({ includedThreadIds: ['x'], modelProviders: [] });
          expect(params.sourceKinds).toContain('exec');
        }
      });

      test.each<[string, FakeTurnScript]>([
        ['is listed', { listedThreads: ['x'] }],
        ['is archived', { archivedThreads: ['x'] }],
        ['cannot be looked up', { errors: { 'thread/list': { code: -32602, message: 'no' } } }],
        // Codex's store was unreadable, so its empty lists say nothing.
        [
          'was refused as an internal error',
          { errors: { [method]: { ...refusal, code: -32603 } } },
        ],
      ])('a thread that %s is not reported gone', async (_label, script) => {
        const { result } = await refused(script);
        expect(result.failure?.evidence).toContain(refusal.message);
        expect(result).not.toHaveProperty('sessionNotFound');
      });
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

    // An AI node withholds the install's home from its agent by blanking it in request env.
    test("the agent gets the request's blank ARCHON_HOME over the host's", async () => {
      expect(process.env.ARCHON_HOME).toBeTruthy();
      const { provider, server } = providerWith();
      await run(provider, { env: { ARCHON_HOME: '' } });
      expect(server.processes[0].env.ARCHON_HOME).toBe('');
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

    test.each([
      [
        'CODEX_API_KEY logs in with the key',
        { CODEX_API_KEY: 'sk-test-key' },
        null,
        { type: 'apiKey', apiKey: 'sk-test-key' },
      ],
      [
        'managed ChatGPT tokens log in in memory',
        { [TOKEN_ENV]: 'chatgpt-access', [ACCOUNT_ENV]: 'acct-1' },
        { experimentalApi: true, requestAttestation: false },
        { type: 'chatgptAuthTokens', accessToken: 'chatgpt-access', chatgptAccountId: 'acct-1' },
      ],
    ])('%s, held only by the process', async (_label, env, capabilities, login) => {
      const { provider, server } = providerWith();
      const chunks = await run(provider, { env });
      expect(resultOf(chunks).failure).toBeUndefined();
      const process0 = server.processes[0];
      expect(process0.args).toEqual(['app-server', '-c', 'cli_auth_credentials_store="ephemeral"']);
      expect(process0.methods.slice(0, 2)).toEqual(['initialize', 'account/login/start']);
      expect(paramsOf(server, 'initialize')?.capabilities).toEqual(capabilities);
      expect(paramsOf(server, 'account/login/start')).toEqual(login);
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

  describe('binary resolution', () => {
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

    test.each([
      ['ENOENT', 'misconfigured'],
      ['EACCES', 'misconfigured'],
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
        {
          type: 'result',
          sessionId: THREAD_ID,
          turnId: TURN_ID,
          resolvedModel: { id: 'gpt-fake' },
        },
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
        // Every unsupported composition is covered in shared/structured-output.test.ts.
        const unsupported = {
          type: 'object',
          properties: { status: { type: 'string' }, message: { type: 'string' } },
          required: ['status', 'message'],
          oneOf: [{ $ref: '#/external' }],
        };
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
        expect(server.processes).toHaveLength(0);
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

    // How codex-cli 0.180.0 ended a turn whose model response stopped at `max_output_tokens`.
    test('a reply cut off at the output limit fails the turn and gives no structured output', async () => {
      const chunks = await streamOf(
        {
          notifications: [agentMessage('{"summary":"par')],
          completion: {
            status: 'failed',
            error: turnError('other', 'Incomplete response returned, reason: max_output_tokens'),
          },
        },
        { outputFormat: { type: 'json_schema', schema } }
      );
      const result = resultOf(chunks);
      expect(result.failure).toBeDefined();
      expect(result.structuredOutput).toBeUndefined();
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

      // The engine would answer `sessionNotFound` by running the finished tool work again.
      test('a final turn whose thread is gone does not report the session gone', async () => {
        const { provider, server } = providerWith(
          scripted(toolTurn, { errors: { 'thread/resume': { code: -32600, message: 'gone' } } })
        );
        const result = resultOf(await run(provider, options('glm-5.3')));
        expect(server.processes[1].methods).toContain('thread/list');
        expect(result.failure).toBeDefined();
        expect(result).not.toHaveProperty('sessionNotFound');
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
        // Sent normalized for OpenAI strict mode.
        expect(paramsOf(server, 'turn/start')?.outputSchema).toMatchObject({
          additionalProperties: false,
          properties: { meta: { additionalProperties: false } },
        });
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
      ['a string', { systemPrompt: 'AAA rules' }, undefined, 'AAA rules\n\n---\n\ntest prompt'],
      [
        'a string[] joined with blank lines',
        { systemPrompt: ['one', 'two'] },
        undefined,
        'one\n\ntwo\n\n---\n\ntest prompt',
      ],
      ['whitespace only', { systemPrompt: '   ' }, undefined, 'test prompt'],
      ['none', {}, undefined, 'test prompt'],
      [
        'appended instructions',
        { appendSystemPrompt: 'extra' },
        undefined,
        'extra\n\n---\n\ntest prompt',
      ],
      [
        'a system prompt replacing appended instructions',
        { appendSystemPrompt: 'extra', systemPrompt: 'replaced' },
        undefined,
        'replaced\n\n---\n\ntest prompt',
      ],
      [
        'a resumed thread',
        { systemPrompt: 'AAA rules' },
        'existing',
        'AAA rules\n\n---\n\ntest prompt',
      ],
    ] as const)('%s', async (_label, options, resume, expected) => {
      expect(await promptSent(options as SendQueryOptions, resume)).toBe(expected);
    });
  });

  describe('MCP config', () => {
    test('passes the node’s MCP file as mcp_servers', async () => {
      const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-provider-mcp-')));
      await writeFile(
        join(dir, 'mcp.json'),
        JSON.stringify({
          figma: {
            type: 'http',
            url: 'http://127.0.0.1:3845/mcp',
            headers: { Authorization: 'Bearer token' },
            startup_timeout_sec: 20,
          },
          local: { command: 'npx', args: ['-y', 'figma-mcp'], env: { TOKEN: 'token' } },
        })
      );
      const { provider, server } = providerWith();
      for await (const _ of provider.sendQuery('p', dir, undefined, {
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
          http_headers: { Authorization: 'Bearer token' },
        },
        local: { command: 'npx', args: ['-y', 'figma-mcp'], env: { TOKEN: 'token' } },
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

    test.each([
      [
        'a configured server Codex still reports live, though the thread config named it',
        { configuredServers: ['posthog'], runtimeStatus: 'connected' as const },
      ],
      // A status a newer Codex might add; the generated union does not have it.
      [
        'a status this Codex version does not list',
        { configuredServers: [], runtimeStatus: 'suspended' as 'disabled' },
      ],
    ])('%s fails as live and undeclared', async (_label, { configuredServers, runtimeStatus }) => {
      const { provider } = providerWith({
        configuredServers,
        mcpStatusPages: [[{ name: 'posthog', pluginId: null, runtimeStatus }]],
      });
      const result = resultOf(await run(provider, node));
      expect(result.failure?.class).toBe('misconfigured');
      expect(result.failure?.evidence).toContain('does not declare: posthog.');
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
      expect(result.resolvedModel).toEqual({ id: 'gpt-fake' });
      // The thread is still reported, so the next attempt can resume it.
      expect(result.sessionId).toBe(THREAD_ID);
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

    test('errors Codex recovered from leave a completed turn clean', async () => {
      const chunks = await streamOf({
        notifications: [errorNotification('Reconnecting... 1/5', true), agentMessage('done')],
      });
      expect(resultOf(chunks)).toEqual({
        type: 'result',
        sessionId: THREAD_ID,
        turnId: TURN_ID,
        resolvedModel: { id: 'gpt-fake' },
      });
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
      expect(warnings.map(w => w.code)).toEqual(['codex.will_retry', 'codex.will_retry']);
      expect(warnings[0].message).toContain('HTTP 503');
      expect(JSON.stringify(warnings)).not.toContain('secret vendor body');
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
        {
          type: 'result',
          sessionId: THREAD_ID,
          turnId: TURN_ID,
          resolvedModel: { id: 'gpt-fake' },
        },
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

test('Codex diagnostics carry binary resolution, in process and over streams', async () => {
  const resolver = spyOn(binaryResolver, 'resolveCodexBinaryWithSource').mockResolvedValue({
    path: process.execPath,
    source: 'config',
  });
  try {
    const request = {
      signal: new AbortController().signal,
      assistantConfig: { codexBinaryPath: process.execPath },
    };
    const direct = await createProvider().diagnose(request);
    expect(await overStreams(createProvider, descriptor).diagnose!(request)).toEqual(direct);
    expect(direct.checks.map(check => [check.id, check.status])).toEqual([['codex-binary', 'ok']]);
    expect(resolver).toHaveBeenCalledWith(process.execPath);
  } finally {
    resolver.mockRestore();
  }
});

test.each([
  [
    'fails to connect',
    { runtimeStatus: 'failed' as const, toolsError: 'spawn ENOENT' },
    'spawn ENOENT',
  ],
  // A status a newer Codex might add; the generated union does not have it.
  [
    'has a status this Codex version does not list',
    { runtimeStatus: 'suspended' as 'connected' },
    'unknown runtime status',
  ],
])(
  'a declared MCP server that %s names the server and blocks turn/start',
  async (_label, status, evidence) => {
    const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'codex-mcp-ready-')));
    const mcp = join(dir, 'mcp.json');
    await writeFile(mcp, JSON.stringify({ declared: { command: 'fixture' } }));
    const { provider, server } = providerWith({
      mcpStatusPages: [[{ name: 'declared', pluginId: null, ...status }]],
    });
    const chunks = await run(provider, { nodeConfig: { nodeId: 'test', mcp } });
    expect(paramsOf(server, 'turn/start')).toBeUndefined();
    expect(resultOf(chunks).failure?.class).toBe('misconfigured');
    expect(resultOf(chunks).failure?.evidence).toContain('declared');
    expect(resultOf(chunks).failure?.evidence).toContain(evidence);
  }
);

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
