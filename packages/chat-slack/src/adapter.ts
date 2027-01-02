import { App, LogLevel, type BlockAction, type SlashCommand } from '@slack/bolt';
import {
  ChatStartError,
  type ChatContext,
  type ChatReadFile,
  type ChatReadFileResponse,
  type ChatSend,
  type ChatResultFooter,
  splitMessage,
} from '@archon/chat-contract';
import { formatCostFooter } from './blocks';
import { logFailure, platformErrorOf } from './log';

const MAX_MARKDOWN_BLOCK_LENGTH = 12000;

// The host gives up on a request after 30 seconds and restarts a plugin that lets two in a row
// time out. Slack's client retries a failed call for much longer than that.
const READ_FILE_TIMEOUT_MS = 25_000;

function unavailable(message: string): ChatReadFileResponse {
  return { status: 'unavailable', message };
}

// chat.postMessage's answers that the blocks themselves are not valid: the only failures a
// block-free re-post can fix. Slack answered ok:false and stored nothing, so the plain-text post
// is a new message. Any other failure, such as a lost response or a 5xx after Slack stored the
// message, may already be in the thread and must not be repeated.
const BLOCK_REJECTIONS: ReadonlySet<string> = new Set(['invalid_blocks', 'invalid_blocks_format']);

function isBlockRejection(err: unknown): boolean {
  const answered = platformErrorOf(err);
  return answered !== undefined && BLOCK_REJECTIONS.has(answered);
}

// An app installed before the command went still shows it until its owner deletes it there, and
// Slack reports an error for a command nobody handles.
const REMOVED_COMMAND = '/archon-workflow';
const REMOVED_COMMAND_REPLY =
  `\`${REMOVED_COMMAND}\` does nothing any more. ` +
  'Tell Archon what you want with `/archon <message>`, such as `/archon which workflows are there?`, ' +
  'or use the CLI: `archon workflow list`, `archon workflow run`, and `archon workflow --help` for the rest.';

export interface SlackMessageRef {
  channel: string;
  ts: string;
}
export interface SlackMessageEvent extends SlackMessageRef {
  user: string;
  text: string;
  thread_ts?: string;
  files?: readonly { id: string }[];
}

/** Who used a control, and the message that carries it, when Slack names it. */
export interface ControlOrigin {
  user: string;
  /** `threadTs` is the parent of the thread the message is a reply in; absent at top level. */
  message?: SlackMessageRef & { threadTs?: string };
}

export function controlOrigin(body: BlockAction): ControlOrigin {
  const user = body.user.id;
  if (!body.channel || !body.message) return { user };
  const { ts } = body.message;
  const parent: unknown = body.message.thread_ts;
  // Slack gives a top-level message that has replies its own `ts` as `thread_ts`.
  const threadTs = typeof parent === 'string' && parent !== ts ? parent : undefined;
  return { user, message: { channel: body.channel.id, ts, threadTs } };
}

export function splitConversationId(id: string): [string, string | undefined] {
  const index = id.indexOf(':');
  return index < 0 ? [id, undefined] : [id.slice(0, index), id.slice(index + 1)];
}

export function stripBotMention(text: string): string {
  const normalized = text
    .replace(/^<@[UW][A-Z0-9]+>\s*/g, '')
    .trim()
    .replace(/<(https?:\/\/[^|>]+)(?:\|[^>]+)?>/g, '$1');
  // Slack intercepts /reset before it reaches the bot.
  return normalized.toLowerCase() === 'reset' ? '/reset' : normalized;
}

export class SlackAdapter {
  private app?: App;
  private ctx?: ChatContext;
  private botToken?: string;
  private readonly names = new Map<string, string>();

  constructor(
    private readonly createApp: (botToken: string, appToken: string) => App = (token, appToken) =>
      new App({
        token,
        appToken,
        socketMode: true,
        // Bolt's default logger includes incoming payloads on some failure paths.
        logLevel: LogLevel.ERROR,
        logger: {
          debug(): void {
            return undefined;
          },
          info(): void {
            return undefined;
          },
          warn(): void {
            return undefined;
          },
          error(...errors: unknown[]): void {
            logFailure('bolt', errors[0]);
          },
          setLevel(): void {
            return undefined;
          },
          getLevel(): LogLevel {
            return LogLevel.ERROR;
          },
          setName(): void {
            return undefined;
          },
        },
      })
  ) {}

  getApp(): App {
    if (!this.app) throw new Error('Slack has not started');
    return this.app;
  }

