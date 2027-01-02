/**
 * One direct-chat turn: send the prompt to the provider, stream or batch its reply, and
 * report its telemetry through `reportChatTurn`.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { captureChatTurn, type TelemetryUsageProperties } from '@archon/paths';
import type { IPlatformAdapter, Conversation } from '../types';
import type { ResultChunk, SendQueryOptions, TokenUsage } from '@archon/providers/types';
import {
  addResultUsage,
  sessionPreview,
  type MessageChunk,
  type ResultUsageTotal,
} from '@archon/provider-contract';
import { formatToolCall } from '@archon/workflows/utils/tool-formatter';
import { withStaleResumeRetry } from '@archon/workflows/stale-resume';
import { classifyAndFormatError, formatProviderFailure } from '../utils/error-formatter';
import { toError } from '../utils/error';
import type { getAgentProvider } from '../services/provider-admission';
import { getLog } from './agent-log';
import { joinReplyBlocks, shiftReplyChunk, type ReplyChunk } from './batch-reply';
import { chatWriters } from './chat-writers';

// ─── Constants ───────────────────────────────────────────────────────────────

/** Max assistant text chunks to keep in batch mode (oldest are dropped) */
const MAX_BATCH_ASSISTANT_CHUNKS = 20;
/** Max total chunks (assistant + tool) to keep in batch mode */
const MAX_BATCH_TOTAL_CHUNKS = 200;

// ─── Session Helpers ────────────────────────────────────────────────────────

async function tryPersistSessionId(
  sessionId: string,
  assistantSessionId: string | null
): Promise<void> {
  try {
    await chatWriters.updateSession(sessionId, assistantSessionId);
  } catch (error) {
    getLog().error(
      {
        err: error as Error,
        sessionId,
        ...(assistantSessionId
          ? { persistedValuePreview: sessionPreview(assistantSessionId) }
          : {}),
      },
      'session_id_persist_failed'
    );
    tellOperator(
      `The chat session was not saved, so the next message may not continue it: ${(error as Error).message}`
    );
  }
}

/**
 * One direct-chat turn's telemetry state. Every `chat_turn_handled` for the turn goes
 * through {@link reportChatTurn}, so the dispatcher's failure report can tell whether a
 * mode handler already reported and never counts one turn twice.
 */
export interface ChatTurn {
  readonly startedAt: number;
  reported: boolean;
  result?: TurnResult;
  /** The turn ended in failure, which `handleMessage` returns as its outcome. */
  failed: boolean;
}

/**
 * The chat message for a failed turn's result. The provider's typed failure decides the
 * advice, as it decides retry in the workflow engine. A result without one comes from a
 * provider that does not report `failure` yet; its subtype and SDK detail are shown as
 * diagnostics without inferred advice.
 */
function resultFailureMessage(
  msg: ResultChunk,
  { platform, credentialValues }: ChatTurnInput
): string {
  if (msg.failure !== undefined) return formatProviderFailure(msg.failure, credentialValues);
  const errorDetail = [msg.errorSubtype, ...(msg.errors ?? [])].filter(Boolean).join(': ');
  return classifyAndFormatError(
    new Error(errorDetail || 'AI result error'),
    platform,
    credentialValues
  );
}

export function reportChatTurn(
  turn: ChatTurn,
  props: Omit<Parameters<typeof captureChatTurn>[0], keyof TelemetryUsageProperties>
): void {
  turn.reported = true;
  turn.failed = props.outcome === 'failed';
  captureChatTurn({
    ...props,
    costUsd: turn.result?.cost,
    tokensIn: turn.result?.tokens?.input,
    tokensOut: turn.result?.tokens?.output,
    cacheReadTokens: turn.result?.tokens?.cacheRead,
    cacheWriteTokens: turn.result?.tokens?.cacheWrite,
    cachePartialTokens: turn.result?.tokens?.cachePartial,
  });
}

/** Everything one chat turn's mode handler reads, built once by `handleMessage`. */
export interface ChatTurnInput {
  readonly turn: ChatTurn;
  readonly platform: IPlatformAdapter;
  readonly conversationId: string;
  readonly aiClient: ReturnType<typeof getAgentProvider>;
  readonly fullPrompt: string;
  readonly cwd: string;
  readonly session: { id: string; assistant_session_id: string | null };
  readonly conversation: Conversation;
  readonly requestOptions: SendQueryOptions;
  /** See `ChatTurnRequest.credentialValues`. */
  readonly credentialValues: readonly string[];
}

