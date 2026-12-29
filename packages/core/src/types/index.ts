/**
 * Core type definitions for the Remote Coding Agent platform
 */
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';

// TokenUsage is used by IPlatformAdapter below.
import type { TokenUsage } from '@archon/providers/types';
import type {
  PlatformStructuredEvent,
  WorkflowCommandSurface,
  WorkflowPlatformCapabilities,
  WorkflowMessageMetadata,
} from '@archon/workflows/deps';
import type { ReplyText } from '../utils/public-message';

// Re-export schema-derived types so existing imports from '@archon/core/types' keep working.
export type {
  Conversation,
  IdentityPlatform,
  User,
  UserIdentity,
  UserRole,
  Codebase,
  Session,
} from '../schemas';

/**
 * Custom error for when a conversation is not found during update operations
 * Allows callers to programmatically handle this specific error case
 */
export class ConversationNotFoundError extends Error {
  constructor(public conversationId: string) {
    super(`Conversation not found: ${conversationId}`);
    this.name = 'ConversationNotFoundError';
  }
}

import type { RunActor } from '../operations/run-authorization';
import type { OperatorDeps } from '../operations/operator-operations';
export type { RunActor } from '../operations/run-authorization';

import type { RunStarted } from '../operations/run-start-operation';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';

export interface AttachedFile {
  /** Absolute path on disk where the file was saved by the server */
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface HandleMessageContext {
  readonly issueContext?: string;
  readonly threadContext?: string;
  readonly parentConversationId?: string;
  /**
   * The project a conversation this message creates is bound to; an existing conversation keeps
   * its own. Set only by a surface that has already resolved the project, such as `archon chat`.
   */
  readonly codebaseId?: string;
  /**
   * The pull request the conversation is about, on a forge that has them: a run the message
   * starts works on its head (`runStart`'s `pullRequest`). A conversation about anything else
   * starts in its own checkout.
   */
  readonly pullRequest?: NonNullable<ResourceStartBindingIntent['checkoutPr']>;
  readonly attachedFiles?: AttachedFile[];
  readonly actor: RunActor;
  /**
   * What the operator operations read on the host the message arrived at: its stores, and how
   * it continues a resumed run, continues a signalled wait and drains queued starts. The chat
   * agent's operation tools run over them, as the host's CLI or HTTP API does. Required, so no
   * chat surface silently goes without the operator tools.
   */
  readonly operatorDeps: OperatorDeps;
  /**
   * The operator's stop for this turn (`ConversationLockManager.cancel`). Only the direct
   * chat turn's provider call reads it; a workflow the turn dispatches is not stopped by it.
   */
  readonly abortSignal?: AbortSignal;
  /**
   * Handed each start this message wrote through `runStart` and the host admitted or queued,
   * however it was asked for (a typed command or the assistant). `handleMessage` returns before
   * the run settles; a caller that must outlive the run, such as `archon chat`, follows it. A
   * paused run the message continues is not handed here: the host's `continueRun` owns it.
   */
  readonly onRunStarted?: (started: RunStarted) => void;
}

/** A workflow start a chat command or chat tool asks the dispatch for. */
export interface WorkflowRequest {
  kind: 'start';
  definition: ResolvedWorkflow;
  args: string;
  force?: boolean;
  /** Keys the engine dropped from this workflow's YAML (#2213). */
  parseWarnings?: readonly string[];
}

/** A command's own answer, sent to the conversation through `replyText`. */
export interface CommandReply extends ReplyText {
  success: boolean;
  modified?: boolean; // Indicates if conversation state was modified
  workflow?: never;
}

/**
 * A command that hands a workflow start to the orchestrator. It carries no message: the
 * table's answer (a refusal, a queued or pending notice, or the host's announcement once the
 * run is admitted) is the only status the conversation hears about the start.
 */
export interface WorkflowHandoff {
  workflow: WorkflowRequest;
  message?: never;
  publicMessage?: never;
  success?: never;
}

export type CommandResult = CommandReply | WorkflowHandoff;

export type MessageMetadata = WorkflowMessageMetadata;

export { toPersistedMessageMetadata } from './message-metadata';

export interface IPlatformAdapter extends WorkflowCommandSurface {
  readonly capabilities: {
    readonly messagePersistence: 'core' | 'adapter';
    readonly canDetachProject?: true;
    /**
     * Anyone may be able to read this platform's threads, so a failure or refusal shows only
     * what its raiser marked public (`utils/public-message.ts`). Undeclared means private: the
     * full message is shown.
     */
    readonly publicThreads?: WorkflowPlatformCapabilities['publicThreads'];
  };

  /**
   * A platform that implements this shows worker conversations: a run started for one of its
   * conversations gets a hidden worker conversation and a worktree of its own (the server's
   * `startDelivery`). Every other platform's run lives in the conversation that started it, in
   * that conversation's checkout. The returned finalizer is awaited when the worker's run
   * settles.
   */
  prepareBackgroundConversation?(context: {
    workerConversationId: string;
    parentConversationId: string;
  }): Promise<() => Promise<void>>;

  /**
   * Send a message to the platform
   */
  sendMessage(conversationId: string, message: string, metadata?: MessageMetadata): Promise<void>;

  /**
   * Ensure responses go to a thread, creating one if needed.
   * Returns the thread's conversation ID to use for subsequent messages.
   *
   * @param originalConversationId - The conversation ID from the triggering message
   * @param messageContext - Platform-specific context (e.g., a Slack event)
   * @returns Thread conversation ID (may be same as original if already in thread)
   */
  ensureThread(originalConversationId: string, messageContext?: unknown): Promise<string>;

  /**
   * Get the configured streaming mode
   */
  getStreamingMode(): 'stream' | 'batch';

  /**
   * Get the platform type identifier (e.g., 'web', 'github', 'slack')
   */
  getPlatformType(): string;

  /**
   * Start the platform adapter (e.g., begin polling, start webhook server)
   */
  start(): Promise<void>;

  /**
   * Stop the platform adapter gracefully
   */
  stop(): void;

  /**
   * Optional: Send a structured event (a tool call, a result, a status line or a dispatch) to the platform.
   * Only implemented by adapters that can display rich structured data (e.g., Web UI).
   * Other adapters (Slack) continue using sendMessage() for formatted text.
   */
  sendStructuredEvent?(conversationId: string, event: PlatformStructuredEvent): Promise<void>;

  /** Retract previously streamed text (used when workflow routing intercepts) */
  emitRetract?(conversationId: string): Promise<void>;

  /**
   * Optional: Append a small footer summarising cost / token usage / stop reason
   * after a direct-chat assistant turn. Implemented by adapters that surface
   * usage info in-band (e.g. Slack posts an italic context line). No-op for
   * adapters that don't care; orchestrator skips the call when both `cost`
   * and `tokens` are absent.
   */
  sendResultFooter?(
    conversationId: string,
    info: { cost?: number; tokens?: TokenUsage; stopReason?: string }
  ): Promise<void>;
}

// Re-export workflow schema types for config-types.ts compatibility
import type { WebSearchMode } from '@archon/workflows/schemas/workflow';
export type { WebSearchMode };
import type { EffortLevel, SandboxSettings } from '@archon/workflows/schemas/dag-node';
export type { EffortLevel, SandboxSettings };
