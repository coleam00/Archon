import { webPolicy } from '@archon/adapters/web/policy';
import { createLogger } from '@archon/paths';
import type { PlatformStructuredEvent } from '@archon/workflows/deps';
import type { MessageMetadata } from '@archon/core';
import { toPersistedMessageMetadata } from '@archon/core/types';
import type { MessagesStoredSseEvent } from './conversation-event.schemas';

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
 * Messages about a run, which stand alone: a run a reply starts sends them while the reply is
 * still being written, and its next text must not join them.
 */
const OWN_SEGMENT: ReadonlySet<MessageMetadata['category']> = new Set([
  'workflow_status',
  'workflow_dispatch_status',
  'workflow_result',
]);

export class MessagePersistence {
  private assistantBuffer = new Map<string, AssistantBuffer>();
  /**
   * Each web conversation's database id by its platform id, read on its first save. The read
   * itself is kept, so saves that start during it stay in order.
   */
  private databaseIds = new Map<string, Promise<string>>();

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

    // Buffer assistant text for persistence (segment-based to preserve message structure)
    const buf = this.assistantBuffer.get(conversationId) ?? { segments: [] };
    const lastSeg = buf.segments[buf.segments.length - 1];
    const segmentDirective = metadata?.segment ?? 'auto';

    // Start a new segment when:
    // 1. No segments yet
    // 2. Previous segment has tool calls (text after tool = new message in live view)
    // 3. This message stands alone (`OWN_SEGMENT`)
    // 4. Previous segment stands alone (next text should be separate)
    // 5. The relayed node text changes owner (another node's text, or an engine notice
    //    after a relay): a segment keeps its first send's metadata, so merging them
    //    would mislabel the rest. Chat text is never marked, so chat is unaffected.
    const needsNewSegment =
      !lastSeg ||
      segmentDirective === 'new' ||
      (segmentDirective === 'auto' &&
        (lastSeg.toolCalls.length > 0 ||
          OWN_SEGMENT.has(metadata?.category) ||
          OWN_SEGMENT.has(lastSeg.metadata?.category) ||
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

    // Prevent unbounded buffer growth — force flush if too many segments
    if (buf.segments.length > 50) {
      getLog().warn({ conversationId, segments: buf.segments.length }, 'assistant_buffer_overflow');
      this.flush(conversationId).catch((e: unknown) => {
        getLog().error({ conversationId, err: e }, 'buffer_overflow_flush_failed');
      });
    }
  }

  /**
   * Buffer a tool call for persistence (direct chat path).
   * Finalizes duration on the previous running tool when a new one arrives.
   */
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
    // Finalize duration on previous running tool
    const now = Date.now();
    const prevTool = lastSeg.toolCalls[lastSeg.toolCalls.length - 1];
    if (prevTool && prevTool.duration === undefined) {
      prevTool.duration = now - prevTool.startedAt;
    }
    lastSeg.toolCalls.push({
      toolCallId: tool.toolCallId,
      name: tool.name,
      input: tool.input,
      startedAt: now,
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
   * Finalize all running tools in the buffer for a conversation.
   * Called on lock release to ensure the last tool gets a duration.
   */
  finalizeRunningTools(conversationId: string): void {
    const buf = this.assistantBuffer.get(conversationId);
    if (!buf) return;
    const now = Date.now();
    for (const seg of buf.segments) {
      const lastTool = seg.toolCalls[seg.toolCalls.length - 1];
      if (lastTool && lastTool.duration === undefined) {
        lastTool.duration = now - lastTool.startedAt;
      }
    }
  }

  /**
   * Flush buffered assistant segments to the database as individual message rows.
   * Each segment maps to one ChatMessage in the frontend, preserving the same
   * structure as the live streaming view (text+tools interleaving).
   *
   * Reports the outcome on the conversation's stream: `messages_stored` when it stored
   * something, which is what the console reads messages on, and `warning` when a save failed.
   */
  async flush(conversationId: string): Promise<void> {
    const ready = this.takeReadySegments(conversationId);
    if (ready.length === 0) return;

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
        })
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

  private databaseId(conversationId: string): Promise<string> {
    const known = this.databaseIds.get(conversationId);
    if (known) return known;
    const read = this.readDatabaseId(conversationId);
    this.databaseIds.set(conversationId, read);
    // The flush that waits for this read reports its failure; the next one reads again.
    read.catch(() => this.databaseIds.delete(conversationId));
    return read;
  }

  private async readDatabaseId(conversationId: string): Promise<string> {
    const { getConversationByPlatformId } = await import('@archon/core/db/conversations');
    const conversation = await getConversationByPlatformId(webPolicy.id, conversationId);
    if (!conversation) throw new Error(`Web conversation ${conversationId} has no database row`);
    return conversation.id;
  }

  private takeReadySegments(conversationId: string): BufferedSegment[] {
    // Snapshot and clear the buffer synchronously before any async work.
    // This prevents a race where concurrent appendText calls push segments
    // onto the same buf reference that is mid-flush: once the map entry is
    // cleared here, new appendText calls create a fresh buffer entry and
    // those segments won't be dropped when this flush completes.
    const buf = this.assistantBuffer.get(conversationId);
    if (!buf || buf.segments.length === 0) {
      this.assistantBuffer.delete(conversationId);
      return [];
    }

    // Pre-set `duration` on the last tool in each segment so terminal tool calls
    // (those that never receive an appendToolResult) don't satisfy the
    // `output === undefined && duration === undefined` in-flight condition below.
    this.finalizeRunningTools(conversationId);

    // Split: keep segments with in-flight tools (output pending) in the buffer
    // so appendToolResult can still find them. Only flush completed segments.
    const ready: BufferedSegment[] = [];
    const pending: BufferedSegment[] = [];
    for (const seg of buf.segments) {
      const hasInflightTool = seg.toolCalls.some(
        tc => tc.output === undefined && tc.duration === undefined
      );
      if (hasInflightTool) {
        pending.push(seg);
      } else {
        ready.push(seg);
      }
    }

    if (ready.length === 0) {
      // All segments have in-flight tools — nothing to flush yet
      return [];
    }

    if (pending.length > 0) {
      // Keep pending segments in the buffer for appendToolResult to find
      buf.segments = pending;
    } else {
      this.assistantBuffer.delete(conversationId);
    }

    return ready;
  }

  /**
   * Remove the last segment from the persistence buffer.
   * Called when emitRetract fires so retracted text doesn't get written to DB.
   */
  retractLastSegment(conversationId: string): void {
    const buf = this.assistantBuffer.get(conversationId);
    if (!buf || buf.segments.length === 0) return;
    const lastSeg = buf.segments[buf.segments.length - 1];
    if (lastSeg.toolCalls.length > 0) {
      // Preserve tool call records — only clear the text content
      lastSeg.content = '';
    } else {
      buf.segments.pop();
      if (buf.segments.length === 0) {
        this.assistantBuffer.delete(conversationId);
      }
    }
  }

  /**
   * Flush all buffered conversations. Used by shutdown and periodic flush.
   */
  async flushAll(): Promise<void> {
    const ids = [...this.assistantBuffer.keys()];
    if (ids.length === 0) return;
    getLog().info({ count: ids.length }, 'flush_all_started');
    await Promise.allSettled(ids.map(id => this.flush(id)));
    getLog().info({ count: ids.length }, 'flush_all_completed');
  }

  private periodicFlushTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * Start a periodic timer that flushes all buffered conversations every 30s.
   * Ensures messages are persisted even if the lock-release flush is missed.
   */
  startPeriodicFlush(): void {
    if (this.periodicFlushTimer) return;
    this.periodicFlushTimer = setInterval(() => {
      this.flushAll().catch((e: unknown) => {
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
