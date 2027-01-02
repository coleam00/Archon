import { expect, test, spyOn } from 'bun:test';
import {
  PluginRpc,
  PluginProtocolError,
  PluginRemoteError,
  streamPair,
} from '@archon/provider-contract/plugin';
import {
  serveChat,
  connectChat,
  ChatStartError,
  chatActorSchema,
  chatPluginDescriptorSchema,
  chatRunEventSchema,
  chatRunActionSchema,
  type ChatContext,
  type ChatRunActionResponse,
  type ChatRunEvent,
  type ChatAttentionNoticeRequest,
  type ChatRunAction,
} from './index';
import { runChatConformance, type ChatConformanceFixture } from './conformance';
import { descriptor } from './fixtures/descriptor';

const fileDescriptor = {
  ...descriptor,
  capabilities: { ...descriptor.capabilities, files: true as const },
};

async function fixture(startError?: Error): Promise<
  Required<ChatConformanceFixture> & {
    sent: string[];
    events: ChatRunEvent[];
    footers: number[];
    notices: ChatAttentionNoticeRequest[];
  }
> {
  let ctx: ChatContext | undefined;
  let corruptInbound = false;
  let failRender = false;
  let rendered = (): void => {};
  const sent: string[] = [];
  const events: ChatRunEvent[] = [];
  const footers: number[] = [];
  const notices: ChatAttentionNoticeRequest[] = [];
  const pair = streamPair();
  const writer = pair.provider.writable.getWriter();
  const stopped = serveChat(
    {
      descriptor: fileDescriptor,
      async start(context) {
        if (startError) throw startError;
        ctx = context;
      },
      async send(params) {
        sent.push(params.text);
      },
      async readFile({ id, maxBytes }) {
        const content = Buffer.from('fixture file');
        // `careless` ignores the limit, which a plugin must not do.
        if (content.length > maxBytes && id !== 'careless')
          return { status: 'unavailable', message: 'too large' };
        const data = content.toString('base64');
        return { status: 'read', name: 'a.txt', mimeType: 'text/plain', data };
      },
      async resultFooter(params) {
        footers.push(params.cost ?? 0);
      },
      async attentionNotice(params) {
        notices.push(params);
        return { conversationId: `notice-${String(notices.length)}` };
      },
      onRunEvent(event) {
        events.push(event);
        if (failRender) {
          failRender = false;
          rendered();
          throw new Error('fixture render failure');
        }
      },
    },
    {
      readable: pair.provider.readable,
      writable: new WritableStream({
        async write(value) {
          if (corruptInbound) {
            corruptInbound = false;
            const message = JSON.parse(new TextDecoder().decode(value));
            message.params.sender = {};
            value = new TextEncoder().encode(JSON.stringify(message) + '\n');
          }
          await writer.write(value);
        },
        async close() {
          await writer.close();
        },
      }),
    }
  );
  const chat = await connectChat(pair.host, fileDescriptor);
  function context(): ChatContext {
    if (!ctx) throw new Error('fixture not started');
    return ctx;
  }
  return {
    chat,
    stopped,
    sent,
    events,
    footers,
    notices,
    inbound: message => context().inbound(message),
    runAction: action => context().runAction(action),
    malformedInbound() {
      corruptInbound = true;
      return context().inbound({
        conversationId: 'fixture',
        text: '',
        sender: { platformUserId: 'allowed' },
      });
    },
    failNextRunEvent() {
      failRender = true;
      return new Promise(resolve => {
        rendered = resolve;
      });
    },
  };
}

