import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { App, SlashCommand } from '@slack/bolt';
import {
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebAPIRequestError,
} from '@slack/web-api';
import type { ChatContext } from '@archon/chat-contract';
import { SlackAdapter, stripBotMention } from './adapter';
import { SlackPlugin } from './plugin';
import { StubSlack } from './test/slack';

let slack: StubSlack;
let adapter: SlackAdapter;
let plugin: SlackPlugin;
let inbound: ReturnType<typeof mock<ChatContext['inbound']>>;
const saved = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
const logs = spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => {
  process.env.SLACK_BOT_TOKEN = 'bot';
  process.env.SLACK_APP_TOKEN = 'app';
  slack = new StubSlack();
  adapter = new SlackAdapter(() => slack.asApp());
  plugin = new SlackPlugin(adapter);
  inbound = mock(async () => ({ status: 'accepted' as const }));
  logs.mockClear();
});
afterEach(async () => {
  await plugin.stop();
  if (saved.bot === undefined) delete process.env.SLACK_BOT_TOKEN;
  else process.env.SLACK_BOT_TOKEN = saved.bot;
  if (saved.app === undefined) delete process.env.SLACK_APP_TOKEN;
  else process.env.SLACK_APP_TOKEN = saved.app;
});
async function start(): Promise<void> {
  await plugin.start({
    inbound,
    runAction: async () => ({ status: 'rejected', reason: 'not_allowed' }),
  });
}
const event = {
  channel: 'C1',
  ts: '1',
  user: 'U1',
  text: '<@UABC> hello <https://archon.diy|Archon>',
};
async function slash(text: string, name = '/archon'): Promise<string[]> {
  const notes: string[] = [];
  const handler = slack.commands.get(name);
  if (!handler) throw new Error('missing command');
  // Bolt supplies more fields; this fixture selects the ones the handler reads.
  await handler({
    command: { text, user_id: 'U1', channel_id: 'C1' } as SlashCommand,
    ack: async () => {},
    respond: async (value: { text?: string } | string) => {
      notes.push(typeof value === 'string' ? value : (value.text ?? ''));
      return {};
    },
    client: slack.client,
    body: {},
    context: {},
    logger: {},
  } as unknown as Parameters<Parameters<App['command']>[1]>[0]);
  return notes;
}

