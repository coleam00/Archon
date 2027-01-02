/**
 * Web platform adapter implementing IPlatformAdapter with SSE stream management.
 * Bridge between the orchestrator and the React frontend via Server-Sent Events.
 */
import { webPolicy } from '@archon/adapters/web/policy';
import type { IPlatformAdapter, MessageMetadata } from '@archon/core';
import type { PlatformStructuredEvent } from '@archon/workflows/deps';
import { toolCallDisplayName } from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import type { ConversationLockSseEvent } from './web/conversation-event.schemas';
import { MessagePersistence } from './web/persistence';
import { SSETransport, type SSEWriter } from './web/transport';
import { WorkflowEventBridge } from './web/workflow-bridge';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('adapter.web');
  return cachedLog;
}

function lockEvent(conversationId: string, locked: boolean, turnId: string | undefined): string {
  return JSON.stringify({
    type: 'conversation_lock',
    conversationId,
    locked,
    // Not a conditional spread: the type-check does not see a renamed field inside one.
    // JSON leaves an undefined value out.
    turnId,
    timestamp: Date.now(),
  } satisfies ConversationLockSseEvent);
}

export class WebAdapter implements IPlatformAdapter {
  readonly capabilities = {
    canDetachProject: true as const,
    messagePersistence: 'adapter',
  } as const;
  /**
   * Per-conversation running tool stack for SSE duration tracking.
   * Uses a Map of toolCallId → start info so parallel DAG nodes don't
   * overwrite each other (they share a conversationId).
   */
  private runningTools = new Map<
    string,
    Map<string, { toolCallId: string; name: string; startedAt: number }>
  >();
  /**
   * Conversations whose last emitted lock event was `locked: true`. It changes only where
   * that event is emitted, so a lock snapshot never disagrees with the event stream. The
   * value is the turn holding the lock, when a lock event named one.
   */
  private lockedConversations = new Map<string, string | undefined>();

  constructor(
    private transport: SSETransport,
    private persistence: MessagePersistence,
    private workflowBridge: WorkflowEventBridge
  ) {}

  /**
   * Dashboard connections coexist; a conversation reconnect replaces its old stream.
   */
  registerStream(conversationId: string, stream: SSEWriter): void {
    this.transport.registerStream(conversationId, stream);
  }

  removeStream(conversationId: string, expectedStream: SSEWriter): void {
    // Clean up stale tool tracking state once the last writer is gone to prevent
    // spurious tool_result events on the next message to this conversation. A
    // stale writer leaving while another is live must not wipe live tool state.
    if (this.transport.removeStream(conversationId, expectedStream)) {
      this.runningTools.delete(conversationId);
    }
  }

  async sendMessage(
    conversationId: string,
    message: string,
    metadata?: MessageMetadata
  ): Promise<void> {
    this.persistence.appendText(conversationId, message, metadata);

    // Categories that are handled structurally in the web UI (not as chat messages)
    if (
      metadata?.category === 'tool_call_formatted' ||
      metadata?.category === 'isolation_context'
    ) {
      return;
    }

    // `category` rides the wire so the client segments messages from the same
    // typed signal `MessagePersistence.appendText` uses (persistence.ts), rather
    // than re-deriving it by pattern-matching the message text.
    const event = JSON.stringify({
      type: 'text',
      content: message,
      isComplete: true,
      timestamp: Date.now(),
      ...(metadata?.category ? { category: metadata.category } : {}),
      ...(metadata?.workflowResult ? { workflowResult: metadata.workflowResult } : {}),
    });

    await this.transport.emit(conversationId, event);
  }

  async sendStructuredEvent(conversationId: string, chunk: PlatformStructuredEvent): Promise<void> {
    let event: string;

    if (chunk.type === 'tool_call') {
      event = this.mapToolCall(conversationId, chunk);
    } else if (chunk.type === 'tool_call_update') {
      event = this.mapToolResult(conversationId, chunk);
    } else if (chunk.type === 'result') {
      return;
    } else if (chunk.type === 'workflow_dispatch') {
      event = JSON.stringify({
        type: 'workflow_dispatch',
        workerConversationId: chunk.workerConversationId,
        workflowName: chunk.workflowName,
        timestamp: Date.now(),
      });
    } else if (chunk.type === 'system_status') {
      event = JSON.stringify({
        type: 'system_status',
        content: chunk.content,
        timestamp: Date.now(),
      });
    } else {
      const unhandled: never = chunk;
      throw new Error(`Unhandled structured event: ${JSON.stringify(unhandled)}`);
    }

    await this.transport.emit(conversationId, event);
  }

  private mapToolCall(
    conversationId: string,
    chunk: Extract<PlatformStructuredEvent, { type: 'tool_call' }>
  ): string {
    const now = Date.now();
    const name = toolCallDisplayName(chunk);
    const input = chunk.rawInput === undefined ? {} : chunk.rawInput;

    // Buffer tool call for direct chat persistence (message metadata)
    this.persistence.appendToolCall(conversationId, {
      toolCallId: chunk.toolCallId,
      name,
      input,
    });

    // Track this tool's start for duration computation (supports parallel DAG nodes)
    let convTools = this.runningTools.get(conversationId);
    if (!convTools) {
      convTools = new Map();
      this.runningTools.set(conversationId, convTools);
    }
    convTools.set(chunk.toolCallId, { toolCallId: chunk.toolCallId, name, startedAt: now });

    return JSON.stringify({
      type: 'tool_call',
      toolCallId: chunk.toolCallId,
      name,
      input,
      timestamp: now,
    });
  }