test('bidirectional requests preserve messages, every action result, send, footer and run events', async () => {
  const f = await fixture();
  const received: unknown[] = [];
  f.chat.onInbound(message => {
    received.push(message);
    return message.sender.platformUserId === 'allowed'
      ? { status: 'accepted' }
      : { status: 'rejected', reason: 'not_allowed' };
  });
  let response: ChatRunActionResponse = { status: 'rejected', reason: 'not_allowed' };
  f.chat.onRunAction(action => {
    received.push(action);
    return response;
  });
  try {
    await f.chat.start();
    const message = {
      conversationId: 'thread',
      parentConversationId: 'channel',
      text: 'whole message',
      threadContext: 'history',
      sender: { platformUserId: 'allowed', displayName: 'Name' },
    };
    expect(await f.inbound(message)).toEqual({ status: 'accepted' });
    expect(received[0]).toEqual(message);
    expect(await f.inbound({ ...message, sender: { platformUserId: 'denied' } })).toEqual({
      status: 'rejected',
      reason: 'not_allowed',
    });
    const responses: ChatRunActionResponse[] = [
      { status: 'done', result: { kind: 'answered', resumed: true } },
      { status: 'done', result: { kind: 'resumed', resumed: false } },
      { status: 'done', result: { kind: 'stopping', cascadeFailures: 0 } },
      {
        status: 'done',
        result: {
          kind: 'stopped',
          pid: 123,
          cleanupWarnings: ['cleanup failed'],
          cascadeFailures: 2,
          blockedParentRunId: 'parent',
        },
      },
      { status: 'rejected', reason: 'not_allowed' },
      { status: 'forbidden', message: 'Only the starter or an admin' },
      { status: 'refused', message: 'No live owner answered', abandonHint: 'abandon run' },
    ];
    for (const result of responses) {
      response = result;
      expect(await f.runAction({ action: 'cancel', runId: 'run', sender: message.sender })).toEqual(
        result
      );
    }
    const actions: ChatRunAction[] = [
      {
        action: 'answer',
        ref: 'run:pause',
        sender: message.sender,
        choose: ['a', 'b'],
        text: 'why',
      },
      { action: 'answer', ref: 'run:pause', sender: message.sender, recommended: true },
      { action: 'resume', runId: 'run', sender: message.sender },
    ];
    for (const action of actions) {
      await f.runAction(action);
      expect(received.at(-1)).toEqual(action);
    }
    const notices: ChatAttentionNoticeRequest[] = [
      {
        destination: 'ops',
        notice: {
          type: 'attention',
          runId: 'run',
          workflowName: 'nightly',
          nodeId: 'hold',
          pauseId: 'pause',
          ref: 'run:pause',
          message: 'Pick',
          form: 'multi_select',
          options: [{ id: 'a', label: 'A' }, { id: 'b' }],
        },
      },
      {
        destination: 'ops',
        conversationId: 'notice-1',
        notice: {
          type: 'terminal',
          runId: 'run',
          workflowName: 'nightly',
          status: 'failed',
          authoredOutcome: 'failed',
          totalCostUsd: 0.5,
        },
      },
      {
        destination: 'ops',
        notice: {
          type: 'stalled',
          runId: 'run',
          workflowName: 'nightly',
          nodeId: 'inspect',
          // A time may leave out its seconds.
          quietSince: '2026-12-07T02:36Z',
          tools: ['shell'],
        },
      },
    ];
    for (const [index, notice] of notices.entries())
      expect(await f.chat.attentionNotice(notice)).toEqual({
        conversationId: `notice-${String(index + 1)}`,
      });
    expect(f.notices).toEqual(notices);
    const text = '🦊'.repeat(20000);
    await f.chat.send({
      conversationId: 'thread',
      text,
      metadata: { category: 'workflow_result' },
    });
    await f.chat.resultFooter({
      conversationId: 'thread',
      cost: 0.02,
      tokens: { input: 1, output: 2 },
    });
    const event: ChatRunEvent = {
      type: 'node_state',
      runId: 'run',
      nodeId: 'build',
      nodeName: 'Build',
      state: 'completed',
      durationMs: 10,
    };
    await f.chat.runEvent(event);
    await f.chat.send({ conversationId: 'thread', text: 'barrier' });
    expect(f.sent).toEqual([text, 'barrier']);
    expect(f.footers).toEqual([0.02]);
    expect(f.events).toEqual([event]);
  } finally {
    await f.chat.close();
    await f.stopped;
  }
});

