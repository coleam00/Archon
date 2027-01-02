import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';

// Mock logger before importing any module that transitively imports @archon/paths
const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(function (this: unknown) {
    return this;
  }),
  bindings: mock(() => ({ module: 'test' })),
  isLevelEnabled: mock(() => true),
  level: 'info' as const,
};

mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

import { RESERVED_CHAT_PLATFORMS } from '@archon/chat-contract/descriptor';
import { WebAdapter } from './web';
import { SSETransport, type SSEWriter } from './web/transport';
import { MessagePersistence } from './web/persistence';
import { WorkflowEventBridge } from './web/workflow-bridge';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import type { Conversation } from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';

const mockAddMessage = mock<
  (...args: Parameters<typeof import('@archon/core/db/messages')['addMessage']>) => Promise<void>
>(async () => {});
mock.module('@archon/core/db/messages', () => ({
  addMessage: mockAddMessage,
  listMessages: mock(async () => []),
  getRecentWorkflowResultMessages: mock(async () => []),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAdapter(persistence?: MessagePersistence): {
  adapter: WebAdapter;
  emitted: string[];
  appendToolResultCalls: unknown[][];
  bridge: WorkflowEventBridge;
} {
  const emitted: string[] = [];
  const appendToolResultCalls: unknown[][] = [];

  const mockTransport = {
    emit: mock(async (_id: string, event: string) => {
      emitted.push(event);
    }),
    stop: mock(() => {}),
  } as unknown as SSETransport;

  const mockPersistence = {
    appendToolResult: mock((_id: string, toolCallId: string, output: string, duration: number) => {
      appendToolResultCalls.push([_id, toolCallId, output, duration]);
    }),
    appendToolCall: mock(() => {}),
    appendText: mock(() => {}),
    flush: mock(async () => {}),
  } as unknown as MessagePersistence;

  const mockBridge = {
    setStepTransitionCallback: mock(() => {}),
    start: mock(() => {}),
    stop: mock(() => {}),
    bridgeWorkerEvents: mock(() => () => {}),
  } as unknown as WorkflowEventBridge;

  const adapter = new WebAdapter(mockTransport, persistence ?? mockPersistence, mockBridge);
  return { adapter, emitted, appendToolResultCalls, bridge: mockBridge };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockAddMessage.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.error.mockClear();
});

test('WebAdapter supports durable conversation project detachment', () => {
  expect(makeAdapter().adapter.capabilities.canDetachProject).toBe(true);
});

test('structured events retain their wire bytes and emission order', async () => {
  const { adapter, emitted } = makeAdapter();
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call',
      toolCallId: 'call',
      name: 'Bash',
    });
    await adapter.sendStructuredEvent('conv-1', { type: 'system_status', content: 'Working' });
    await adapter.sendStructuredEvent('conv-1', {
      type: 'workflow_dispatch',
      workerConversationId: 'worker',
      workflowName: 'build',
    });
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call_update',
      toolCallId: 'call',
      status: 'failed',
      exitCode: 1,
      output: 'error',
    });
    await adapter.sendStructuredEvent('conv-1', { type: 'result', sessionId: 'private' });
    expect(emitted).toEqual([
      '{"type":"tool_call","toolCallId":"call","name":"Bash","input":{},"timestamp":1000}',
      '{"type":"system_status","content":"Working","timestamp":1000}',
      '{"type":"workflow_dispatch","workerConversationId":"worker","workflowName":"build","timestamp":1000}',
      '{"type":"tool_result","toolCallId":"call","name":"Bash","output":"error","status":"failed","exitCode":1,"duration":0,"timestamp":1000}',
    ]);
  } finally {
    clock.mockRestore();
  }
});

