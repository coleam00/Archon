import { webPolicy } from '@archon/adapters/web/policy';
import { createLogger } from '@archon/paths';
import type { PlatformStructuredEvent } from '@archon/workflows/deps';
import type { MessageMetadata } from '@archon/core';
import { toPersistedMessageMetadata } from '@archon/core/types';
import type { MessagesStoredSseEvent, WarningSseEvent } from './conversation-event.schemas';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('adapter.web.persistence');
  return cachedLog;
}

type ToolCallUpdate = Extract<PlatformStructuredEvent, { type: 'tool_call_update' }>;

interface BufferedToolCall {
  /** The provider's id for the call; its result is matched on it. Not persisted. */
  toolCallId: string;
  name: string;
  input: Extract<PlatformStructuredEvent, { type: 'tool_call' }>['rawInput'];
  startedAt: number;
  duration?: number;
  output?: string;
  /** How the call ended, as the provider reported it. */
  status?: ToolCallUpdate['status'];
  exitCode?: number;
}

interface BufferedSegment {
  content: string;
  toolCalls: BufferedToolCall[];
  metadata?: MessageMetadata;
}

interface AssistantBuffer {
  segments: BufferedSegment[];
}

/**
 * Why a chat is saved. A `final` save (the end of a turn, shutdown) stores every tool call, also
 * one that never got a result. An `interim` save keeps a running call, and the reply after it,
 * in memory until the result arrives.
 */
export type SaveKind = 'interim' | 'final';

/**
 * Messages about a run, which stand alone: each is saved as it arrives and never enters the
 * buffer of the reply being written. A run is not tied to a turn, so the end of one may never
 * come to save them.
 */
const STANDS_ALONE: ReadonlySet<MessageMetadata['category']> = new Set([
  'workflow_status',
  'workflow_dispatch_status',
  'workflow_result',
]);

export class MessagePersistence {
  private assistantBuffer = new Map<string, AssistantBuffer>();
  /** Each web conversation's database id by its platform id, read on its first save. */
  private databaseIds = new Map<string, string>();
  /** The last save of each conversation still being written; the next one waits for it. */
  private saves = new Map<string, Promise<void>>();

  constructor(private emitEvent: (conversationId: string, event: string) => Promise<void>) {}

  appendText(conversationId: string, message: string, metadata?: MessageMetadata): void {
    if (metadata?.category === 'tool_call_formatted') {
      getLog().debug({ conversationId }, 'persistence_skip_tool_call_formatted');
      return;
    }

    if (metadata?.category === 'isolation_context') {
      getLog().debug({ conversationId }, 'persistence_skip_isolation_context');
      return;
    }

    if (STANDS_ALONE.has(metadata?.category)) {
      const card = { content: message, toolCalls: [], metadata };
      void this.save(conversationId, [...this.takeReadySegments(conversationId, 'card'), card]);
      return;
    }

    // Buffer assistant text for persistence (segment-based to preserve message structure)
    const buf = this.assistantBuffer.get(conversationId) ?? { segments: [] };
    const lastSeg = buf.segments[buf.segments.length - 1];
    const segmentDirective = metadata?.segment ?? 'auto';

    // Start a new segment when:
    // 1. No segments yet
    // 2. Previous segment has tool calls (text after tool = new message in live view)
    // 3. The relayed node text changes owner (another node's text, or an engine notice
    //    after a relay): a segment keeps its first send's metadata, so merging them
    //    would mislabel the rest. Chat text is never marked, so chat is unaffected.
    const needsNewSegment =
      !lastSeg ||
      segmentDirective === 'new' ||
      (segmentDirective === 'auto' &&
        (lastSeg.toolCalls.length > 0 ||
          metadata?.nodeText?.stepName !== lastSeg.metadata?.nodeText?.stepName));

    if (needsNewSegment) {
      buf.segments.push({
        content: message,
        toolCalls: [],
        metadata,
      });
    } else {
      lastSeg.content += message;
    }
    this.assistantBuffer.set(conversationId, buf);

    // Bound the buffer: save what is ready once it holds too many segments
    if (needsNewSegment && buf.segments.length > 50) {
      getLog().warn({ conversationId, segments: buf.segments.length }, 'assistant_buffer_overflow');
      void this.flush(conversationId, 'interim');
    }
  }