/** Usage summed over every `result` chunk of the turn, as the workflow engine sums a node. */
type TurnResult = ResultUsageTotal & { stopReason?: string };

/**
 * The turn's provider stream. A resume the provider reports as stale is retried once on a
 * fresh session, with the stored id cleared first and the user told the context is gone.
 */
function turnChunks(input: ChatTurnInput): ReturnType<typeof withStaleResumeRetry> {
  const { aiClient, fullPrompt, cwd, session, requestOptions, platform, conversationId } = input;
  return withStaleResumeRetry(
    resumeSessionId => aiClient.sendQuery(fullPrompt, cwd, resumeSessionId, requestOptions),
    session.assistant_session_id ?? undefined,
    {
      logContext: { conversationId },
      onRetry: async () => {
        await tryPersistSessionId(session.id, null);
        await platform
          .sendMessage(
            conversationId,
            '⚠️ The previous conversation session could not be resumed, so this reply starts a new session without the earlier context.'
          )
          .catch((e: unknown) => {
            getLog().error({ err: toError(e), conversationId }, 'stale_resume_notice_send_failed');
          });
      },
    }
  );
}

/**
 * Stores the session a provider announces before its result, the moment it arrives, so a
 * turn stopped or failed before any `result` still leaves the conversation resumable.
 * A later `result` overrides it through `sessionIdAfterResult`; a stale-resume retry
 * clears it before the fresh attempt announces its own.
 */
async function persistAnnouncedSession(input: ChatTurnInput, sessionId: string): Promise<void> {
  await tryPersistSessionId(input.session.id, sessionId);
}

/**
 * The provider session id to persist after a `result` chunk. Any `error_during_execution`
 * result clears the stored id, so the next message starts fresh rather than resuming a
 * session that may be broken. A stale resume the provider confirmed never reaches here:
 * `turnChunks` already retried it.
 */
async function sessionIdAfterResult(
  input: ChatTurnInput,
  msg: ResultChunk,
  current: string | undefined
): Promise<string | undefined> {
  if (msg.isError && msg.errorSubtype === 'error_during_execution') {
    getLog().warn(
      {
        conversationId: input.conversationId,
        errorSubtype: msg.errorSubtype,
        ...(msg.sessionId ? { staleSessionIdPreview: sessionPreview(msg.sessionId) } : {}),
        errors: msg.errors,
        stopReason: msg.stopReason,
      },
      'clearing_stale_session_id'
    );
    await tryPersistSessionId(input.session.id, null);
    return undefined;
  }
  if (msg.sessionId) return msg.sessionId;
  // A result without an id leaves the stored one, including a session announced earlier.
  return current;
}

/**
 * Whether the operator stopped this turn. Read from the signal the orchestrator owns,
 * never from the provider's error text: every provider ends an aborted query by throwing,
 * and the wording of that throw is not a contract.
 */
function turnStopped(input: ChatTurnInput): boolean {
  return input.requestOptions.abortSignal?.aborted === true;
}

function resultFailed(msg: ResultChunk): boolean {
  // Defense-in-depth: errorSubtype === 'success' is the Claude SDK's marker
  // for a clean stop_sequence termination (the SDK sets is_error: true
  // alongside subtype: 'success' to encode "non-default termination, not a
  // failure"). The Claude provider already filters this; the guard here
  // defends against a third-party IAgentProvider that forwards the SDK
  // pair raw — without it, direct chat would surface a spurious error to
  // the user and drop the actual conversation output.
  return msg.failure !== undefined || (msg.isError === true && msg.errorSubtype !== 'success');
}

/**
 * The provider stream for a turn the operator may stop. After a stop, a provider may end
 * the stream by throwing, by reporting a failure result, or by simply ending it (Claude
 * does when nothing was streamed yet); each counts as a stopped reply, not a failure.
 * A successful result does not end the reply early: Claude reports one and keeps the turn
 * open while background tasks run, so a stop at any point before the stream ends stopped
 * the reply. A throw without a stop still fails the turn.
 */
function stoppableChunks(input: ChatTurnInput): {
  chunks: AsyncGenerator<MessageChunk>;
  stopped: () => boolean;
} {
  let stopped = false;
  async function* chunks(): AsyncGenerator<MessageChunk> {
    try {
      for await (const msg of turnChunks(input)) {
        if (msg.type === 'result' && resultFailed(msg) && turnStopped(input)) break;
        yield msg;
      }
    } catch (error) {
      if (!turnStopped(input)) throw error;
    }
    stopped = turnStopped(input);
  }
  return { chunks: chunks(), stopped: () => stopped };
}