test('structured tool calls and results survive the persistence flush', async () => {
  using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
    id: 'db-1',
  } as Conversation);
  const persistence = new MessagePersistence(async () => {});
  const { adapter } = makeAdapter(persistence);
  await adapter.sendStructuredEvent('conv-1', {
    type: 'tool_call',
    toolCallId: 'a',
    name: 'Bash',
    rawInput: { command: 'echo a' },
  });
  await adapter.sendStructuredEvent('conv-1', {
    type: 'tool_call',
    toolCallId: 'b',
    name: 'Bash',
    rawInput: { command: 'echo b' },
  });
  await adapter.sendStructuredEvent('conv-1', {
    type: 'tool_call_update',
    toolCallId: 'b',
    status: 'failed',
    exitCode: 1,
    output: 'out-b',
  });
  await adapter.sendStructuredEvent('conv-1', {
    type: 'tool_call_update',
    toolCallId: 'a',
    status: 'completed',
    output: 'out-a',
  });
  await persistence.flush('conv-1', 'final');
  expect(mockAddMessage).toHaveBeenCalledTimes(1);
  expect(mockAddMessage).toHaveBeenCalledWith('db-1', 'assistant', '', {
    toolCalls: [
      {
        name: 'Bash',
        input: { command: 'echo a' },
        output: 'out-a',
        status: 'completed',
        duration: expect.any(Number),
      },
      {
        name: 'Bash',
        input: { command: 'echo b' },
        output: 'out-b',
        status: 'failed',
        exitCode: 1,
        duration: expect.any(Number),
      },
    ],
  });
});

describe('WebAdapter.sendStructuredEvent — provider results', () => {
  test('does not emit a provider session id on SSE', async () => {
    const { adapter, emitted } = makeAdapter();
    const sessionId = 'provider-session-3597-resumable-conversation';

    await adapter.sendStructuredEvent('conv-1', { type: 'result', sessionId });

    expect(emitted.join('\n')).not.toContain(sessionId);
    expect(emitted).toEqual([]);
  });
});

describe('WebAdapter.sendStructuredEvent — tool results', () => {
  test.each(['patch text', 0, false, null, ['a', 1]].map(input => [input] as const))(
    'streams non-object tool input %j unchanged',
    async input => {
      const { adapter, emitted } = makeAdapter();
      await adapter.sendStructuredEvent('conv-1', {
        type: 'tool_call',
        toolCallId: 'patch',
        name: 'apply_patch',
        rawInput: input,
      });
      expect(JSON.parse(emitted[0]!)).toMatchObject({ type: 'tool_call', input });
    }
  );

  test('pairs results by id when two tools with the same name run concurrently', async () => {
    const { adapter, emitted, appendToolResultCalls } = makeAdapter();

    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call',
      toolCallId: 'a',
      name: 'Bash',
      rawInput: { command: 'sleep 2' },
    });
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call',
      toolCallId: 'b',
      name: 'Bash',
      rawInput: { command: 'echo b' },
    });
    // The later call finishes first.
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call_update',
      toolCallId: 'b',
      status: 'failed',
      exitCode: 1,
      output: 'out-b',
    });
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call_update',
      toolCallId: 'a',
      status: 'completed',
      output: 'out-a',
    });

    const results = emitted
      .map(
        e => JSON.parse(e) as { type: string; toolCallId?: string; name?: string; output?: string }
      )
      .filter(e => e.type === 'tool_result');
    expect(results).toEqual([
      expect.objectContaining({
        toolCallId: 'b',
        name: 'Bash',
        output: 'out-b',
        status: 'failed',
        exitCode: 1,
      }),
      expect.objectContaining({ toolCallId: 'a', name: 'Bash', output: 'out-a' }),
    ]);
    expect(appendToolResultCalls.map(c => [c[1], c[2]])).toEqual([
      ['b', 'out-b'],
      ['a', 'out-a'],
    ]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});

describe('WebAdapter.sendMessage — text event category', () => {
  test('carries the metadata category on the text event', async () => {
    const { adapter, emitted } = makeAdapter();

    await adapter.sendMessage('conv-1', '🚀 Dispatching workflow: **plan**', {
      category: 'workflow_dispatch_status',
      segment: 'new',
    });

    expect(emitted.length).toBe(1);
    const parsed = JSON.parse(emitted[0]!) as { type: string; category?: string };
    expect(parsed.type).toBe('text');
    expect(parsed.category).toBe('workflow_dispatch_status');
  });

  test('omits the category key entirely for agent prose', async () => {
    const { adapter, emitted } = makeAdapter();

    await adapter.sendMessage('conv-1', 'ordinary assistant text');

    expect(emitted.length).toBe(1);
    const parsed = JSON.parse(emitted[0]!) as Record<string, unknown>;
    expect('category' in parsed).toBe(false);
  });

  test('still suppresses structurally-handled categories rather than emitting them', async () => {
    const { adapter, emitted } = makeAdapter();

    await adapter.sendMessage('conv-1', 'formatted tool call', {
      category: 'tool_call_formatted',
    });
    await adapter.sendMessage('conv-1', '📍 repo @ `branch`', {
      category: 'isolation_context',
    });

    expect(emitted.length).toBe(0);
  });
});

