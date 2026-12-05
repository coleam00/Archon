// @archon-test-isolated
import { describe, expect, mock, test } from 'bun:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  subtaskSchema,
  subtaskTerminalStatusSchema,
  type ProviderEvent,
} from '@archon/provider-contract';
import type { IWorkflowPlatform } from './deps';
import { getWorkflowEventEmitter } from './event-emitter';
import {
  createAttemptEventSequence,
  createProviderEventHandler,
  type AttemptEventSequence,
} from './provider-events';
import {
  orderProviderEventRecords,
  providerEventEnvelopeSchema,
  providerEventLineSchema,
} from './schemas/provider-event';
import orderFixture from './schemas/provider-event-order.fixture.json';
import type { IWorkflowStore } from './store';
import { createRunToolCallAttention } from './tool-call-attention';

const trackTempRoot = trackTempRoots();

type CreateEvent = IWorkflowStore['createWorkflowEvent'];

async function makeHandler(
  options: {
    configuredMcpServers?: string[];
    attempt?: AttemptEventSequence;
    platform?: IWorkflowPlatform;
  } = {}
): Promise<{
  handler: ReturnType<typeof createProviderEventHandler>;
  rows: Parameters<CreateEvent>[0][];
  sent: string[];
  logDir: string;
}> {
  const rows: Parameters<CreateEvent>[0][] = [];
  const sent: string[] = [];
  const platform: IWorkflowPlatform = {
    sendMessage: mock(async (_conversationId: string, message: string) => {
      sent.push(message);
    }),
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'test',
  };
  const logDir = trackTempRoot(await mkdtemp(join(tmpdir(), 'provider-events-')));
  const handler = createProviderEventHandler({
    toolAttention: createRunToolCallAttention({
      store: {
        setToolCallAttention: mock(async () => true),
        getWorkflowRun: mock(async () => null),
      },
      runId: 'run-1',
    }).createStream({
      reportedBackgroundWork: false,
      nodeId: 'node-1',
      provider: 'test',
      thresholdMs: 0,
      env: {},
    }),
    stallMessages: { refused: async () => undefined },
    store: {
      createWorkflowEvent: mock(async (event: Parameters<CreateEvent>[0]) => {
        rows.push(event);
      }),
    },
    platform: options.platform ?? platform,
    conversationId: 'conv-1',
    messageContext: {},
    logDir,
    runId: 'run-1',
    nodeId: 'node-1',
    stepName: 'node-1',
    attempt: options.attempt ?? createAttemptEventSequence('attempt-1'),
    configuredMcpServers: new Set(options.configuredMcpServers),
    onMessageText: async () => undefined,
  });
  return { handler, rows, sent, logDir };
}

