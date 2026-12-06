/**
 * Telegram platform adapter using grammY SDK
 * Handles message sending with 4096 character limit splitting
 */
import { telegramPolicy } from './policy';
import { Bot, Context } from 'grammy';
import type { IPlatformAdapter, MessageMetadata } from '@archon/core';
import { createLogger } from '@archon/paths';
import { deprecatedNotice } from '@archon/providers/community/deprecation';
import {
  isChatSenderAllowed,
  readChatAllowlist,
  type ChatAllowlist,
} from '@archon/core/platforms/allowlist';
import { convertToTelegramMarkdown, stripMarkdown } from './markdown';
import { splitIntoParagraphChunks } from '../../utils/message-splitting';
import type { TelegramMessageContext } from './types';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('adapter.telegram');
  return cachedLog;
}

const MAX_LENGTH = 4096;

export class TelegramAdapter implements IPlatformAdapter {
  readonly capabilities = {
    canDetachProject: true as const,
    messagePersistence: 'core',
    defaultWorkflowDispatch: 'foreground',
  } as const;
  private bot: Bot;
  private streamingMode: 'stream' | 'batch';
  private allowlist: ChatAllowlist;
  private messageHandler: ((ctx: TelegramMessageContext) => Promise<void>) | null = null;

  constructor(token: string, mode: 'stream' | 'batch' = telegramPolicy.streaming.defaultMode) {
    // grammY does not impose a handler timeout by default (unlike Telegraf's 90s limit)
    this.bot = new Bot(token);
    this.streamingMode = mode;

    // TELEGRAM_ALLOWED_USER_IDS wins whenever it is set, even blank; TELEGRAM_ALLOWED_USERS is the
    // legacy name. Telegram user ids are positive integers.
    const envVar =
      process.env.TELEGRAM_ALLOWED_USER_IDS !== undefined
        ? 'TELEGRAM_ALLOWED_USER_IDS'
        : 'TELEGRAM_ALLOWED_USERS';
    this.allowlist = readChatAllowlist(envVar, id => /^[1-9]\d*$/.test(id));
    if (this.allowlist.kind === 'restricted') {
      getLog().info({ userCount: this.allowlist.ids.size }, 'telegram.whitelist_enabled');
    } else {
      getLog().info('telegram.whitelist_disabled');
    }

    getLog().info({ mode }, 'telegram.adapter_initialized');
  }

  /**
   * Send a message to a Telegram chat
   * Automatically splits messages longer than 4096 characters
   *
   * Formatting strategy:
   * - Short messages (≤4096 chars): Convert to MarkdownV2 for nice formatting
   * - Long messages: Split by paragraphs, format each chunk independently
   *   (paragraphs rarely have formatting that spans across them)
   */
  async sendMessage(chatId: string, message: string, _metadata?: MessageMetadata): Promise<void> {
    const id = parseInt(chatId);
    getLog().debug({ messageLength: message.length }, 'telegram.send_message');

    if (message.length <= MAX_LENGTH) {
      // Short message: try MarkdownV2 formatting
      await this.sendFormattedChunk(id, message);
    } else {
      // Long message: split by paragraphs, format each chunk
      getLog().debug({ messageLength: message.length }, 'telegram.message_splitting');
      const chunks = splitIntoParagraphChunks(message, MAX_LENGTH - 200);

      for (const chunk of chunks) {
        await this.sendFormattedChunk(id, chunk);
      }
    }
  }

  /**
   * Send a single chunk with MarkdownV2 formatting, with fallback to plain text
   */
  private async sendFormattedChunk(id: number, chunk: string): Promise<void> {
    // If chunk is still too long after paragraph splitting, fall back to plain text
    if (chunk.length > MAX_LENGTH) {
      getLog().debug({ chunkLength: chunk.length }, 'telegram.chunk_too_long_plain_text');
      await this.sendPlainTextLines(id, stripMarkdown(chunk));
      return;
    }

    // Try MarkdownV2 formatting
    const formatted = convertToTelegramMarkdown(chunk);
    try {
      await this.bot.api.sendMessage(id, formatted, { parse_mode: 'MarkdownV2' });
      getLog().debug({ chunkLength: chunk.length }, 'telegram.markdownv2_chunk_sent');
    } catch {
      getLog().warn({ chunkLength: chunk.length }, 'telegram.markdownv2_failed');
      await this.bot.api.sendMessage(id, stripMarkdown(chunk));
    }
  }

