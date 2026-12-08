import type {
  ChatPluginDescriptor,
  ConnectedChat,
  ChatRunAction,
  ChatRunActionResponse,
} from '@archon/chat-contract';
import {
  handleMessage,
  classifyAndFormatError,
  type IPlatformAdapter,
  type IdentityPlatform,
  type ConversationLockManager,
} from '@archon/core';
import * as userDb from '@archon/core/db/users';
import { parseAllowlist, type Allowlist } from '@archon/core/utils/allowlist';
import * as workflowDb from '@archon/core/db/workflows';
import { RunActionForbiddenError } from '@archon/core/operations/run-authorization';
import {
  ChildRunRedirectError,
  CancelRefusedError,
  StaleGateAnswerError,
  resumeRefusalOf,
  type ResumeRefusal,
  assertAnswerAdmissible,
  assertAnswerable,
  attentionAnswerFor,
  workflowOperationErrorMessage,
  type GateAnswerOrigin,
} from '@archon/core/operations/workflow-operations';
import {
  createSqlWorkflowHost,
  createSqlWorkflowOperations,
} from '@archon/core/workflows/sql-host';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import { createLogger } from '@archon/paths';
import type { RunTriggers } from './run-triggers';
import { checkedResumeCursor, type ResumeRequestCursor } from '@archon/workflows/store';
import {
  workflowResumeTargetForRun,
  resumeWorkflowRunFromServer,
  type ServerResumeOutcome,
} from '../services/workflow-resume-service';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('server'));
}

/** A failed identity lookup still delivers the message; core refuses it. */
export async function resolveChatActor(
  platform: IdentityPlatform,
  sender: { platformUserId: string; displayName?: string }
): Promise<RunActor> {
  if (sender.platformUserId === '') return { kind: 'unidentified' };
  try {
    const { id } = await userDb.findOrCreateUserByPlatformIdentity(
      platform,
      sender.platformUserId,
      sender.displayName
    );
    return { kind: 'user', userId: id };
  } catch (err) {
    getLog().warn({ err, platform }, 'server.user_resolve_failed');
    return { kind: 'unresolved', error: err as Error };
  }
}

export function createMessageErrorHandler(
  platform: string,
  adapter: IPlatformAdapter,
  conversationId: string
): (error: unknown) => Promise<void> {
  return async error => {
    getLog().error({ err: error, platform }, 'message_processing_failed');
    try {
      await adapter.sendMessage(conversationId, classifyAndFormatError(error as Error, adapter));
    } catch (sendError) {
      getLog().error({ err: sendError, platform }, 'error_message_send_failed');
    }
  };
}

/**
 * A plugin's allowlist, read once when the host starts, so an allowlist that names no user
 * is reported once per plugin whether or not the plugin ever connects. Never logs the value.
 */
export function readChatAllowlist(
  descriptor: ChatPluginDescriptor,
  log: Pick<ReturnType<typeof createLogger>, 'warn'> = getLog()
): Allowlist {
  const allowlist = parseAllowlist(
    descriptor.allowlist ? process.env[descriptor.allowlist.envVar] : undefined
  );
  if (allowlist.misconfigured)
    log.warn(
      { plugin: descriptor.id, envVar: descriptor.allowlist?.envVar },
      'chat.allowlist_no_valid_entry'
    );
  return allowlist;
}