test('conformance exercises malformed traffic, rendering containment and graceful closure', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await runChatConformance(() => fixture())).toEqual([]);
    expect(log).toHaveBeenCalledWith('Chat plugin test-chat: failed to render terminal');
  } finally {
    log.mockRestore();
  }
});

test('start failures retain typed retry policy and unclassified errors fail non-retryably', async () => {
  for (const retryable of [true, false]) {
    const f = await fixture(new ChatStartError('missing config', retryable));
    try {
      await expect(f.chat.start()).rejects.toMatchObject({
        name: 'ChatStartError',
        retryable,
        message: 'missing config',
      });
    } finally {
      await f.chat.close();
      await f.stopped;
    }
    expect(await runChatConformance(() => fixture(new ChatStartError('typed', retryable)))).toEqual(
      []
    );
  }
  const f = await fixture(new Error('native failure detail'));
  try {
    await expect(f.chat.start()).rejects.toMatchObject({
      retryable: false,
      message: 'native failure detail',
    });
  } finally {
    await f.chat.close();
    await f.stopped;
  }
});

// The capability went when every chat start became a detached run (#6955). A plugin built
// before then still declares it; the host ignores it.
test('a plugin that still declares defaultWorkflowDispatch connects, and the host ignores it', async () => {
  const legacy = {
    ...descriptor,
    capabilities: { ...descriptor.capabilities, defaultWorkflowDispatch: 'foreground' },
  };
  const pair = streamPair();
  const peer = new PluginRpc(pair.provider);
  peer.handle('initialize', () => legacy);
  const chat = await connectChat(pair.host, legacy as typeof descriptor);
  try {
    expect(chat.descriptor.capabilities).toEqual(descriptor.capabilities);
  } finally {
    await chat.close();
    await peer.close();
  }
});

// The field went when chat lost its `/workflow` command (#8933). A receipt written before then
// has it; one written by this version does not.
for (const receipt of ['with', 'without'] as const) {
  test(`a plugin that still declares workflowCommand works, from a receipt ${receipt} the field`, async () => {
    const legacy = { ...descriptor, workflowCommand: { prefix: '/archon-workflow ' } };
    const pair = streamPair();
    const peer = new PluginRpc(pair.provider);
    const sent: unknown[] = [];
    peer.handle('initialize', () => legacy);
    peer.handle('chat/start', () => ({}));
    peer.handle('chat/send', params => {
      sent.push(params);
      return {};
    });
    const chat = await connectChat(pair.host, receipt === 'with' ? legacy : descriptor);
    try {
      expect(chat.descriptor).toEqual(descriptor);
      const received: unknown[] = [];
      chat.onInbound(message => {
        received.push(message);
        return { status: 'accepted' };
      });
      chat.onRunAction(action => {
        received.push(action);
        return { status: 'done', result: { kind: 'resumed', resumed: true } };
      });
      await chat.start();
      const reply = { conversationId: 'thread', text: 'reply' };
      await chat.send(reply);
      expect(sent).toEqual([reply]);
      const sender = { platformUserId: 'user' };
      const message = { conversationId: 'thread', text: '/status', sender };
      const action = { action: 'resume', runId: 'run', sender };
      expect(await peer.request('chat/inbound', message)).toEqual({ status: 'accepted' });
      expect(await peer.request('chat/run_action', action)).toMatchObject({ status: 'done' });
      expect(received).toEqual([message, action]);
    } finally {
      await chat.close();
      await peer.close();
    }
  });
}

test('descriptor comparison checks version, policy and capabilities regardless of key order', async () => {
  for (const changed of [
    { ...descriptor, version: '2' },
    { ...descriptor, policy: { workspaceRetention: 'retain' } },
    {
      ...descriptor,
      capabilities: { runEvents: true },
    },
    {
      ...descriptor,
      capabilities: { resultFooter: true },
    },
  ]) {
    const pair = streamPair();
    const peer = new PluginRpc(pair.provider);
    peer.handle('initialize', () => changed);
    try {
      await expect(connectChat(pair.host, descriptor)).rejects.toBeInstanceOf(PluginProtocolError);
      await peer.done;
    } finally {
      await peer.close();
    }
  }
  const pair = streamPair();
  const peer = new PluginRpc(pair.provider);
  const { policy, ...rest } = descriptor;
  peer.handle('initialize', () => ({ policy, ...rest }));
  const chat = await connectChat(pair.host, descriptor);
  await chat.close();
  await peer.done;
  await peer.close();
});