  async fetchDisplayName(user: string): Promise<string | undefined> {
    const cached = this.names.get(user);
    if (cached) return cached;
    try {
      const { user: info } = await this.getApp().client.users.info({ user });
      const name = info?.real_name ?? info?.profile?.display_name ?? info?.name;
      if (name) this.names.set(user, name);
      return name;
    } catch (err) {
      logFailure('users.info', err);
      return undefined;
    }
  }

  async receive(event: SlackMessageEvent): Promise<void> {
    const text = stripBotMention(event.text);
    const files = event.files?.map(({ id }) => ({ id })) ?? [];
    if ((!text && files.length === 0) || !event.user || !this.ctx) return;
    const conversationId = `${event.channel}:${event.thread_ts ?? event.ts}`;
    const inThread = event.thread_ts !== undefined && event.thread_ts !== event.ts;
    let threadContext: string | undefined;
    if (inThread && event.thread_ts) {
      try {
        const result = await this.getApp().client.conversations.replies({
          channel: event.channel,
          ts: event.thread_ts,
          limit: 100,
        });
        const history = result.messages?.filter(message => message.ts !== event.ts);
        if (history?.length)
          threadContext = history
            .map(
              message => `${message.bot_id ? '[Bot]' : `<@${message.user}>`}: ${message.text ?? ''}`
            )
            .join('\n');
      } catch (err) {
        logFailure('conversations.replies', err);
      }
    }
    try {
      await this.ctx.inbound({
        conversationId,
        // A run this message starts names it, and the bridge marks this message with its progress.
        messageId: event.ts,
        parentConversationId: inThread ? conversationId : undefined,
        text,
        threadContext,
        ...(files.length > 0 ? { files } : {}),
        sender: {
          platformUserId: event.user,
          displayName: await this.fetchDisplayName(event.user),
        },
      });
    } catch (err) {
      logFailure('inbound', err);
      await this.send({
        conversationId,
        text: ':warning: Could not deliver the message. Check the server status and try again.',
      });
    }
  }

  async start(ctx: ChatContext, registerActions: () => void): Promise<void> {
    const botToken = process.env.SLACK_BOT_TOKEN;
    const appToken = process.env.SLACK_APP_TOKEN;
    if (!botToken || !appToken)
      throw new ChatStartError('SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required', false);
    this.ctx = ctx;
    this.botToken = botToken;
    this.app = this.createApp(botToken, appToken);
    this.app.event('app_mention', async ({ event }) => {
      if (event.user) await this.receive({ ...event, user: event.user });
    });
    this.app.event('message', async ({ event }) => {
      if (
        !('channel_type' in event) ||
        event.channel_type !== 'im' ||
        ('bot_id' in event && event.bot_id) ||
        !('user' in event) ||
        !event.user
      )
        return;
      await this.receive({
        channel: event.channel,
        ts: event.ts,
        user: event.user,
        text: ('text' in event && event.text) || '',
        thread_ts: 'thread_ts' in event ? event.thread_ts : undefined,
        files: 'files' in event ? event.files : undefined,
      });
    });
    this.app.command('/archon', async ({ command, ack, respond }) => {
      await ack();
      await this.slashCommand(command, respond);
    });
    this.app.command(REMOVED_COMMAND, async ({ ack, respond }) => {
      await ack();
      await respond({ response_type: 'ephemeral', text: REMOVED_COMMAND_REPLY });
    });
    this.app.error(async err => {
      logFailure('handler', err);
    });
    // Bolt requires all event and action registration before opening Socket Mode.
    registerActions();
    await this.app.start();
  }

  private async slashCommand(
    command: SlashCommand,
    respond: (message: { response_type: 'ephemeral'; text: string }) => Promise<unknown>
  ): Promise<void> {
    const raw = command.text.trim();
    if (!raw) {
      await respond({
        response_type: 'ephemeral',
        text: 'Usage: `/archon <message>` — talk to Archon in this channel.',
      });
      return;
    }
    // This is Slack's explicit command syntax, not an interpretation of chat prose.
    if (/^connect\s+github\b/i.test(raw)) {
      await respond({
        response_type: 'ephemeral',
        text: 'Connect GitHub through the Archon Web UI or run `archon auth github`.',
      });
      return;
    }
    let seedTs: string | undefined;
    try {
      const seed = await this.getApp().client.chat.postMessage({
        channel: command.channel_id,
        text: `<@${command.user_id}> via /archon: ${raw}`,
      });
      seedTs = seed.ts;
    } catch (err) {
      logFailure('slash.seed', err);
    }
    if (!seedTs) {
      await respond({
        response_type: 'ephemeral',
        text: 'Could not start the conversation — is the bot invited here?',
      });
      return;
    }
    await respond({
      response_type: 'ephemeral',
      text: `Running \`${raw}\` — see thread for output.`,
    });
    await this.receive({
      channel: command.channel_id,
      ts: seedTs,
      user: command.user_id,
      text: raw,
    });
  }