test('background preparation bridges the worker and releases the bridge before awaited lock flush', async () => {
  const { adapter, bridge: workflowBridge } = makeAdapter();
  const calls: string[] = [];
  const bridge = spyOn(workflowBridge, 'bridgeWorkerEvents').mockImplementation(() => () => {
    calls.push('unsubscribe');
  });
  let release: () => void = () => {};
  const lock = spyOn(adapter, 'emitLockEvent').mockImplementation(async () => {
    await new Promise<void>(resolve => {
      release = resolve;
    });
    calls.push('lock');
  });
  const finish = await adapter.prepareBackgroundConversation({
    workerConversationId: 'worker',
    parentConversationId: 'parent',
  });
  expect(bridge).toHaveBeenCalledWith('worker', 'parent');
  const finished = finish();
  expect(calls).toEqual(['unsubscribe']);
  expect(lock).toHaveBeenCalledWith('worker', false);
  release();
  await finished;
  expect(calls).toEqual(['unsubscribe', 'lock']);
});

test('the end of a turn says the reply is stored before it releases the lock', async () => {
  using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
    id: 'db-1',
  } as Conversation);
  const transport = new SSETransport();
  const { bridge } = makeAdapter();
  const adapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    bridge
  );
  const received: { type: string; stored: number }[] = [];
  adapter.registerStream('conv-1', {
    closed: false,
    close: async () => {},
    writeSSE: async ({ data }) => {
      received.push({ type: JSON.parse(data).type, stored: mockAddMessage.mock.calls.length });
    },
  });

  await adapter.sendMessage('conv-1', 'the reply');
  await adapter.emitLockEvent('conv-1', false);

  expect(received).toEqual([
    { type: 'text', stored: 0 },
    { type: 'messages_stored', stored: 1 },
    { type: 'conversation_lock', stored: 1 },
  ]);
});

describe('a conversation saved while tools run', () => {
  const calls = [
    { toolCallId: 'a', output: 'REAL OUTPUT', exitCode: 1 },
    { toolCallId: 'b', output: 'OTHER OUTPUT', exitCode: 2 },
  ];
  test.each([
    ['the periodic save', 1],
    ['the periodic save', 2],
    ['a result card', 1],
    ['a result card', 2],
  ] as const)('%s keeps how each of %i running tools ended', async (save, count) => {
    using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
      id: 'db-1',
    } as Conversation);
    const persistence = new MessagePersistence(async () => {});
    const { adapter } = makeAdapter(persistence);
    const running = calls.slice(0, count);
    const end = ({ toolCallId, output, exitCode }: (typeof calls)[number]): Promise<void> =>
      adapter.sendStructuredEvent('conv-1', {
        type: 'tool_call_update',
        toolCallId,
        status: 'failed',
        exitCode,
        output,
      });

    await adapter.sendMessage('conv-1', 'Running.');
    for (const { toolCallId } of running)
      await adapter.sendStructuredEvent('conv-1', { type: 'tool_call', toolCallId, name: 'Bash' });
    // With two, the second has ended by the save: the first is the one still running.
    for (const call of running.slice(1)) await end(call);
    if (save === 'the periodic save') await persistence.flushAll('interim');
    else await adapter.sendMessage('conv-1', 'Done: r-1', { category: 'workflow_result' });
    await end(calls[0]!);
    await adapter.sendMessage('conv-1', 'It failed.');
    await adapter.emitLockEvent('conv-1', false);

    expect(mockAddMessage.mock.calls.map(call => call[2])).toEqual([
      ...(save === 'a result card' ? ['Done: r-1'] : []),
      'Running.',
      'It failed.',
    ]);
    expect(mockAddMessage.mock.calls.at(-2)?.[3]).toMatchObject({
      toolCalls: running.map(({ output, exitCode }) => ({ output, status: 'failed', exitCode })),
    });
  });
});