export function registerChatInbound(
  connection: ConnectedChat,
  descriptor: ChatPluginDescriptor,
  allowlist: Allowlist,
  platform: IPlatformAdapter,
  lockManager: ConversationLockManager,
  platforms: ReadonlyMap<string, IWorkflowPlatform>,
  triggers: RunTriggers
): void {
  connection.onInbound(async message => {
    if (!allowlist.allows(message.sender.platformUserId))
      return { status: 'rejected', reason: 'not_allowed' };
    const actor = await resolveChatActor(descriptor.id, message.sender);
    void lockManager
      .acquireLock(message.conversationId, () =>
        handleMessage(platform, message.conversationId, message.text, {
          threadContext: message.threadContext,
          parentConversationId: message.parentConversationId,
          isolationHints: { workflowType: 'thread', workflowId: message.conversationId },
          actor,
          // A run this message starts, by a typed command or through the assistant, names it,
          // so the plugin marks this message. A message that continues a run is not its trigger.
          onRunDetached: ({ kind, runId }) => {
            if (kind === 'started' && message.messageId) triggers.record(runId, message.messageId);
          },
        }).catch(createMessageErrorHandler(descriptor.id, platform, message.conversationId))
      )
      .catch(createMessageErrorHandler(descriptor.id, platform, message.conversationId));
    return { status: 'accepted' };
  });
  // Runs after the action is recorded or admitted; a failed resume must not report it refused.
  const continueRun = async (
    runId: string,
    actor: RunActor,
    action: ChatRunAction['action'],
    cursor?: ResumeRequestCursor
  ): Promise<ContinueOutcome> => {
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) return { kind: 'unavailable', reason: 'run no longer exists' };
      const target = await workflowResumeTargetForRun(run, platforms);
      return await resumeWorkflowRunFromServer(
        createSqlWorkflowHost(),
        run,
        actor.kind === 'user' ? actor.userId : undefined,
        target,
        cursor
      );
    } catch (err) {
      getLog().warn({ err, runId, plugin: descriptor.id, action }, 'chat.run_resume_failed');
      return { kind: 'failed' };
    }
  };
  type Operations = ReturnType<typeof createSqlWorkflowOperations>;
  const answerRun = async (
    operations: Operations,
    action: Extract<ChatRunAction, { action: 'answer' }>,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const run = await workflowDb.getWorkflowRun(action.runId);
    if (!run) return { status: 'refused', message: 'Workflow run not found' };
    // Authorize first, so a member who may not answer never learns the open occurrence.
    await operations.assertRunActionAllowed(run, actor, 'respond');
    const { nodeId, pauseId, choose, text } = action.response;
    const origin: GateAnswerOrigin = { via: descriptor.id, expectedGate: { nodeId, pauseId } };
    const request = text === undefined ? { choose } : { choose, text };
    try {
      assertAnswerAdmissible(run, origin);
      attentionAnswerFor(run, assertAnswerable(run), request);
    } catch (refusal) {
      return { status: 'refused', message: workflowOperationErrorMessage(refusal, platform) };
    }
    await operations.answerWorkflow(action.runId, request, actor, origin);
    return {
      status: 'done',
      result: { kind: 'answered', ...continued(await continueRun(action.runId, actor, 'answer')) },
    };
  };
  const cancelRun = async (
    operations: Operations,
    action: ChatRunAction,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const result = await operations.cancelWorkflow(action.runId, actor);
    switch (result.kind) {
      case 'pending':
        return {
          status: 'done',
          result: { kind: 'pending', cleanupWarnings: result.cleanupWarnings },
        };
      case 'cooperative':
        return {
          status: 'done',
          result: {
            kind: 'cooperative',
            cancelled: result.cancelled,
            cleanupWarnings: result.cleanupWarnings,
          },
        };
      case 'stopped':
        return {
          status: 'done',
          result: {
            kind: 'stopped',
            pid: result.pid,
            cleanupWarnings: result.cleanupWarnings,
            cascadeFailures: result.cascadeFailures,
            blockedParentRunId: result.blockedParentRunId,
          },
        };
    }
  };
  const respondToRun = async (
    operations: Operations,
    action: Exclude<ChatRunAction, { action: 'answer' | 'resume' | 'cancel' }>,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const response = action.response;
    const result = await operations.respondToWorkflow(
      action.runId,
      action.action === 'respond' ? action.response.decision : action.action,
      response?.text,
      actor,
      {
        via: descriptor.id,
        ...(response?.nodeId
          ? {
              expectedGate: response.pauseId
                ? { nodeId: response.nodeId, pauseId: response.pauseId }
                : response.nodeId,
            }
          : {}),
      }
    );
    const resume =
      !('cancelled' in result) || !result.cancelled
        ? continued(await continueRun(action.runId, actor, action.action))
        : { resumed: false };
    return {
      status: 'done',
      result:
        'cancelled' in result
          ? {
              kind: 'rejected',
              cancelled: result.cancelled,
              maxAttemptsReached: result.maxAttemptsReached,
              writeBack: result.writeBack,
              newMode: result.newMode,
              cleanupWarnings: result.cleanupWarnings,
              ...resume,
            }
          : { kind: 'approved', type: result.type, ...resume },
    };
  };
  const actionFailure = (error: unknown, action: ChatRunAction): ChatRunActionResponse => {
    if (error instanceof RunActionForbiddenError)
      return { status: 'forbidden', message: error.message };
    if (error instanceof ChildRunRedirectError)
      return { status: 'refused', message: error.messageFor(platform) };
    if (error instanceof StaleGateAnswerError) return { status: 'refused', message: error.message };
    const refusal = resumeRefusalOf(error);
    if (refusal) return { status: 'refused', message: refusal.message };
    if (error instanceof CancelRefusedError)
      return {
        status: 'refused',
        message: error.message,
        ...(error.reason === 'no_owner_answered'
          ? {
              abandonHint: `Use ${platform.formatWorkflowCommand?.(`abandon ${action.runId}`) ?? `/workflow abandon ${action.runId}`} only after confirming the owner is gone.`,
            }
          : {}),
      };
    getLog().error({ plugin: descriptor.id, action: action.action }, 'chat.run_action_failed');
    return { status: 'refused', message: 'The run action failed. Check the server diagnostics.' };
  };
  connection.onRunAction(async (action): Promise<ChatRunActionResponse> => {
    if (!allowlist.allows(action.sender.platformUserId))
      return { status: 'rejected', reason: 'not_allowed' };
    const actor = await resolveChatActor(descriptor.id, action.sender);
    try {
      const operations = createSqlWorkflowOperations();
      if (action.action === 'resume') {
        // A `running` run passed the owner check only under the claim it read; the
        // continuation is pinned to that claim or refused.
        const checked = await operations.resumeWorkflow(action.runId, actor);
        const cursor = checkedResumeCursor(checked);
        const outcome = await continueRun(action.runId, actor, 'resume', cursor);
        if (outcome.kind === 'refused' && refusesResumeAction(outcome.refusal))
          return { status: 'refused', message: outcome.refusal.message };
        return { status: 'done', result: { kind: 'resumed', ...continued(outcome) } };
      }
      if (action.action === 'answer') return await answerRun(operations, action, actor);
      if (action.action === 'cancel') return await cancelRun(operations, action, actor);
      return await respondToRun(operations, action, actor);
    } catch (error) {
      return actionFailure(error, action);
    }
  });
}

