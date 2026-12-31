import type { StartActor } from '../../operations/run-authorization';
import type {
  Codebase,
  Conversation,
  HandleMessageContext,
  IPlatformAdapter,
  WorkflowRequest,
} from '../../types';

/** What the message that asks for a start brings to it from the host it arrived at. */
export type WorkflowDispatchOptions = Pick<
  HandleMessageContext,
  'operatorDeps' | 'onRunStarted' | 'pullRequest'
>;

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