/**
 * When the `result` chunk is a failure, tell the user, persist the session and report the
 * failed turn. Returns whether it was one; the turn then ends.
 */
async function reportFailedResult(
  input: ChatTurnInput,
  msg: ResultChunk,
  newSessionId: string | undefined
): Promise<boolean> {
  if (!resultFailed(msg)) return false;
  const { turn, platform, conversationId, aiClient, session, requestOptions } = input;
  getLog().warn(
    {
      conversationId,
      errorSubtype: msg.errorSubtype,
      failureClass: msg.failure?.class,
      evidence: msg.failure?.evidence,
      errors: msg.errors,
      stopReason: msg.stopReason,
    },
    'ai_result_error'
  );
  await platform.sendMessage(conversationId, resultFailureMessage(msg, input));
  if (newSessionId) {
    await tryPersistSessionId(session.id, newSessionId);
  }
  // Anonymous telemetry: AI returned an error result for this chat turn.
  reportChatTurn(turn, {
    platform: platform.getPlatformType(),
    provider: aiClient.getType(),
    model: requestOptions.model,
    durationMs: Date.now() - turn.startedAt,
    outcome: 'failed',
  });
  return true;
}

function persistReply(input: ChatTurnInput, text: string): void {
  const { platform, conversationId, conversation } = input;
  // Adapter-owned storage must not get a second copy of the assistant reply (#1182).
  if (platform.capabilities.messagePersistence === 'core' && text) {
    chatWriters.addMessage(conversation.id, 'assistant', text).catch((e: unknown) => {
      const err = e instanceof Error ? e : new Error(String(e));
      getLog().warn(
        { err, errorType: err.constructor.name, conversationId },
        'orchestrator.assistant_message_persist_failed'
      );
      tellOperator(`The reply was not saved to the conversation: ${err.message}`);
    });
  }
}

/** Persist the reply, send the result footer and report the completed turn. */
async function completeChatTurn(input: ChatTurnInput, text: string): Promise<void> {
  const { turn, platform, conversationId, aiClient, requestOptions } = input;
  persistReply(input, text);
  await maybeSendResultFooter(platform, conversationId, turn.result);
  reportChatTurn(turn, {
    platform: platform.getPlatformType(),
    provider: aiClient.getType(),
    model: requestOptions.model,
    // durationMs deliberately measures from mode-handler entry — it includes
    // pre-AI setup, i.e. "time the user waited", not pure model latency.
    durationMs: Date.now() - turn.startedAt,
    outcome: 'completed',
  });
}

/**
 * End a turn the operator stopped: keep the partial reply, which the caller has already
 * sent, and mark where it was cut off. The marker is a message of its own so it persists
 * and renders on every adapter, also when nothing was streamed yet. The stored session
 * is kept, so the next message resumes the same context.
 */
async function finishStoppedTurn(input: ChatTurnInput, partialText: string): Promise<void> {
  const { turn, platform, conversationId, aiClient, requestOptions } = input;
  getLog().info({ conversationId }, 'chat_turn_stopped');
  persistReply(input, partialText);
  await platform.sendMessage(conversationId, 'Response stopped.', {
    category: 'chat_interrupted',
    segment: 'new',
  });
  await maybeSendResultFooter(platform, conversationId, turn.result);
  reportChatTurn(turn, {
    platform: platform.getPlatformType(),
    provider: aiClient.getType(),
    model: requestOptions.model,
    durationMs: Date.now() - turn.startedAt,
    outcome: 'cancelled',
  });
}

async function reportUnansweredToolFailure(input: ChatTurnInput): Promise<void> {
  const { platform, conversationId, aiClient, requestOptions, turn } = input;
  await platform.sendMessage(
    conversationId,
    'A tool failed or was cancelled, and the assistant returned no follow-up reply. The requested action may not have completed. Check the run status before retrying.'
  );
  await maybeSendResultFooter(platform, conversationId, turn.result);
  reportChatTurn(turn, {
    platform: platform.getPlatformType(),
    provider: aiClient.getType(),
    model: requestOptions.model,
    durationMs: Date.now() - turn.startedAt,
    outcome: 'failed',
  });
}