test.each([
  ['the end of the turn', (adapter: WebAdapter) => adapter.emitLockEvent('conv-1', false)],
  ['shutdown', (adapter: WebAdapter) => adapter.stop()],
] as const)('a tool call that never got a result is stored at %s', async (_when, end) => {
  using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
    id: 'db-1',
  } as Conversation);
  const { adapter } = makeAdapter(new MessagePersistence(async () => {}));
  await adapter.sendMessage('conv-1', 'Running.');
  await adapter.sendStructuredEvent('conv-1', { type: 'tool_call', toolCallId: 'a', name: 'Bash' });

  await end(adapter);

  expect(mockAddMessage.mock.calls).toEqual([
    [
      'db-1',
      'assistant',
      'Running.',
      { toolCalls: [{ name: 'Bash', input: {}, duration: expect.any(Number) }] },
    ],
  ]);
});

test('a start announced after the turn is stored, and said to be, with no further save', async () => {
  using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
    id: 'db-1',
  } as Conversation);
  const saved = Promise.withResolvers<string>();
  const persistence = new MessagePersistence(async (_id, event) => saved.resolve(event));
  const { adapter } = makeAdapter(persistence);
  await adapter.emitLockEvent('conv-1', false);

  await adapter.sendMessage('conv-1', 'Started r-1', {
    category: 'workflow_dispatch_status',
    segment: 'new',
  });

  expect(JSON.parse(await saved.promise).type).toBe('messages_stored');
  expect(mockAddMessage.mock.calls.map(call => call[2])).toEqual(['Started r-1']);
});

test("the end of a run's node saves the worker's messages and says so", async () => {
  using _row = spyOn(conversationDb, 'getConversationByPlatformId').mockResolvedValue({
    id: 'db-1',
  } as Conversation);
  const transport = new SSETransport();
  const adapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    new WorkflowEventBridge(transport)
  );
  const saved = Promise.withResolvers<unknown[][]>();
  adapter.registerStream('worker', {
    closed: false,
    close: async () => {},
    writeSSE: async ({ data }) => {
      if (JSON.parse(data).type === 'messages_stored') saved.resolve(mockAddMessage.mock.calls);
    },
  });
  const emitter = getWorkflowEventEmitter();
  await adapter.start();
  emitter.registerRun('run-1', 'worker');
  try {
    await adapter.prepareBackgroundConversation({
      workerConversationId: 'worker',
      parentConversationId: 'parent',
    });
    await adapter.sendMessage('worker', 'node output');
    emitter.emit({ type: 'node_completed', runId: 'run-1', nodeId: 'build', nodeName: 'build' });

    expect(await saved.promise).toEqual([['db-1', 'assistant', 'node output', {}]]);
  } finally {
    emitter.unregisterRun('run-1');
    await adapter.stop();
  }
});

describe('WebAdapter.removeStream — tool tracking', () => {
  test('a stale writer disconnecting after a replacement registers keeps tool tracking', async () => {
    const transport = new SSETransport();
    const emitted: string[] = [];
    const makeWriter = (): SSEWriter => ({
      writeSSE: mock(async ({ data }: { data: string }) => {
        emitted.push(data);
      }),
      close: mock(async () => {}),
      closed: false,
    });
    const persistence = {
      appendToolResult: mock(() => {}),
      appendToolCall: mock(() => {}),
      appendText: mock(() => {}),
      flush: mock(async () => {}),
    } as unknown as MessagePersistence;
    const bridge = {
      setStepTransitionCallback: mock(() => {}),
      start: mock(() => {}),
      stop: mock(() => {}),
      bridgeWorkerEvents: mock(() => () => {}),
    } as unknown as WorkflowEventBridge;
    const adapter = new WebAdapter(transport, persistence, bridge);

    const stale = makeWriter();
    const replacement = makeWriter();
    adapter.registerStream('conv-1', stale);
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call',
      toolCallId: 'a',
      name: 'Bash',
      rawInput: {},
    });
    adapter.registerStream('conv-1', replacement);
    adapter.removeStream('conv-1', stale);
    await adapter.sendStructuredEvent('conv-1', {
      type: 'tool_call_update',
      toolCallId: 'a',
      status: 'completed',
      output: 'done',
    });

    expect(mockLogger.warn).not.toHaveBeenCalled();
    const result = emitted
      .map(e => JSON.parse(e) as { type: string; name?: string })
      .find(e => e.type === 'tool_result');
    expect(result?.name).toBe('Bash');
  });
});

test('the Web platform identity is reserved from chat plugins', () => {
  expect(RESERVED_CHAT_PLATFORMS.get(WebAdapter.prototype.getPlatformType())).toBeDefined();
});