test('registers every handler before opening Socket Mode and closes the client', async () => {
  await start();
  expect(slack.started).toBe(true);
  await plugin.stop();
  expect(slack.stopped).toBe(true);
});
for (const token of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'] as const) {
  test(`missing ${token} fails non-retryably before creating a client`, async () => {
    process.env[token] = '';
    await expect(start()).rejects.toMatchObject({ name: 'ChatStartError', retryable: false });
    expect(slack.started).toBe(false);
  });
}
test('mention normalization preserves prose and normalizes Slack links and reset', () => {
  expect(stripBotMention(event.text)).toBe('hello https://archon.diy');
  expect(stripBotMention(' ReSeT ')).toBe('/reset');
  expect(stripBotMention('please reset the repository')).toBe('please reset the repository');
});
test('mentions carry display names and name the message', async () => {
  await start();
  await slack.events.get('app_mention')!({ event });
  expect(inbound).toHaveBeenCalledWith({
    conversationId: 'C1:1',
    messageId: '1',
    text: 'hello https://archon.diy',
    sender: { platformUserId: 'U1', displayName: 'Alice' },
    parentConversationId: undefined,
    threadContext: undefined,
  });
});
test('thread context excludes the current message by timestamp, even when replies follow it', async () => {
  await start();
  slack.replies = [
    { ts: '1', text: 'root', user: 'U2' },
    { ts: '2', text: 'current', user: 'U1' },
    { ts: '3', text: 'later', bot_id: 'B1' },
  ];
  await adapter.receive({ ...event, ts: '2', thread_ts: '1' });
  expect(inbound.mock.calls[0]?.[0]).toMatchObject({
    conversationId: 'C1:1',
    parentConversationId: 'C1:1',
    threadContext: '<@U2>: root\n[Bot]: later',
  });
});
test('handles DMs but ignores bot and channel message events', async () => {
  await start();
  const handler = slack.events.get('message')!;
  await handler({ event: { ...event, channel_type: 'channel' } });
  await handler({ event: { ...event, channel_type: 'im', bot_id: 'B1' } });
  expect(inbound).not.toHaveBeenCalled();
  await handler({ event: { ...event, channel_type: 'im' } });
  expect(inbound).toHaveBeenCalledTimes(1);
});
test('empty mentions and missing senders do not reach the host', async () => {
  await start();
  await adapter.receive({ ...event, text: '<@UABC>' });
  await adapter.receive({ ...event, user: '' });
  expect(inbound).not.toHaveBeenCalled();
});
test('a mention and a direct message name their files, also without text', async () => {
  await start();
  const files = [{ id: 'F1', name: 'spec.pdf' }];
  await slack.events.get('app_mention')!({ event: { ...event, files } });
  await slack.events.get('message')!({ event: { ...event, text: '', files, channel_type: 'im' } });
  expect(inbound.mock.calls.map(([message]) => message.files)).toEqual([
    [{ id: 'F1' }],
    [{ id: 'F1' }],
  ]);
});
describe('reading a file', () => {
  const requests: (string | null)[] = [];
  let server: ReturnType<typeof Bun.serve>;
  const file = (fields: object = {}) => ({
    name: 'spec.txt',
    mimetype: 'text/plain',
    size: 8,
    is_external: false,
    url_private_download: server.url.toString(),
    ...fields,
  });
  const read = (maxBytes = 100) => plugin.readFile({ id: 'F1', maxBytes });
  beforeEach(async () => {
    requests.length = 0;
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        requests.push(request.headers.get('authorization'));
        return new Response('the spec');
      },
    });
    await start();
  });
  afterEach(() => server.stop(true));

  test('its content is downloaded with the bot token', async () => {
    slack.files.set('F1', file());
    expect(await read()).toEqual({
      status: 'read',
      name: 'spec.txt',
      mimeType: 'text/plain',
      data: Buffer.from('the spec').toString('base64'),
    });
    expect(requests).toEqual(['Bearer bot']);
  });
  test('an external file gets no request, so never the token', async () => {
    slack.files.set('F1', file({ is_external: true }));
    expect(await read()).toMatchObject({ status: 'unavailable' });
    expect(requests).toEqual([]);
  });
  test('content of another size than Slack names, such as its login page, is not the file', async () => {
    slack.files.set('F1', file({ size: 9 }));
    expect(await read()).toMatchObject({ status: 'unavailable' });
  });
  test('without the scope, the answer names it', async () => {
    slack.failFiles = 'missing_scope';
    expect(await read()).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('files:read'),
    });
  });
});
test('display names are cached; failed lookups retry without leaking identities', async () => {
  await start();
  slack.failUser = new Error('U_SECRET C_SECRET Alice xoxb-secret');
  expect(await adapter.fetchDisplayName('U_SECRET')).toBeUndefined();
  expect(await adapter.fetchDisplayName('U_SECRET')).toBeUndefined();
  slack.failUser = undefined;
  expect(await adapter.fetchDisplayName('U_SECRET')).toBe('Alice');
  expect(await adapter.fetchDisplayName('U_SECRET')).toBe('Alice');
  expect(slack.userLookups).toBe(3);
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/U_SECRET|C_SECRET|Alice|xoxb-secret/);
  expect(logs.mock.calls[0]?.[0]).toContain('"platform":"slack"');
});
test('thread history failure leaves inbound usable and observable', async () => {
  await start();
  slack.failHistory = new Error('private channel');
  await adapter.receive({ ...event, ts: '2', thread_ts: '1' });
  expect(inbound).toHaveBeenCalledTimes(1);
  expect(logs).toHaveBeenCalled();
});
test('host rejection is silent; the plugin has no local allowlist', async () => {
  await start();
  inbound.mockResolvedValue({ status: 'rejected', reason: 'not_allowed' });
  await adapter.receive(event);
  expect(inbound).toHaveBeenCalledTimes(1);
  expect(slack.posts).toHaveLength(0);
});
test('RPC failure gives a generic delivery error without message or identity logs', async () => {
  await start();
  inbound.mockRejectedValue(new Error('U1 C1 private text'));
  await adapter.receive(event);
  expect(slack.posts[0]).toMatchObject({ text: expect.stringContaining('Could not deliver') });
  expect(JSON.stringify(logs.mock.calls)).not.toContain('private text');
});
for (const text of ['run assist', '']) {
  test(`the removed /archon-workflow answers privately and starts nothing (${text || 'no text'})`, async () => {
    await start();
    const notes = await slash(text, '/archon-workflow');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('`/archon <message>`');
    expect(notes[0]).toContain('`archon workflow run`');
    expect(slack.posts).toHaveLength(0);
    expect(slack.userLookups).toBe(0);
    expect(inbound).not.toHaveBeenCalled();
  });
}
test('/archon seeds a thread and delivers its text', async () => {
  await start();
  expect((await slash('hello'))[0]).toContain('Running `hello`');
  expect(slack.posts[0]).toMatchObject({ text: '<@U1> via /archon: hello' });
  expect(inbound.mock.calls[0]?.[0]).toMatchObject({ text: 'hello', conversationId: 'C1:msg-1' });
});
test('empty slash commands show help without seeding or dispatch', async () => {
  await start();
  expect((await slash(' '))[0]).toContain('Usage:');
  expect(slack.posts).toHaveLength(0);
  expect(inbound).not.toHaveBeenCalled();
});
test('GitHub connect points to supported surfaces without a seed or identity lookup', async () => {
  await start();
  const notes = await slash('connect github');
  expect(notes[0]).toContain('Web UI');
  expect(notes[0]).toContain('archon auth github');
  expect(slack.posts).toHaveLength(0);
  expect(slack.userLookups).toBe(0);
  expect(inbound).not.toHaveBeenCalled();
});
for (const missingTs of [true, false]) {
  test(`seed failure (${missingTs ? 'no ts' : 'API error'}) is explicit`, async () => {
    await start();
    slack.missingTs = missingTs;
    if (!missingTs) slack.failPost = new Error('API failure');
    expect((await slash('hello'))[0]).toContain('Could not start');
    expect(inbound).not.toHaveBeenCalled();
  });
}
test('markdown sends preserve threads', async () => {
  await start();
  await plugin.send({ conversationId: 'C1:1', text: 'hello' });
  expect(slack.posts[0]).toMatchObject({
    channel: 'C1',
    thread_ts: '1',
    blocks: [{ type: 'markdown', text: 'hello' }],
  });
});
test('a Slack rejection of the blocks is re-posted as plain text', async () => {
  await start();
  slack.failPost = new WebAPIPlatformError({ ok: false, error: 'invalid_blocks' });
  await plugin.send({ conversationId: 'C1', text: 'fallback' });
  expect(slack.posts).toHaveLength(1);
  expect(slack.posts[0]).toMatchObject({ channel: 'C1', text: 'fallback' });
  expect(slack.posts[0]).not.toHaveProperty('blocks');
});
for (const [name, error] of [
  ['request error', new WebAPIRequestError(new Error('socket hang up'))],
  ['HTTP 502', new WebAPIHTTPError(502, 'Bad Gateway', {})],
  ['rate limit', new WebAPIRateLimitedError(1)],
  ['non-block platform error', new WebAPIPlatformError({ ok: false, error: 'channel_not_found' })],
] as const) {
  test(`a ${name} fails the send without a re-post`, async () => {
    await start();
    slack.failPost = error;
    await expect(plugin.send({ conversationId: 'C1', text: 'once' })).rejects.toBe(error);
    expect(slack.postAttempts).toBe(1);
    expect(slack.posts).toHaveLength(0);
  });
}
test('long unbroken Unicode messages split within Slack limits without damaging content', async () => {
  const text = '🦊'.repeat(20000);
  await start();
  await plugin.send({ conversationId: 'C1:1', text });
  expect(slack.posts.length).toBeGreaterThan(1);
  const reconstructed = slack.posts
    .map((post, index) => {
      const block = 'blocks' in post && Array.isArray(post.blocks) ? post.blocks[0] : undefined;
      if (
        !block ||
        block.type !== 'markdown' ||
        !('text' in block) ||
        typeof block.text !== 'string'
      )
        throw new Error('missing markdown');
      expect(block.text.length).toBeLessThanOrEqual(12000);
      const suffix = `\n\n_part ${index + 1}/${slack.posts.length}_`;
      expect(block.text.endsWith(suffix)).toBe(true);
      return block.text.slice(0, -suffix.length);
    })
    .join('');
  expect(reconstructed).toBe(text);
});
function markdownTexts(): string[] {
  return slack.posts.map(post => {
    const block = 'blocks' in post && Array.isArray(post.blocks) ? post.blocks[0] : undefined;
    if (!block || !('text' in block) || typeof block.text !== 'string') {
      throw new Error('missing markdown');
    }
    return block.text;
  });
}
test('a reply of 12,000 characters is sent whole and one of 12,001 is split', async () => {
  await start();
  await plugin.send({ conversationId: 'C1:1', text: 'a'.repeat(12000) });
  expect(markdownTexts()).toEqual(['a'.repeat(12000)]);
  slack.posts.length = 0;
  await plugin.send({ conversationId: 'C1:1', text: 'a'.repeat(12001) });
  expect(markdownTexts()).toEqual([
    `${'a'.repeat(11936)}\n\n_part 1/2_`,
    `${'a'.repeat(65)}\n\n_part 2/2_`,
  ]);
});
test('a part cut at a paragraph break does not start with its blank line', async () => {
  await start();
  await plugin.send({ conversationId: 'C1:1', text: `${'p'.repeat(8000)}\n\n${'q'.repeat(8000)}` });
  expect(markdownTexts()).toEqual([
    `${'p'.repeat(8000)}\n\n_part 1/2_`,
    `${'q'.repeat(8000)}\n\n_part 2/2_`,
  ]);
});
test('an empty reply posts nothing', async () => {
  await start();
  await plugin.send({ conversationId: 'C1:1', text: '' });
  expect(slack.posts).toHaveLength(0);
});
test('footers are informational and no-op without cost or usage', async () => {
  await start();
  await plugin.resultFooter({ conversationId: 'C1:1' });
  expect(slack.posts).toHaveLength(0);
  await plugin.resultFooter({
    conversationId: 'C1:1',
    cost: 0.02,
    tokens: { input: 1000, output: 2000 },
  });
  expect(slack.posts[0]).toMatchObject({
    channel: 'C1',
    thread_ts: '1',
    blocks: [{ type: 'context' }],
  });
  slack.failPost = new Error('footer failure');
  await plugin.resultFooter({ conversationId: 'C1:1', cost: 0.01 });
  expect(logs).toHaveBeenCalled();
});