/** A chat action's continuation; `failed` is an unexpected error, already logged. */
type ContinueOutcome = ServerResumeOutcome | { kind: 'failed' };

/** What a chat action reports of the continuation that followed it. */
function continued(outcome: ContinueOutcome) {
  if (outcome.kind === 'resumed') return { resumed: true };
  if (outcome.kind !== 'refused') return { resumed: false };
  const { kind, message } = outcome.refusal;
  return {
    resumed: false,
    ...(kind === 'resource_busy' && outcome.refusal.state === 'waiting'
      ? { waitingForCapacity: true as const }
      : {}),
    refusal: { kind, message },
  };
}

/**
 * Whether an explicit resume answers `refused` for this refusal rather than `done` with
 * `resumed: false`. Only a released or missing checkout refuses it; an answer or approval is recorded
 * either way, so its continuation never refuses the action.
 */
function refusesResumeAction(refusal: ResumeRefusal): boolean {
  switch (refusal.kind) {
    case 'checkout_released':
    case 'checkout_missing':
      return true;
    case 'not_resumable':
    case 'awaiting_answer':
    case 'live_owner':
    case 'owner_unreachable':
    case 'already_continuing':
    case 'resource_busy':
    case 'item_held':
    case 'checkout_held':
    case 'run_limit_full':
    case 'install_held':
    case 'run_files_retired':
    case 'outcome_unknown':
      return false;
    default: {
      const unhandled: never = refusal;
      throw new Error(`refusesResumeAction: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}