  private mapToolResult(
    conversationId: string,
    chunk: Extract<PlatformStructuredEvent, { type: 'tool_call_update' }>
  ): string {
    const now = Date.now();
    const convTools = this.runningTools.get(conversationId);
    const tool = convTools?.get(chunk.toolCallId);
    if (!tool) {
      // The SSE event still goes out, but the UI cannot pair it to a running card.
      getLog().warn(
        { conversationId, toolCallId: chunk.toolCallId },
        'web_adapter.tool_result_unmatched'
      );
    }
    convTools?.delete(chunk.toolCallId);
    const duration = now - (tool?.startedAt ?? now);
    // The provider already capped the output (TOOL_OUTPUT_MAX_CHARS).
    const output = chunk.output ?? '';
    try {
      this.persistence.appendToolResult(conversationId, chunk.toolCallId, output, duration, {
        status: chunk.status,
        exitCode: chunk.exitCode,
      });
    } catch (e: unknown) {
      getLog().error({ conversationId, err: e }, 'tool_result_persist_failed');
    }
    return JSON.stringify({
      type: 'tool_result',
      toolCallId: chunk.toolCallId,
      name: tool?.name,
      output,
      status: chunk.status,
      ...(chunk.exitCode !== undefined ? { exitCode: chunk.exitCode } : {}),
      duration,
      timestamp: now,
    });
  }

  async ensureThread(originalConversationId: string): Promise<string> {
    return originalConversationId;
  }

  getStreamingMode(): 'stream' | 'batch' {
    return 'stream';
  }

  getPlatformType(): string {
    return webPolicy.id;
  }

  async start(): Promise<void> {
    this.workflowBridge.setStepTransitionCallback((workerConversationId: string) => {
      this.persistence.flush(workerConversationId, 'interim').catch((e: unknown) => {
        getLog().error(
          { conversationId: workerConversationId, err: e },
          'step_transition_flush_failed'
        );
      });
    });
    this.workflowBridge.start();
    this.transport.start();
    this.persistence.startPeriodicFlush();
  }

  async stop(): Promise<void> {
    this.persistence.stopPeriodicFlush();
    await this.persistence.flushAll('final');
    this.transport.stop();
    this.workflowBridge.stop();
    this.persistence.clearAll();
    this.runningTools.clear();
    this.lockedConversations.clear();
  }

  /**
   * Emit a lock event to the SSE stream for a conversation.
   * Called by API routes based on acquireLock() return status.
   */
  async emitLockEvent(conversationId: string, locked: boolean, turnId?: string): Promise<void> {
    if (!locked) {
      // Emit a tool_result for each tool still running before lock release
      const convTools = this.runningTools.get(conversationId);
      if (convTools && convTools.size > 0) {
        const now = Date.now();
        for (const tool of convTools.values()) {
          const duration = now - tool.startedAt;
          const resultEvent = JSON.stringify({
            type: 'tool_result',
            toolCallId: tool.toolCallId,
            name: tool.name,
            output: '',
            duration,
            timestamp: now,
          });
          await this.transport.emit(conversationId, resultEvent);
        }
        this.runningTools.delete(conversationId);
      }
      await this.persistence.flush(conversationId, 'final').catch((e: unknown) => {
        getLog().error({ conversationId, err: e }, 'lock_release_flush_failed');
      });
    }
    // A queued message's early lock event names no turn; the running turn keeps its id.
    if (locked)
      this.lockedConversations.set(
        conversationId,
        turnId ?? this.lockedConversations.get(conversationId)
      );
    else this.lockedConversations.delete(conversationId);
    // Use transport.emit() directly so the lock event is fully awaited and ordered after tool_results
    await this.transport.emit(conversationId, lockEvent(conversationId, locked, turnId));
  }

  /** Whether the conversation's last emitted lock event was `locked: true`. */
  isConversationLocked(conversationId: string): boolean {
    return this.lockedConversations.has(conversationId);
  }

  /**
   * The conversation's lock state as of its last lock event, as one `conversation_lock`
   * event. A stream that opens or reconnects mid-turn writes it first, so the client
   * knows a reply is still running even though the turn's earlier events were delivered.
   */
  lockSnapshotEvent(conversationId: string): string {
    return lockEvent(
      conversationId,
      this.isConversationLocked(conversationId),
      this.lockedConversations.get(conversationId)
    );
  }

  hasActiveStream(conversationId: string): boolean {
    return this.transport.hasActiveStream(conversationId);
  }

  async prepareBackgroundConversation(
    context: Parameters<NonNullable<IPlatformAdapter['prepareBackgroundConversation']>>[0]
  ): Promise<() => Promise<void>> {
    const { workerConversationId, parentConversationId } = context;
    // Worker workflow events are forwarded to the parent conversation's stream.
    const unsubscribe = this.workflowBridge.bridgeWorkerEvents(
      workerConversationId,
      parentConversationId
    );
    return async () => {
      unsubscribe();
      await this.emitLockEvent(workerConversationId, false);
    };
  }

  async emitSSE(conversationId: string, event: string): Promise<void> {
    await this.transport.emit(conversationId, event);
  }
}
