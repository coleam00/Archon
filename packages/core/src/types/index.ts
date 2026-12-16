/**
 * Core type definitions for the Remote Coding Agent platform
 */
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { RunModelOverrides } from '@archon/workflows/model-validation';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';

// TokenUsage is used by IPlatformAdapter below.
import type { TokenUsage } from '@archon/providers/types';
import type {
  PlatformStructuredEvent,
  WorkflowCommandSurface,
  WorkflowMessageMetadata,
} from '@archon/workflows/deps';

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
import type { LaunchReporter } from '../operations/workflow/launch-outcome';
export type { RunActor } from '../operations/run-authorization';

import type { IsolationHints } from '@archon/isolation';

export interface AttachedFile {
  /** Absolute path on disk where the file was saved by the server */
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

/** A run a message started or continued, as it detaches from the message's turn. */
export interface DetachedRunHandle {
  /** Whether the message started the run (a fresh launch) or continued a paused one. */
  readonly kind: 'started' | 'continued';
  readonly runId: string;
  /** Settles once the run settled and its result was reported; never rejects. */
  readonly settled: Promise<void>;
}

export interface HandleMessageContext {
  readonly issueContext?: string;
  readonly threadContext?: string;
  readonly parentConversationId?: string;
  readonly isolationHints?: IsolationHints;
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
   * Set ONLY by the `POST /api/workflows/:name/run` route: start this workflow with the
   * message, byte for byte, as its `$ARGUMENTS`. The message is never parsed as a command,
   * so no word in it can change the run (#4159).
   */
  readonly workflowName?: string;
  /**
   * Declared workflow inputs supplied by the caller (#2554), keyed by input name.
   *
   * Set ONLY by the `POST /api/workflows/:name/run` route, whose body carries an
   * `inputs` map. It rides the context rather than the message text so a supplied value
   * is never confused with `$ARGUMENTS`. Chat launches never populate this field; they
   * carry inputs on the `invoke_workflow` launch instead.
   */
  readonly workflowInputs?: Readonly<Record<string, string>>;
  /** Sparse tier/@alias rebindings supplied by the workflow run route (#2481). */
  readonly workflowModelOverrides?: RunModelOverrides;
  /** Validated inline config content supplied by the workflow run route. */
  readonly workflowRunConfig?: WorkflowRunConfigInput;
  /**
   * Between-run continuation (#2747): the terminal run this run adopts or
   * supersedes. Rides the context like `workflowInputs` so it can never be
   * confused with message text. Provenance is recorded engine-side; lane
   * resolution is the dispatching surface's job.
   */
  readonly workflowAdoptRunId?: string;
  readonly workflowSupersedesRunId?: string;
  /**
   * The operator's stop for this turn (`ConversationLockManager.cancel`). Only the direct
   * chat turn's provider call reads it; a workflow the turn dispatches is not stopped by it.
   */
  readonly abortSignal?: AbortSignal;
  /**
   * Set ONLY by the run route: told the run the start created or continued, or why it
   * created none, before any node runs (`launch-outcome.ts`).
   */
  readonly onLaunchOutcome?: LaunchReporter;
  /**
   * Handed each run this message starts or continues, however it was asked for (a typed
   * command or the assistant), as it detaches and before it executes. `handleMessage` returns
   * before the run settles; a caller that must outlive the run, such as `archon chat`, awaits
   * `settled`.
   */
  readonly onRunDetached?: (run: DetachedRunHandle) => void;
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

export interface CommandResult {
  success: boolean;
  message: string;
  modified?: boolean; // Indicates if conversation state was modified
  /** If set, orchestrator should execute this workflow request. */
  workflow?: WorkflowRequest;
}

export type MessageMetadata = WorkflowMessageMetadata;

export { toPersistedMessageMetadata } from './message-metadata';

export interface IPlatformAdapter extends WorkflowCommandSurface {
  readonly capabilities: {
    readonly messagePersistence: 'core' | 'adapter';
    readonly canDetachProject?: true;
  };

  /**
   * A platform that implements this shows worker conversations: a run it starts gets a
   * hidden worker conversation and a worktree of its own (`dispatch/launch.ts`). Every other
   * platform's run lives in the conversation that started it, in that conversation's
   * checkout. The returned finalizer is awaited when the worker's run settles.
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
