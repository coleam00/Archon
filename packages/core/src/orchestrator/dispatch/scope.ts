import type { JsonValue } from '@archon/workflows/output-ref';
import type { OperatorDeps } from '../../operations/operator-operations';
import type { StartActor } from '../../operations/run-authorization';
import type {
  Codebase,
  Conversation,
  HandleMessageContext,
  IPlatformAdapter,
  WorkflowRequest,
} from '../../types';

export interface WorkflowDispatchOptions {
  /**
   * Declared inputs supplied by the caller (#2554): the chat agent's `invoke_workflow`
   * launch. A fresh start hands them to `runStart`, whose drain validates them before any
   * worktree is cut; a continuation keeps the inputs its run started with.
   */
  inputs?: Readonly<Record<string, JsonValue>>;
  /** `HandleMessageContext.operatorDeps`: the dispatch starts and resumes runs over them. */
  operatorDeps: OperatorDeps;
  /** `HandleMessageContext.onRunStarted`. */
  onRunStarted?: HandleMessageContext['onRunStarted'];
  /** `HandleMessageContext.pullRequest`: a fresh start works on its head. */
  pullRequest?: HandleMessageContext['pullRequest'];
}

/** The values one dispatch reads everywhere and nothing reassigns. */
export interface DispatchScope {
  readonly platform: IPlatformAdapter;
  readonly conversationId: string;
  readonly conversation: Conversation;
  readonly codebase: Codebase;
  readonly actor: StartActor;
  readonly options: WorkflowDispatchOptions;
  readonly userMessage: string;
  readonly parseWarnings: readonly string[] | undefined;
}

export interface DispatchTarget {
  platform: IPlatformAdapter;
  conversationId: string;
  conversation: Conversation;
  codebase: Codebase;
  request: WorkflowRequest;
  actor: StartActor;
  options: WorkflowDispatchOptions;
}

export function createDispatchScope(target: DispatchTarget): DispatchScope {
  const { platform, conversationId, conversation, codebase, request, actor, options } = target;
  return {
    platform,
    conversationId,
    conversation,
    codebase,
    actor,
    options,
    userMessage: request.args,
    parseWarnings: request.parseWarnings,
  };
}