test('malformed reply payloads reject the call and leave the connection usable', async () => {
  const pair = streamPair();
  const peer = new PluginRpc(pair.provider);
  peer.handle('initialize', () => descriptor);
  peer.handle('chat/start', () => {
    throw new PluginRemoteError(-32000, 'failure', { retryable: 'yes' });
  });
  let malformed = true;
  peer.handle('chat/send', () => {
    if (malformed) {
      malformed = false;
      return { unexpected: true };
    }
    return {};
  });
  const chat = await connectChat(pair.host, descriptor);
  try {
    await expect(chat.start()).rejects.toBeInstanceOf(PluginProtocolError);
    await expect(chat.send({ conversationId: 'thread', text: '' })).rejects.toBeInstanceOf(
      PluginProtocolError
    );
    await chat.send({ conversationId: 'thread', text: 'valid reply' });
  } finally {
    await chat.close();
    await peer.close();
  }
});

test('a file over the limit fails its own request and leaves the connection usable', async () => {
  const f = await fixture();
  try {
    await expect(f.chat.readFile({ id: 'careless', maxBytes: 1 })).rejects.toBeInstanceOf(
      PluginRemoteError
    );
    expect(await f.chat.readFile({ id: 'a', maxBytes: 100 })).toMatchObject({ status: 'read' });
  } finally {
    await f.chat.close();
    await f.stopped;
  }
});

test('optional capabilities are absent and cannot be invoked when undeclared', async () => {
  const pair = streamPair();
  const basic = { ...descriptor, capabilities: {} };
  const stopped = serveChat(
    { descriptor: basic, async start() {}, async send() {} },
    pair.provider
  );
  const chat = await connectChat(pair.host, basic);
  try {
    await chat.start();
    await expect(chat.resultFooter({ conversationId: 'thread' })).rejects.toThrow('not declared');
    await expect(
      chat.runEvent({ type: 'terminal', runId: 'run', status: 'completed' })
    ).rejects.toThrow('not declared');
    await expect(
      chat.attentionNotice({
        destination: 'ops',
        notice: { type: 'terminal', runId: 'run', workflowName: 'nightly', status: 'completed' },
      })
    ).rejects.toThrow('not declared');
  } finally {
    await chat.close();
    await stopped;
  }
  await expect(
    serveChat({ descriptor, async start() {}, async send() {} }, pair.provider)
  ).rejects.toThrow('capability must match');
  await expect(
    serveChat(
      {
        descriptor: basic,
        async start() {},
        async send() {},
        async attentionNotice() {
          return {};
        },
      },
      pair.provider
    )
  ).rejects.toThrow('attentionNotices capability must match its handler');
});