describe('createProviderEventHandler', () => {
  test.each(['stream', 'batch'] as const)(
    'records and emits tools before forwarding them in %s mode',
    async mode => {
      const actions: string[] = [];
      const forwarded: unknown[] = [];
      const { handler, rows, logDir } = await makeHandler({
        platform: {
          getStreamingMode: () => mode,
          getPlatformType: () => 'test',
          sendMessage: async () => {
            actions.push('formatted');
          },
          sendStructuredEvent: async (_conversationId, event) => {
            actions.push(`structured:${event.type}`);
            forwarded.push(event);
          },
        },
      });
      const recordedCounts: number[] = [];
      const emitted: ProviderEvent[] = [];
      const unsubscribe = getWorkflowEventEmitter().subscribe(event => {
        if (event.type !== 'provider_event' || event.runId !== 'run-1') return;
        recordedCounts.push(rows.length);
        emitted.push(event.event);
        actions.push(`emitted:${event.event.type}`);
      });
      const update: ProviderEvent = {
        type: 'tool_call_update',
        toolCallId: 'a',
        status: 'failed',
        refused: true,
        output: 'Provider policy denied this call',
      };
      try {
        await handler.handle({ type: 'tool_call', toolCallId: 'a', name: 'Read' });
        await handler.handle(update);
      } finally {
        unsubscribe();
      }
      expect(recordedCounts).toEqual([1, 2]);
      const stored = rows.map(row => providerEventEnvelopeSchema.parse(row.data).event);
      const transcript = (await readFile(join(logDir, 'run-1.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => providerEventLineSchema.parse(JSON.parse(line)).event);
      expect(stored[1]).toEqual(update);
      expect(emitted).toEqual(stored);
      expect(transcript).toEqual(stored);
      expect(forwarded).toEqual(mode === 'stream' ? stored : []);
      expect(actions).toEqual(
        mode === 'stream'
          ? [
              'emitted:tool_call',
              'formatted',
              'structured:tool_call',
              'emitted:tool_call_update',
              'structured:tool_call_update',
            ]
          : ['emitted:tool_call', 'emitted:tool_call_update']
      );
    }
  );

  test('typed open tools stay live until their own terminal update', async () => {
    const { handler } = await makeHandler();
    await handler.handle({ type: 'tool_call', toolCallId: 'a', name: 'Bash' });
    await handler.handle({ type: 'tool_call', toolCallId: 'b', name: 'Bash' });
    await handler.handle({ type: 'tool_call_update', toolCallId: 'a', status: 'completed' });
    await handler.handle({ type: 'tool_call_update', toolCallId: 'unknown', status: 'cancelled' });
    expect(handler.hasOpenTools()).toBe(true);
    await handler.handle({ type: 'tool_call_update', toolCallId: 'b', status: 'failed' });
    expect(handler.hasOpenTools()).toBe(false);
  });

  test('keeps every contract non-terminal status live and removes only terminal statuses', async () => {
    const { handler } = await makeHandler();
    const terminalStatuses: ReadonlySet<string> = new Set(subtaskTerminalStatusSchema.options);
    for (const status of subtaskSchema.shape.status.options) {
      await handler.handle({ type: 'subtask', taskId: status, status });
      expect(handler.liveSubtaskIds().includes(status)).toBe(!terminalStatuses.has(status));
    }
    for (const status of subtaskTerminalStatusSchema.options) {
      await handler.handle({ type: 'subtask', taskId: 'running', status });
      expect(handler.liveSubtaskIds()).not.toContain('running');
      await handler.handle({ type: 'subtask', taskId: 'running', status: 'running' });
    }
  });

  test('records only what the provider reported, with no engine-made completion', async () => {
    const { handler, rows } = await makeHandler();

    await handler.handle({ type: 'tool_call', toolCallId: 'a', name: 'Read' });
    await handler.handle({ type: 'tool_call', toolCallId: 'b', name: 'Read' });
    await handler.handle({ type: 'tool_call_update', toolCallId: 'b', status: 'cancelled' });
    await handler.handle({ type: 'agent_message_chunk', text: 'done' });

    // Tool `a` never closed: nothing records an `unknown` completion for it.
    expect(rows.map(row => providerEventEnvelopeSchema.parse(row.data).event)).toEqual([
      { type: 'tool_call', toolCallId: 'a', name: 'Read' },
      { type: 'tool_call', toolCallId: 'b', name: 'Read' },
      { type: 'tool_call_update', toolCallId: 'b', status: 'cancelled' },
      { type: 'agent_message_chunk', text: 'done' },
    ]);
  });

  test('a second stream pass of one attempt numbers on from the first', async () => {
    const attempt = createAttemptEventSequence('attempt-9');
    const first = await makeHandler({ attempt });
    const reask = await makeHandler({ attempt });
    await first.handler.handle({ type: 'agent_message_chunk', text: 'one' });
    await first.handler.handle({ type: 'agent_message_chunk', text: 'two' });
    await reask.handler.handle({ type: 'agent_message_chunk', text: 'three' });

    expect(
      [...first.rows, ...reask.rows].map(row => {
        const { attemptId, seq } = providerEventEnvelopeSchema.parse(row.data);
        return [attemptId, seq];
      })
    ).toEqual([
      ['attempt-9', 0],
      ['attempt-9', 1],
      ['attempt-9', 2],
    ]);
  });

  test('sends a warning to the platform with a ⚠️ prefix', async () => {
    const { handler, sent } = await makeHandler();

    await handler.handle({
      type: 'warning',
      code: 'pi.extension_notify',
      message: 'Open the link',
    });

    expect(sent).toEqual(['⚠️ Open the link']);
  });

  test('streams a titled tool call under its name, with the title case intact (#3575 regression)', async () => {
    const sent: string[] = [];
    const platform: IWorkflowPlatform = {
      sendMessage: mock(async (_conversationId: string, message: string) => {
        sent.push(message);
      }),
      getStreamingMode: () => 'stream',
      getPlatformType: () => 'test',
    };
    const { handler } = await makeHandler({ platform });

    await handler.handle({
      type: 'tool_call',
      toolCallId: 'a',
      name: 'Bash',
      title: 'cat "$U"/status.json',
      rawInput: { command: 'cat "$U"/status.json' },
    });

    expect(sent).toEqual(['🔧 BASH\ncat "$U"/status.json']);
  });

  test('surfaces a failed MCP server only when the node configured it', async () => {
    const { handler, sent } = await makeHandler({ configuredMcpServers: ['github'] });

    await handler.handle({ type: 'mcp_server_status', server: 'plugin-mcp', status: 'failed' });
    await handler.handle({
      type: 'mcp_server_status',
      server: 'github',
      status: 'needs_auth',
      error: 'token expired',
    });

    expect(sent).toEqual(['MCP server connection failed: github (needs_auth): token expired']);
  });
});

describe('provider-event record order', () => {
  // The console runs the same fixture against its own merge (it cannot import this).
  test('matches the shared ordering fixture', () => {
    expect(orderProviderEventRecords(orderFixture.input)).toEqual(orderFixture.expected);
  });
});