  async send({ conversationId, text }: ChatSend): Promise<void> {
    const [channel, threadTs] = splitConversationId(conversationId);
    // A reply that fits is sent whole; when it does not, each part leaves 64 units for its
    // `part i/n` label.
    const parts = splitMessage(
      text,
      text.length <= MAX_MARKDOWN_BLOCK_LENGTH
        ? MAX_MARKDOWN_BLOCK_LENGTH
        : MAX_MARKDOWN_BLOCK_LENGTH - 64
    );
    for (const [index, part] of parts.entries()) {
      const body = parts.length > 1 ? `${part}\n\n_part ${index + 1}/${parts.length}_` : part;
      try {
        await this.getApp().client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          blocks: [{ type: 'markdown', text: body }],
          text: body.slice(0, 150) + (body.length > 150 ? '...' : ''),
        });
      } catch (err) {
        logFailure('chat.markdown', err);
        if (!isBlockRejection(err)) throw err;
        await this.getApp().client.chat.postMessage({ channel, thread_ts: threadTs, text: body });
      }
    }
  }

  /** Shows `text` only to the member who used a control, where they used it. Never throws. */
  async tellMember({ user, message }: ControlOrigin, text: string): Promise<void> {
    if (!message) {
      logFailure('control.no_target', new Error('Slack rendering unavailable'));
      return;
    }
    try {
      await this.getApp().client.chat.postEphemeral({
        channel: message.channel,
        user,
        text,
        // Slack shows an ephemeral message in a thread only when that thread already exists, so
        // a top-level message names none, and a reply names its parent, never itself.
        thread_ts: message.threadTs,
      });
    } catch (err) {
      logFailure('control.private_reply_failed', err);
    }
  }

  async readFile(params: ChatReadFile): Promise<ChatReadFileResponse> {
    const deadline = AbortSignal.timeout(READ_FILE_TIMEOUT_MS);
    const expired = new Promise<never>((_, reject) => {
      deadline.addEventListener('abort', () => {
        reject(new Error('reading the file took too long'));
      });
    });
    try {
      return await Promise.race([this.download(params, deadline), expired]);
    } catch (err) {
      logFailure('files.read', err);
      return platformErrorOf(err) === 'missing_scope'
        ? unavailable(
            'Archon may not read files in this workspace yet. Add the scope `files:read` to its ' +
              'Slack app, install the app again, and send the message with its files again.'
          )
        : unavailable(
            'A file sent with this message could not be read from Slack. Send the message with its files again.'
          );
    }
  }

  private async download(
    { id, maxBytes }: ChatReadFile,
    signal: AbortSignal
  ): Promise<ChatReadFileResponse> {
    const { file } = await this.getApp().client.files.info({ file: id });
    const name = file?.name || id;
    const url = file?.url_private_download ?? file?.url_private;
    // The address of an external file can be anyone's, and the request carries the bot token.
    if (file?.is_external !== false || !url)
      return unavailable(
        `"${name}" is not stored in Slack, so Archon cannot read it. Upload the file itself, with your message.`
      );
    if ((file.size ?? 0) > maxBytes)
      return unavailable(
        `"${name}" is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB, the most Archon takes.`
      );
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${this.botToken}` },
      signal,
    });
    const content = Buffer.from(await response.arrayBuffer());
    // Slack can answer with its login page and status 200.
    if (!response.ok || content.length !== file.size)
      throw new Error('Slack did not return the file');
    return {
      status: 'read',
      name,
      mimeType: file.mimetype ?? '',
      data: content.toString('base64'),
    };
  }

  async resultFooter(params: ChatResultFooter): Promise<void> {
    const text = formatCostFooter(params);
    if (!text) return;
    const [channel, threadTs] = splitConversationId(params.conversationId);
    try {
      await this.getApp().client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text,
        blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }],
      });
    } catch (err) {
      logFailure('chat.footer', err);
    }
  }

  async stop(): Promise<void> {
    try {
      await this.app?.stop();
    } finally {
      this.names.clear();
    }
  }
}
