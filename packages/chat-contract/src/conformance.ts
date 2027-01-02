import { PluginRemoteError } from '@archon/provider-contract/plugin';
export { PluginRemoteError } from '@archon/provider-contract/plugin';
import { chatPluginDescriptorSchema } from './descriptor';
import type { ConnectedChat } from './connect';
import { ChatStartError } from './serve';
import { chatInboundResponseSchema, type ChatInbound, type ChatInboundResponse } from './wire';
import {
  chatRunActionResponseSchema,
  type ChatRunAction,
  type ChatRunActionResponse,
} from './run-actions';

/** Plugin-owned drivers exercise platform traffic without adding fixture methods to the wire. */
export interface ChatConformanceFixture {
  chat: ConnectedChat;
  /** When the message has `files`, the platform must hold one of more than one byte for each. */
  inbound(message: ChatInbound): Promise<ChatInboundResponse>;
  /** Required of a plugin that offers buttons. Without it the suite skips run actions and says so. */
  runAction?(action: ChatRunAction): Promise<ChatRunActionResponse>;
  malformedInbound(): Promise<unknown>;
  /** Arrange a rendering failure, then resolve once the event handler has been exercised. */
  failNextRunEvent(): Promise<void>;
  /** Resolves when the plugin has stopped, including its platform connection. */
  stopped: Promise<void>;
}

async function within<T>(task: Promise<T>, graceMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('conformance grace period exceeded'));
        }, graceMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

type Check = (name: string, run: () => Promise<void>) => Promise<void>;

/** `received` counts the run actions the host got. */
async function checkRunActions(
  fixture: ChatConformanceFixture,
  received: () => number,
  check: Check
): Promise<void> {
  const runAction = fixture.runAction?.bind(fixture);
  if (!runAction) {
    console.warn(
      `Chat conformance (${fixture.chat.descriptor.id}): skipped run actions, the fixture has no runAction driver`
    );
    return;
  }
  for (const sender of ['allowed', 'denied']) {
    await check(`run action ${sender}`, async () => {
      const before = received();
      const result = chatRunActionResponseSchema.parse(
        await runAction({
          runId: 'fixture',
          action: 'cancel',
          sender: { platformUserId: sender },
        })
      );
      assert(received() === before + 1, 'run action did not reach the host exactly once');
      assert(
        result.status === (sender === 'allowed' ? 'done' : 'rejected'),
        'unexpected run-action result'
      );
      if (result.status === 'rejected')
        assert(result.reason === 'not_allowed', 'unexpected rejection');
    });
  }
}

/** `received` is what the host got as the files of the last inbound message. */
async function checkFiles(
  fixture: ChatConformanceFixture,
  received: () => ChatInbound['files'],
  check: Check
): Promise<void> {
  const { chat } = fixture;
  if (!chat.descriptor.capabilities.files) return;
  await check('read file', async () => {
    await fixture.inbound({
      conversationId: 'fixture',
      text: 'fixture',
      files: [{ id: 'fixture' }],
      sender: { platformUserId: 'allowed' },
    });
    const [file] = received() ?? [];
    if (!file) throw new Error('the file did not reach the host');
    const read = await chat.readFile({ id: file.id, maxBytes: 1024 * 1024 });
    assert(read.status === 'read', 'the file was not read');
    const tooLarge = await chat.readFile({ id: file.id, maxBytes: 1 });
    assert(tooLarge.status === 'unavailable', 'a file over maxBytes was not unavailable');
  });
}