  private async sendPlainTextLines(id: number, plainText: string): Promise<void> {
    const lines = plainText.split('\n');
    let subChunk = '';
    for (const line of lines) {
      if (subChunk.length + line.length + 1 > MAX_LENGTH - 100) {
        if (subChunk) await this.bot.api.sendMessage(id, subChunk);
        subChunk = line;
      } else {
        subChunk += (subChunk ? '\n' : '') + line;
      }
    }
    if (subChunk) await this.bot.api.sendMessage(id, subChunk);
  }

  /**
   * Get the grammY bot instance
   */
  getBot(): Bot {
    return this.bot;
  }

  /**
   * Get the configured streaming mode
   */
  getStreamingMode(): 'stream' | 'batch' {
    return this.streamingMode;
  }

  /**
   * Get platform type
   */
  getPlatformType(): string {
    return 'telegram';
  }

  /**
   * Extract conversation ID from Telegram context
   */
  getConversationId(ctx: Context): string {
    if (!ctx.chat) {
      throw new Error('No chat in context');
    }
    return ctx.chat.id.toString();
  }

  /**
   * Ensure responses go to a thread.
   * Telegram doesn't have threads - each chat is a persistent conversation.
   * Returns original conversation ID unchanged.
   */
  async ensureThread(originalConversationId: string, _messageContext?: unknown): Promise<string> {
    return originalConversationId;
  }

  /**
   * Register a message handler for incoming messages
   * Must be called before start()
   */
  onMessage(handler: (ctx: TelegramMessageContext) => Promise<void>): void {
    this.messageHandler = handler;
  }

  /**
   * Start the bot (begins polling).
   * Makes up to 3 attempts on 409 Conflict (stale getUpdates connection).
   */
  async start(options?: { retryDelayMs?: number }): Promise<void> {
    getLog().warn({ notice: deprecatedNotice('Telegram') }, 'telegram.deprecated');

    this.registerMessageHandler();

    // Retry on 409 Conflict — another getUpdates is still active (Telegram's long-poll timeout is 50s).
    // Wait 60s between attempts to outlast the stale connection. Do NOT recreate the bot instance
    // on each retry — that adds more stale connections rather than fewer.
    const MAX_ATTEMPTS = 3;
    const RETRY_DELAY_MS = options?.retryDelayMs ?? 60_000;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        // drop_pending_updates: true — discard queued messages from while the bot was offline
        // to avoid reprocessing stale commands after a container restart.
        // grammY's start() resolves only when the bot stops; use onStart callback to detect
        // successful launch and return immediately while the bot continues running in background.
        await new Promise<void>((resolve, reject) => {
          this.bot
            .start({
              drop_pending_updates: true,
              onStart: () => {
                resolve();
              },
            })
            .catch((err: unknown) => {
              const error = telegramError(err);
              // Log post-startup crashes — after onStart fires the reject() below is a no-op
              // (Promise already settled), but the error should still be observable in logs.
              getLog().error({ err: error }, 'telegram.bot_runtime_error');
              reject(error);
            });
        });
        getLog().info('telegram.bot_started');
        return;
      } catch (err) {
        const error = telegramError(err);
        const is409 = error.message.includes('409');
        if (is409 && attempt < MAX_ATTEMPTS) {
          getLog().warn(
            { err, attempt, maxAttempts: MAX_ATTEMPTS, retryDelayMs: RETRY_DELAY_MS },
            'telegram.start_conflict_retrying'
          );
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        } else {
          throw error;
        }
      }
    }
  }

  private registerMessageHandler(): void {
    // Register message handler before launch
    this.bot.on('message:text', ctx => {
      const message = ctx.message.text;
      if (!message) return;

      // Authorization check - verify sender is in whitelist
      const userId = ctx.from?.id;
      if (!isChatSenderAllowed(this.allowlist, userId === undefined ? undefined : String(userId))) {
        getLog().info('telegram.unauthorized_message');
        return; // Silent rejection
      }

      if (this.messageHandler) {
        const conversationId = this.getConversationId(ctx);
        // Derive a Telegram display name from inbound payload — no extra API call needed.
        const from = ctx.from;
        const fullName =
          from?.first_name || from?.last_name
            ? [from.first_name, from.last_name].filter(Boolean).join(' ')
            : undefined;
        const displayName = fullName ?? from?.username ?? undefined;
        // Fire-and-forget - errors handled by caller
        void this.messageHandler({ conversationId, message, userId, displayName });
      } else {
        // Intentional: message dropped silently if handler not registered yet.
        // In production the server always calls onMessage() before start(); this
        // path only surfaces during development or misconfiguration.
        getLog().debug('telegram.message_dropped_no_handler');
      }
    });
  }

  /**
   * Stop the bot gracefully
   */
  stop(): void {
    this.bot.stop();
    getLog().info('telegram.bot_stopped');
  }
}

function telegramError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