  /** Buffer a tool call for persistence (direct chat path). */
  appendToolCall(
    conversationId: string,
    tool: {
      toolCallId: string;
      name: string;
      input: Extract<PlatformStructuredEvent, { type: 'tool_call' }>['rawInput'];
    }
  ): void {
    const buf = this.assistantBuffer.get(conversationId) ?? { segments: [] };
    if (buf.segments.length === 0) {
      buf.segments.push({ content: '', toolCalls: [] });
    }
    const lastSeg = buf.segments[buf.segments.length - 1];
    lastSeg.toolCalls.push({
      toolCallId: tool.toolCallId,
      name: tool.name,
      input: tool.input,
      startedAt: Date.now(),
    });
    this.assistantBuffer.set(conversationId, buf);
  }

  /** Record how the buffered tool call with this id ended. */
  appendToolResult(
    conversationId: string,
    toolCallId: string,
    output: string,
    duration: number,
    outcome?: Pick<ToolCallUpdate, 'status' | 'exitCode'>
  ): void {
    const buf = this.assistantBuffer.get(conversationId);
    if (!buf) {
      getLog().warn({ conversationId, toolCallId }, 'tool_result_dropped_no_buffer');
      return;
    }
    let matched = false;
    for (let i = buf.segments.length - 1; i >= 0; i--) {
      const seg = buf.segments[i];
      const tc = seg.toolCalls.find(t => t.toolCallId === toolCallId && t.output === undefined);
      if (tc) {
        tc.output = output;
        tc.duration = duration;
        if (outcome) {
          tc.status = outcome.status;
          if (outcome.exitCode !== undefined) tc.exitCode = outcome.exitCode;
        }
        matched = true;
        break;
      }
    }
    if (!matched) {
      getLog().warn({ conversationId, toolCallId }, 'tool_result_no_matching_tool_call');
    }
  }

  /**
   * Save what is buffered for a conversation, as far as `kind` allows. Resolves once that and
   * every earlier save of the conversation is written; a failed save is reported, not thrown.
   */
  flush(conversationId: string, kind: SaveKind): Promise<void> {
    return this.save(conversationId, this.takeReadySegments(conversationId, kind));
  }

  /**
   * Write one conversation's saves one after another: messages are read back in the order they
   * were inserted.
   */
  private save(conversationId: string, ready: BufferedSegment[]): Promise<void> {
    const earlier = this.saves.get(conversationId) ?? Promise.resolve();
    if (ready.length === 0) return earlier;
    const saved = earlier
      .then(() => this.store(conversationId, ready))
      .finally(() => {
        if (this.saves.get(conversationId) === saved) this.saves.delete(conversationId);
      });
    this.saves.set(conversationId, saved);
    return saved;
  }