export async function runChatConformance(
  connect: () => Promise<ChatConformanceFixture>,
  graceMs = 5000
): Promise<string[]> {
  const violations: string[] = [];
  let fixture: ChatConformanceFixture;
  try {
    fixture = await within(connect(), graceMs);
  } catch (error) {
    return [`connect: ${error instanceof Error ? error.message : String(error)}`];
  }
  const { chat } = fixture;
  async function check(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await within(run(), graceMs);
    } catch (error) {
      violations.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const rejected = { status: 'rejected', reason: 'not_allowed' } as const;
  let inboundCalls = 0;
  let inboundFiles: ChatInbound['files'];
  let actionCalls = 0;
  chat.onInbound(message => {
    inboundCalls++;
    inboundFiles = message.files;
    return message.sender.platformUserId === 'allowed' ? { status: 'accepted' } : rejected;
  });
  chat.onRunAction(action => {
    actionCalls++;
    return action.sender.platformUserId === 'allowed'
      ? { status: 'done', result: { kind: 'stopping', cascadeFailures: 0 } }
      : rejected;
  });
  try {
    await check('descriptor', async () => {
      chatPluginDescriptorSchema.parse(chat.descriptor);
    });
    let started = false;
    await check('start', async () => {
      try {
        await chat.start();
        started = true;
      } catch (error) {
        if (!(error instanceof ChatStartError)) throw error;
      }
    });
    if (started) {
      await check('long send', () =>
        chat.send({ conversationId: 'fixture', text: '🦊'.repeat(20000) })
      );
      for (const sender of ['allowed', 'denied']) {
        await check(`inbound ${sender}`, async () => {
          const before = inboundCalls;
          const result = chatInboundResponseSchema.parse(
            await fixture.inbound({
              conversationId: 'fixture',
              text: 'fixture',
              sender: { platformUserId: sender },
            })
          );
          assert(inboundCalls === before + 1, 'inbound did not reach the host exactly once');
          assert(
            result.status === (sender === 'allowed' ? 'accepted' : 'rejected'),
            'unexpected inbound result'
          );
          if (result.status === 'rejected')
            assert(result.reason === 'not_allowed', 'unexpected rejection');
        });
      }
      await checkRunActions(fixture, () => actionCalls, check);
      await check('malformed inbound', async () => {
        const before = inboundCalls;
        let failure: unknown;
        try {
          await fixture.malformedInbound();
        } catch (error) {
          failure = error;
        }
        assert(
          failure instanceof PluginRemoteError && failure.code === -32602,
          'malformed inbound did not receive invalid-params'
        );
        assert(inboundCalls === before, 'malformed inbound reached the handler');
      });
      await checkFiles(fixture, () => inboundFiles, check);
      if (chat.descriptor.capabilities.runEvents) {
        await check('rendering failure containment', async () => {
          const rendered = fixture.failNextRunEvent();
          await chat.runEvent({ type: 'terminal', runId: 'fixture', status: 'completed' });
          await rendered;
          await chat.send({ conversationId: 'fixture', text: 'still connected' });
        });
      }
      if (chat.descriptor.capabilities.attentionNotices) {
        await check('attention notice', async () => {
          const opened = await chat.attentionNotice({
            destination: 'fixture',
            notice: {
              type: 'attention',
              runId: 'fixture',
              workflowName: 'fixture',
              nodeId: 'fixture',
              pauseId: 'fixture',
              ref: 'fixture:fixture',
              message: 'fixture',
              form: 'select',
              options: [{ id: 'fixture' }],
            },
          });
          await chat.attentionNotice({
            destination: 'fixture',
            ...(opened.conversationId ? { conversationId: opened.conversationId } : {}),
            notice: {
              type: 'terminal',
              runId: 'fixture',
              workflowName: 'fixture',
              status: 'completed',
            },
          });
        });
      }
      if (chat.descriptor.capabilities.stallNotices) {
        await check('stall notice', async () => {
          await chat.attentionNotice({
            destination: 'fixture',
            notice: {
              type: 'stalled',
              runId: 'fixture-running',
              workflowName: 'fixture',
              nodeId: 'fixture',
              quietSince: '2026-01-01T00:00:00.000Z',
              tools: ['fixture'],
            },
          });
        });
      }
      if (chat.descriptor.capabilities.resultFooter) {
        await check('result footer', () =>
          chat.resultFooter({ conversationId: 'fixture', cost: 0.01 })
        );
      }
    }
  } finally {
    await check('stdin closure', async () => {
      await chat.close();
      await fixture.stopped;
    });
  }
  return violations;
}