// ─── Streaming Mode ─────────────────────────────────────────────────────────

/**
 * Whether a tool update leaves the turn unanswered. A refusal for a call this turn never
 * started is an observation, not a failure: the provider declined a background command
 * after the answer, and the answer still stands.
 */
function updateFailsTheTurn(
  update: Extract<MessageChunk, { type: 'tool_call_update' }>,
  startedToolCalls: ReadonlySet<string>
): boolean {
  if (update.refused === true && !startedToolCalls.has(update.toolCallId)) return false;
  return update.status === 'failed' || update.status === 'cancelled';
}

async function streamReply(input: ChatTurnInput) {
  const { turn, platform, conversationId } = input;
  const allMessages: string[] = [];
  let newSessionId: string | undefined;
  let toolFailed = false;
  const startedToolCalls = new Set<string>();
  const stream = stoppableChunks(input);

  for await (const msg of stream.chunks) {
    switch (msg.type) {
      case 'agent_message_chunk':
        if (msg.text.trim()) toolFailed = false;
        allMessages.push(msg.text);
        await platform.sendMessage(conversationId, msg.text);
        break;
      case 'tool_call': {
        startedToolCalls.add(msg.toolCallId);
        const toolMessage = formatToolCall(msg.name, msg.rawInput, msg.title);
        await platform.sendMessage(conversationId, toolMessage, {
          category: 'tool_call_formatted',
        });
        await platform.sendStructuredEvent?.(conversationId, msg);
        break;
      }
      case 'tool_call_update': {
        toolFailed ||= updateFailsTheTurn(msg, startedToolCalls);
        await platform.sendStructuredEvent?.(conversationId, msg);
        break;
      }
      case 'warning': {
        await platform.sendMessage(conversationId, `⚠️ ${msg.message}`);
        break;
      }
      case 'session':
        await persistAnnouncedSession(input, msg.sessionId);
        break;
      case 'result': {
        turn.result = {
          ...addResultUsage(turn.result ?? {}, msg),
          stopReason: msg.stopReason ?? turn.result?.stopReason,
        };
        newSessionId = await sessionIdAfterResult(input, msg, newSessionId);
        if (await reportFailedResult(input, msg, newSessionId)) return null;
        await platform.sendStructuredEvent?.(conversationId, msg);
        break;
      }
    }
  }
  return { allMessages, newSessionId, toolFailed, stopped: stream.stopped() };
}

/**
 * Stream mode: send text chunks immediately for real-time UX (web, stream-mode chat plugins).
 */
export async function handleStreamMode(input: ChatTurnInput): Promise<void> {
  const { session, conversationId } = input;
  const reply = await streamReply(input);
  if (reply === null) return;
  const { allMessages, newSessionId, toolFailed, stopped } = reply;

  if (newSessionId) {
    await tryPersistSessionId(session.id, newSessionId);
  }

  // The partial reply was already streamed. A tool the stop cancelled is not a failure.
  if (stopped) return finishStoppedTurn(input, allMessages.join(''));

  if (toolFailed) return reportUnansweredToolFailure(input);

  if (allMessages.length === 0) {
    // Intentionally NOT counted in chat_turn_handled — an empty response is
    // neither a completed nor a failed turn worth measuring.
    getLog().debug({ conversationId }, 'no_ai_response');
    return;
  }

  const fullResponse = allMessages.join('');
  // Text was already streamed — nothing more to send.
  await completeChatTurn(input, fullResponse);
}

// ─── Batch Mode ─────────────────────────────────────────────────────────────

function appendBatchAssistantChunk(messages: ReplyChunk[], chunk: ReplyChunk): boolean {
  messages.push(chunk);
  if (messages.length <= MAX_BATCH_ASSISTANT_CHUNKS) return false;
  shiftReplyChunk(messages);
  return true;
}