  /**
   * Insert segments as individual message rows. Each segment maps to one ChatMessage in the
   * frontend, preserving the same structure as the live streaming view (text+tools interleaving).
   *
   * Reports the outcome on the conversation's stream: `messages_stored` when it stored
   * something, which is what the console reads messages on, and `warning` when a save failed.
   */
  private async store(conversationId: string, ready: BufferedSegment[]): Promise<void> {
    let stored = false;
    try {
      const dbId = await this.databaseId(conversationId);
      const { routeWriters } = await import('../../services/route-writers');
      for (const seg of ready) {
        if (!seg.content && seg.toolCalls.length === 0) continue;
        const toolCalls = seg.toolCalls.map(tc => ({
          name: tc.name,
          input: tc.input,
          duration: tc.duration,
          ...(tc.output !== undefined ? { output: tc.output } : {}),
          ...(tc.status !== undefined ? { status: tc.status } : {}),
          ...(tc.exitCode !== undefined ? { exitCode: tc.exitCode } : {}),
        }));
        const metadata = {
          ...toPersistedMessageMetadata(seg.metadata),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        };
        await routeWriters.addMessage(dbId, 'assistant', seg.content, metadata);
        stored = true;
      }
    } catch (e: unknown) {
      getLog().error({ conversationId, err: e }, 'message_persistence_failed');
      void this.emitEvent(
        conversationId,
        JSON.stringify({
          type: 'warning',
          message: 'Assistant response could not be saved to history',
          timestamp: Date.now(),
        } satisfies WarningSseEvent)
      );
    }
    if (stored) {
      void this.emitEvent(
        conversationId,
        JSON.stringify({
          type: 'messages_stored',
          timestamp: Date.now(),
        } satisfies MessagesStoredSseEvent)
      );
    }
  }

  private async databaseId(conversationId: string): Promise<string> {
    const known = this.databaseIds.get(conversationId);
    if (known) return known;
    const { getConversationByPlatformId } = await import('@archon/core/db/conversations');
    const conversation = await getConversationByPlatformId(webPolicy.id, conversationId);
    if (!conversation) throw new Error(`Web conversation ${conversationId} has no database row`);
    this.databaseIds.set(conversationId, conversation.id);
    return conversation.id;
  }

  /**
   * Take the segments a save may store out of the buffer. A segment is open while one of its
   * tool calls has no result, and, when a message that stands alone arrives (`card`), while it is
   * the text being written: that text must not be split. An open segment and everything after it
   * stay, so `appendToolResult` and `appendText` still find them; a `final` save takes all.
   *
   * Synchronous, so what arrives during the write goes into what is left or a fresh buffer.
   */
  private takeReadySegments(conversationId: string, kind: SaveKind | 'card'): BufferedSegment[] {
    const segments = this.assistantBuffer.get(conversationId)?.segments ?? [];
    const firstOpen =
      kind === 'final'
        ? -1
        : segments.findIndex(
            (seg, i) =>
              seg.toolCalls.some(tc => tc.output === undefined) ||
              (kind === 'card' && i === segments.length - 1 && seg.toolCalls.length === 0)
          );
    const ready = segments.splice(0, firstOpen === -1 ? segments.length : firstOpen);
    if (segments.length === 0) this.assistantBuffer.delete(conversationId);

    for (const tc of ready.flatMap(seg => seg.toolCalls)) {
      tc.duration ??= Date.now() - tc.startedAt;
    }
    return ready;
  }

  /**
   * Flush every conversation with something buffered or still being written. Used by shutdown
   * and periodic flush.
   */
  async flushAll(kind: SaveKind): Promise<void> {
    const ids = [...new Set([...this.assistantBuffer.keys(), ...this.saves.keys()])];
    if (ids.length === 0) return;
    getLog().info({ count: ids.length }, 'flush_all_started');
    await Promise.allSettled(ids.map(id => this.flush(id, kind)));
    getLog().info({ count: ids.length }, 'flush_all_completed');
  }

  private periodicFlushTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * Start a periodic timer that flushes all buffered conversations every 30s.
   * Ensures text and finished tool calls are persisted even if the lock-release flush is missed.
   */
  startPeriodicFlush(): void {
    if (this.periodicFlushTimer) return;
    this.periodicFlushTimer = setInterval(() => {
      this.flushAll('interim').catch((e: unknown) => {
        getLog().error({ err: e }, 'periodic_flush_failed');
      });
    }, 30_000);
  }

  stopPeriodicFlush(): void {
    if (this.periodicFlushTimer) {
      clearInterval(this.periodicFlushTimer);
      this.periodicFlushTimer = undefined;
    }
  }

  clearAll(): void {
    this.assistantBuffer.clear();
    this.databaseIds.clear();
  }
}
