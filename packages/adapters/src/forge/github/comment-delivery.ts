import { AsyncLocalStorage } from 'node:async_hooks';
import { splitMessage } from '@archon/chat-contract';
import { toError } from '@archon/core';
import { GitHubError } from '@archon/core/github-auth/github-client';
import type { GitHubApi, IssueRef } from './conversation-api';
import { getLog } from './log';
import type { GitHubApiCall } from './types';

const MAX_LENGTH = 65000; // GitHub comment limit (~65,536, leave buffer for safety)
const MAX_ATTEMPTS = 3;

/** Hidden marker added to bot comments to prevent self-triggering loops */
export const BOT_RESPONSE_MARKER = '<!-- archon-bot-response -->';

interface CommentTarget {
  owner: string;
  repo: string;
  number: number;
}

type CommentParams = IssueRef & { body: string };

export function buildConversationId(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${String(number)}`;
}

export function parseConversationId(conversationId: string): CommentTarget | null {
  const regex = /^([^/]+)\/([^#]+)#(\d+)$/;
  const match = regex.exec(conversationId);
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: parseInt(match[3], 10) };
}

/**
 * Only an answer that proves nothing was written is repeated: a rate limit. A 5xx
 * or a missing response can follow a stored comment, so repeating it could post the
 * reply twice; the forge dispatch holds the same rule for every write.
 */
function isRateLimitedError(error: unknown): boolean {
  return error instanceof GitHubError && error.detail.kind === 'rate_limited';
}

export interface CommentDeliveryOptions {
  /** Per-user attribution is an App-mode feature; PAT mode always posts as the token owner. */
  appMode: boolean;
  /** The API client for a user's own token. */
  apiFor: (token: string) => GitHubApi;
  callApi: GitHubApiCall;
  retryDelayMs: (attempt: number) => number;
  /**
   * Resolve the originating user's personal GitHub token (App mode only).
   * Injected by the server when per-user GitHub is enabled; undefined otherwise.
   * When present, outbound comments are authored under the user's identity.
   */
  getUserToken?: (userId: string) => Promise<string | undefined>;
}

/** Posts comments to issues and PRs: chunking, retries and per-user attribution. */
export class CommentDelivery {
  /**
   * The Archon user a post is authored as (App mode): the author of the comment being handled,
   * carried into the runs that handling starts. Scoped to that work, never to the thread, so
   * a later comment by someone else cannot change who a run's posts come from. Outside it,
   * posts come from the installation.
   */
  private readonly actor = new AsyncLocalStorage<string | undefined>();
  /** userId → the user's token, kept briefly so each comment does not read the token store. */
  private readonly userTokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(private readonly options: CommentDeliveryOptions) {}

  /** Run `body` with every post it makes, and every run it starts, authored as `userId`. */
  asActor<T>(userId: string | undefined, body: () => Promise<T>): Promise<T> {
    return this.actor.run(userId, body);
  }

  /**
   * Send a message to a GitHub issue or PR.
   * Splits a long message into parts that each fit a comment.
   * Throws on failure so caller can handle appropriately.
   */
  async send(conversationId: string, message: string): Promise<void> {
    const target = parseConversationId(conversationId);
    if (!target) {
      getLog().error({ conversationId }, 'github.invalid_conversation_id');
      return;
    }

    getLog().debug({ conversationId, messageLength: message.length }, 'github.send_message');

    if (message.length <= MAX_LENGTH) {
      await this.post(target, message);
      return;
    }
    getLog().debug({ messageLength: message.length }, 'github.message_splitting');
    const chunks = splitMessage(message, MAX_LENGTH - 500);

    // Fail-fast: if any chunk fails, stop and propagate error with context
    for (let i = 0; i < chunks.length; i++) {
      try {
        await this.post(target, chunks[i]);
      } catch (error) {
        const err = error as Error;
        getLog().error(
          { err, chunkIndex: i + 1, totalChunks: chunks.length, conversationId },
          'github.chunk_post_failed'
        );
        // Wrap error with context about partial delivery
        const partialError = new Error(
          `Failed to post comment chunk ${String(i + 1)}/${String(chunks.length)}. ` +
            `${String(i)} chunk(s) were posted before failure.`
        );
        partialError.cause = error;
        throw partialError;
      }
    }
  }

  /**
   * Post a single comment to a GitHub issue or PR.
   * Retries a rate-limited post with backoff (3 attempts max); any other failure
   * is final. Throws the original error so caller can handle appropriately.
   */
  private async post(target: CommentTarget, message: string): Promise<void> {
    const conversationId = buildConversationId(target.owner, target.repo, target.number);
    const params = {
      owner: target.owner,
      repo: target.repo,
      issue_number: target.number,
      body: `${message}\n\n${BOT_RESPONSE_MARKER}`,
    };
    const actorUserId = this.options.appMode ? this.actor.getStore() : undefined;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await this.postOnce(params, conversationId, actorUserId);
        return;
      } catch (error) {
        const isRateLimited = isRateLimitedError(error);
        if (attempt < MAX_ATTEMPTS && isRateLimited) {
          const delay = this.options.retryDelayMs(attempt);
          getLog().warn(
            { attempt, maxRetries: MAX_ATTEMPTS, conversationId, delayMs: delay },
            'github.comment_post_retry'
          );
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        getLog().error(
          {
            err: error,
            conversationId,
            attempt,
            maxRetries: MAX_ATTEMPTS,
            wasRateLimited: isRateLimited,
            messageLength: message.length,
          },
          'github.comment_post_failed'
        );
        throw error;
      }
    }
  }

  private async postOnce(
    params: CommentParams,
    conversationId: string,
    actorUserId: string | undefined
  ): Promise<void> {
    if (actorUserId && (await this.postAsUser(actorUserId, params, conversationId))) return;
    await this.options.callApi(params.owner, params.repo, api => api.createComment(params));
    getLog().debug({ conversationId, attribution: 'bot' }, 'github.comment_posted');
  }

  /**
   * Prefer the originating user's token so the comment shows under their
   * avatar. On 401 (revoked/expired) evict and fall back to the bot's
   * installation token rather than failing the reply.
   */
  private async postAsUser(
    userId: string,
    params: CommentParams,
    conversationId: string
  ): Promise<boolean> {
    const token = await this.userToken(userId);
    if (!token) return false;
    try {
      await this.options.apiFor(token).createComment(params);
      getLog().debug({ conversationId, attribution: 'user' }, 'github.comment_posted');
      return true;
    } catch (err) {
      if (!(err instanceof GitHubError && err.status === 401)) throw err;
      this.userTokens.delete(userId);
      getLog().warn({ conversationId }, 'github.user_token_comment_fallback');
      return false;
    }
  }

  /**
   * The given user's token, or undefined when per-user routing is unavailable
   * (no resolver, or the user isn't connected). The underlying token store refreshes on read, so a brief TTL
   * bounds staleness without re-fetching the token per comment.
   */
  private async userToken(userId: string): Promise<string | undefined> {
    const { getUserToken } = this.options;
    if (!getUserToken) return undefined;
    const cached = this.userTokens.get(userId);
    if (cached && Date.now() < cached.expiresAt) return cached.token;
    let token: string | undefined;
    try {
      token = await getUserToken(userId);
    } catch (err) {
      getLog().warn({ err: toError(err), userId }, 'github.user_token_resolve_failed');
      return undefined;
    }
    if (token) this.userTokens.set(userId, { token, expiresAt: Date.now() + 5 * 60 * 1000 });
    return token;
  }
}