test('schemas constrain actor, identity, protocol, events and answers by ref', () => {
  expect(chatActorSchema.safeParse({ kind: 'operator' }).success).toBe(false);
  expect(chatActorSchema.parse({ kind: 'user', userId: 'id' })).toEqual({
    kind: 'user',
    userId: 'id',
  });
  for (const id of ['', 'UPPER', '-chat', 'a'.repeat(33)]) {
    expect(chatPluginDescriptorSchema.safeParse({ ...descriptor, id }).success).toBe(false);
  }
  expect(
    chatPluginDescriptorSchema.safeParse({ ...descriptor, protocol: 'archon-chat/2' }).success
  ).toBe(false);
  expect(chatRunEventSchema.safeParse({ type: 'provider_event', runId: 'run' }).success).toBe(
    false
  );
  for (const event of [
    { type: 'workflow_started', runId: 'run', conversationId: 'thread', workflowName: 'workflow' },
    { type: 'node_state', runId: 'run', nodeId: 'node', nodeName: 'Node', state: 'running' },
    {
      type: 'terminal',
      runId: 'run',
      status: 'failed',
      authoredOutcome: 'failed',
      totalCostUsd: 0.5,
    },
  ] satisfies ChatRunEvent[])
    expect(chatRunEventSchema.parse(event)).toEqual(event);
  // A pause is decided only by `answer`, by the ref a notice carries.
  // Each legacy payload is complete, so only the removal of its variant refuses it.
  const sender = { platformUserId: 'user' };
  const gate = { nodeId: 'node', pauseId: 'pause' };
  for (const legacy of [
    { action: 'approve', runId: 'run', sender, response: { ...gate, text: 'ok' } },
    { action: 'reject', runId: 'run', sender, response: { ...gate, text: 'no' } },
    { action: 'respond', runId: 'run', sender, response: { ...gate, decision: 'ship' } },
    { action: 'answer', runId: 'run', sender, response: { ...gate, choose: ['a'] } },
  ])
    expect(chatRunActionSchema.safeParse(legacy).success).toBe(false);
  expect(
    chatRunActionSchema.parse({ action: 'answer', ref: 'run:pause', sender, choose: ['ship'] })
  ).toEqual({ action: 'answer', ref: 'run:pause', sender, choose: ['ship'] });
});

test('closure rejects pending calls with typed failure on closed', async () => {
  const pair = streamPair();
  const peer = new PluginRpc(pair.provider);
  let observed = (): void => {};
  const requested = new Promise<void>(resolve => {
    observed = resolve;
  });
  peer.handle('initialize', () => descriptor);
  peer.handle('chat/send', () => {
    observed();
    return new Promise(() => {});
  });
  const chat = await connectChat(pair.host, descriptor);
  const sending = chat.send({ conversationId: 'thread', text: '' });
  await requested;
  await peer.close();
  await expect(sending).rejects.toBeInstanceOf(PluginProtocolError);
  await expect(chat.closed).rejects.toMatchObject({ plugin: descriptor.id, reason: 'closed' });
  await chat.close();
});

test('conformance refuses fabricated inbound success that never reached the host', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const violations = await runChatConformance(async () => {
      const f = await fixture();
      return {
        ...f,
        async inbound(message) {
          return message.sender.platformUserId === 'allowed'
            ? { status: 'accepted' }
            : { status: 'rejected', reason: 'not_allowed' };
        },
      };
    });
    expect(violations).toEqual([
      'inbound allowed: inbound did not reach the host exactly once',
      'inbound denied: inbound did not reach the host exactly once',
      'read file: the file did not reach the host',
    ]);
  } finally {
    log.mockRestore();
  }
});

test('a plugin without buttons conforms, and the suite says it skipped run actions', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const textOnly = async (): Promise<ChatConformanceFixture> => {
      const { runAction: _runAction, ...rest } = await fixture();
      return rest;
    };
    expect(await runChatConformance(textOnly)).toEqual([]);
    expect(warn.mock.calls.flat().join()).toContain('skipped run actions');
    warn.mockClear();
    expect(await runChatConformance(() => fixture())).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
});

test('install inspection initializes and closes without starting a credential-dependent chat', async () => {
  const { inspectChat } = await import('./connect');
  const pair = streamPair();
  let starts = 0;
  const stopped = serveChat(
    {
      descriptor,
      start() {
        starts++;
        throw new Error('credentials required');
      },
      async send() {},
      async resultFooter() {},
      onRunEvent() {},
      async attentionNotice() {
        return {};
      },
    },
    pair.provider
  );
  expect(await inspectChat(pair.host)).toEqual(descriptor);
  await stopped;
  expect(starts).toBe(0);
});

for (const invalid of [
  { ...descriptor, protocol: 'wrong' },
  { ...descriptor, policy: {} },
]) {
  test('install inspection rejects an invalid descriptor and closes its streams', async () => {
    const { inspectChat } = await import('./connect');
    const pair = streamPair();
    const rpc = new PluginRpc(pair.provider);
    rpc.handle('initialize', () => invalid);
    await expect(inspectChat(pair.host)).rejects.toThrow('invalid payload');
    await rpc.done;
    await rpc.close();
  });
}