async function collectBatchChunks(input: ChatTurnInput) {
  const { turn, platform, conversationId } = input;
  const allChunks: { type: string; content: string }[] = [];
  const assistantMessages: ReplyChunk[] = [];
  let assistantChunksTruncated = false;
  let totalChunksTruncated = false;
  let newSessionId: string | undefined;
  let toolFailed = false;
  const startedToolCalls = new Set<string>();
  const stream = stoppableChunks(input);

  for await (const msg of stream.chunks) {
    switch (msg.type) {
      case 'agent_message_chunk':
        if (msg.text.trim()) toolFailed = false;
        allChunks.push({ type: 'assistant', content: msg.text });
        assistantChunksTruncated =
          appendBatchAssistantChunk(assistantMessages, msg) || assistantChunksTruncated;
        break;
      case 'tool_call':
        {
          startedToolCalls.add(msg.toolCallId);
          const toolMessage = formatToolCall(msg.name, msg.rawInput, msg.title);
          allChunks.push({ type: 'tool', content: toolMessage });
          getLog().debug({ toolName: msg.name }, 'tool_call');
        }
        break;
      case 'tool_call_update':
        toolFailed ||= updateFailsTheTurn(msg, startedToolCalls);
        break;
      case 'warning':
        // A warning surfaces as it arrives, not batched into the reply.
        await platform.sendMessage(conversationId, `⚠️ ${msg.message}`);
        break;
      case 'session':
        await persistAnnouncedSession(input, msg.sessionId);
        break;
      case 'result':
        turn.result = {
          ...addResultUsage(turn.result ?? {}, msg),
          stopReason: msg.stopReason ?? turn.result?.stopReason,
        };
        newSessionId = await sessionIdAfterResult(input, msg, newSessionId);
        if (await reportFailedResult(input, msg, newSessionId)) return;
    }

    if (allChunks.length > MAX_BATCH_TOTAL_CHUNKS) {
      allChunks.shift();
      totalChunksTruncated = true;
    }
  }

  return {
    allChunks,
    assistantMessages,
    assistantChunksTruncated,
    totalChunksTruncated,
    newSessionId,
    toolFailed,
    stopped: stream.stopped(),
  };
}

/**
 * Batch mode: accumulate the message chunks and send them as one reply.
 * Used by Slack, GitHub, batch-mode chat plugins, and CLI.
 */
export async function handleBatchMode(input: ChatTurnInput): Promise<void> {
  const batch = await collectBatchChunks(input);
  if (!batch) return;
  const {
    allChunks,
    assistantMessages,
    assistantChunksTruncated,
    totalChunksTruncated,
    newSessionId,
    toolFailed,
    stopped,
  } = batch;
  const { platform, conversationId, session } = input;
  if (newSessionId) {
    await tryPersistSessionId(session.id, newSessionId);
  }

  if (assistantChunksTruncated || totalChunksTruncated) {
    getLog().warn(
      {
        assistantChunksTruncated,
        totalChunksTruncated,
        maxAssistantChunks: MAX_BATCH_ASSISTANT_CHUNKS,
        maxTotalChunks: MAX_BATCH_TOTAL_CHUNKS,
      },
      'batch_mode_chunks_truncated'
    );
    if (assistantChunksTruncated)
      tellOperator('The reply was too long to keep whole, so its beginning is missing.');
  }

  getLog().debug(
    { totalChunks: allChunks.length, assistantMessages: assistantMessages.length },
    'batch_mode_chunks_received'
  );

  // Tool calls never reach assistantMessages: they arrive as their own events.
  const finalMessage = joinReplyBlocks(assistantMessages);

  if (stopped) {
    if (finalMessage) await platform.sendMessage(conversationId, finalMessage);
    return finishStoppedTurn(input, finalMessage);
  }

  if (toolFailed) return reportUnansweredToolFailure(input);

  if (!finalMessage) {
    // Intentionally NOT counted in chat_turn_handled — an empty response is
    // neither a completed nor a failed turn worth measuring.
    getLog().debug({ conversationId }, 'no_ai_response');
    return;
  }

  getLog().debug({ messageLength: finalMessage.length }, 'sending_final_message');
  await platform.sendMessage(conversationId, finalMessage);
  await completeChatTurn(input, finalMessage);
}

/**
 * Call the adapter's optional `sendResultFooter` hook with the final result
 * metadata from a direct-chat turn. Skips when the adapter doesn't implement
 * it, when there's no metadata to surface, or when the call itself fails —
 * cost footers are informational and must not block the conversation.
 */
async function maybeSendResultFooter(
  platform: IPlatformAdapter,
  conversationId: string,
  info: { cost?: number; tokens?: TokenUsage; stopReason?: string } | undefined
): Promise<void> {
  if (!info) return;
  if (info.cost === undefined && info.tokens === undefined) return;
  if (!platform.sendResultFooter) return;
  try {
    await platform.sendResultFooter(conversationId, info);
  } catch (error) {
    getLog().warn({ err: toError(error), conversationId }, 'orchestrator.result_footer_failed');
  }
}
