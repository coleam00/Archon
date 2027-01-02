import type {
  ChatPluginDescriptor,
  ChatInbound,
  ConnectedChat,
  ChatRunAction,
  ChatRunActionResponse,
} from '@archon/chat-contract';
import {
  handleMessage,
  type AttachedFile,
  classifyAndFormatError,
  type IPlatformAdapter,
  type IdentityPlatform,
  type ConversationLockManager,
} from '@archon/core';
import * as userDb from '@archon/core/db/users';
import { parseAllowlist, type Allowlist } from '@archon/core/utils/allowlist';
import { operatorOperations, type OperatorDeps } from '@archon/core/operations/operator-operations';
import { invokeOperation, type Refusal } from '@archon/core/operations/operation';
import type { RunContinuation } from '@archon/core/operations/run-resume-refusal';
import type { RunActor } from '@archon/core/operations/run-authorization';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { createLogger } from '@archon/paths';
import {
  MAX_UPLOAD_BYTES,
  persistUploadedFiles,
  removeUploadedFiles,
  tooManyFiles,
} from '../services/message-files';
import { ChatPluginUnavailableError, type ChatPluginPlatform } from './platform';
import type { RunTriggers } from './run-triggers';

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

/** Why a message with files goes no further: `message` tells the sender, `reason` the log. */
class FilesRefusedError extends Error {
  constructor(
    readonly reason: 'no_text' | 'too_many' | 'unavailable' | 'plugin_failed' | 'not_stored',
    message: string
  ) {
    super(message);
    this.name = 'FilesRefusedError';
  }
}

/** Reads the files `message` names from its plugin and stores them as the console's uploads are. */
async function storeFiles(
  platform: ChatPluginPlatform,
  message: ChatInbound
): Promise<AttachedFile[]> {
  const named = message.files ?? [];
  if (named.length === 0) return [];
  if (message.text.trim() === '')
    throw new FilesRefusedError(
      'no_text',
      'Say what to do with the file, in the same message as the file.'
    );
  const tooMany = tooManyFiles(named.length);
  if (tooMany !== undefined) throw new FilesRefusedError('too_many', tooMany);
  const files: File[] = [];
  for (const { id } of named) {
    const file = await platform.readFile(id, MAX_UPLOAD_BYTES).catch((error: unknown) => {
      if (!(error instanceof ChatPluginUnavailableError)) throw error;
      throw new FilesRefusedError(
        'plugin_failed',
        'A file sent with this message could not be read. Send the message with its files again.'
      );
    });
    if (file.status === 'unavailable') throw new FilesRefusedError('unavailable', file.message);
    files.push(new File([Buffer.from(file.data, 'base64')], file.name, { type: file.mimeType }));
  }
  const stored = await persistUploadedFiles(files);
  if (!stored.ok) throw new FilesRefusedError('not_stored', stored.error);
  return stored.savedFiles;
}

export function registerChatInbound(
  connection: ConnectedChat,
  descriptor: ChatPluginDescriptor,
  allowlist: Allowlist,
  platform: ChatPluginPlatform,
  lockManager: ConversationLockManager,
  operatorDeps: OperatorDeps,
  triggers: RunTriggers
): void {
  connection.onInbound(async message => {
    if (!allowlist.allows(message.sender.platformUserId))
      return { status: 'rejected', reason: 'not_allowed' };
    const actor = await resolveChatActor(descriptor.id, message.sender);
    const onError = createMessageErrorHandler(descriptor.id, platform, message.conversationId);
    const handleTurn = async (): Promise<void> => {
      // In the message's turn, so messages stay in order and one that waits holds no content.
      const attachedFiles = await storeFiles(platform, message);
      try {
        await handleMessage(platform, message.conversationId, message.text, {
          threadContext: message.threadContext,
          parentConversationId: message.parentConversationId,
          ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
          actor,
          operatorDeps,
          // A run the assistant starts for this message names it, so the plugin marks this
          // message. A message that continues a run is not its trigger.
          // A queued start names the run it admits as; one no host prepared names none yet.
          onRunStarted: ({ runId }) => {
            if (runId !== null && message.messageId) triggers.record(runId, message.messageId);
          },
        });
      } finally {
        await removeUploadedFiles(attachedFiles);
      }
    };
    void lockManager
      .acquireLock(message.conversationId, async () => {
        await handleTurn().catch(async (error: unknown) => {
          if (!(error instanceof FilesRefusedError)) return onError(error);
          // The assistant never gets the message without its files: it could start a run.
          getLog().warn({ plugin: descriptor.id, reason: error.reason }, 'chat.files_refused');
          await platform.sendMessage(message.conversationId, error.message).catch(onError);
        });
      })
      .catch(onError);
    return { status: 'accepted' };
  });
  // The host step after an answer, as the CLI takes it: continue the answered run. The answer
  // is recorded either way, so a continuation that fails is reported, never a refusal.
  const continueAnswered = async (
    runId: string,
    actor: RunActor
  ): Promise<RunContinuation | undefined> => {
    try {
      const run = await operatorDeps.runTargets.store.getWorkflowRun(runId);
      return run === null ? undefined : await operatorDeps.continueRun(run, actor);
    } catch (err) {
      getLog().warn({ err, runId, plugin: descriptor.id }, 'chat.run_resume_failed');
      return undefined;
    }
  };
  // A pause is decided only through the attention answer, the one every surface calls.
  const answerRun = async (
    action: Extract<ChatRunAction, { action: 'answer' }>,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const { ref, choose, recommended, text } = action;
    const outcome = await invokeOperation(
      operatorOperations.attentionAnswer,
      operatorDeps,
      {
        ref,
        ...(choose === undefined ? {} : { choose }),
        ...(recommended === undefined ? {} : { recommended }),
        ...(text === undefined ? {} : { text }),
      },
      actor,
      descriptor.id
    );
    if (!outcome.ok) return refused(outcome.refusal);
    const { result } = outcome;
    if (result.answered === 'ask')
      return { status: 'done', result: { kind: 'answered', resumed: false } };
    return {
      status: 'done',
      result: { kind: 'answered', ...continued(await continueAnswered(result.runId, actor)) },
    };
  };
  // Resume goes through the run-resume operation every surface calls, which continues the run
  // on this server; every refusal refuses the action, as the CLI exits 2 on it.
  const resumeRun = async (
    action: Extract<ChatRunAction, { action: 'resume' }>,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const outcome = await invokeOperation(
      operatorOperations.runResume,
      operatorDeps,
      { run: action.runId },
      actor,
      descriptor.id
    );
    if (!outcome.ok) return refused(outcome.refusal);
    return { status: 'done', result: { kind: 'resumed', resumed: true } };
  };
  // Cancel goes through the run-cancel operation every surface calls; `next` is the engine's
  // word on whether abandon follows a refusal. No chat plugin has its own spelling of it.
  const cancelRun = async (
    action: Extract<ChatRunAction, { action: 'cancel' }>,
    actor: RunActor
  ): Promise<ChatRunActionResponse> => {
    const outcome = await invokeOperation(
      operatorOperations.runCancel,
      operatorDeps,
      { run: action.runId },
      actor,
      descriptor.id
    );
    if (!outcome.ok) {
      const { refusal } = outcome;
      if (refusal.code === 'not_permitted') return refused(refusal);
      return {
        status: 'refused',
        message: refusal.message,
        ...('next' in refusal && refusal.next === 'abandon'
          ? {
              abandonHint: `Use ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', action.runId)} only after confirming the owner is gone.`,
            }
          : {}),
      };
    }
    const [run] = outcome.result.runs;
    switch (run.stop) {
      case 'pending':
        return {
          status: 'done',
          result: { kind: 'pending', cleanupWarnings: run.cleanupWarnings },
        };
      case 'stopping':
        // A stop that lost the race to the run's end is a `not_running` refusal.
        return {
          status: 'done',
          result: {
            kind: 'stopping',
            cleanupWarnings: run.cleanupWarnings,
            cascadeFailures: run.cascadeFailures ?? 0,
          },
        };
      case 'stopped':
        return {
          status: 'done',
          result: {
            kind: 'stopped',
            pid: run.pid,
            cleanupWarnings: run.cleanupWarnings,
            cascadeFailures: run.cascadeFailures ?? 0,
            blockedParentRunId: run.blockedParentRunId ?? null,
          },
        };
    }
  };
  connection.onRunAction(async (action): Promise<ChatRunActionResponse> => {
    if (!allowlist.allows(action.sender.platformUserId))
      return { status: 'rejected', reason: 'not_allowed' };
    const actor = await resolveChatActor(descriptor.id, action.sender);
    try {
      if (action.action === 'resume') return await resumeRun(action, actor);
      if (action.action === 'answer') return await answerRun(action, actor);
      return await cancelRun(action, actor);
    } catch (error) {
      // A refusal is an outcome; a throw is a failure the operator reads in the diagnostics.
      getLog().error(
        { err: error, plugin: descriptor.id, action: action.action },
        'chat.run_action_failed'
      );
      return { status: 'refused', message: 'The run action failed. Check the server diagnostics.' };
    }
  });
}

/** A refused operation as a chat action answers it: a caller who may not is `forbidden`. */
function refused(refusal: Refusal): ChatRunActionResponse {
  return refusal.code === 'not_permitted'
    ? { status: 'forbidden', message: refusal.message }
    : { status: 'refused', message: refusal.message };
}

/**
 * What a chat action reports of the continuation that followed it; `undefined` when nothing
 * continued it (the run is gone, or the continuation failed and was logged).
 */
function continued(continuation: RunContinuation | undefined) {
  if (continuation?.ok) return { resumed: true };
  if (continuation === undefined) return { resumed: false };
  const { refusal } = continuation;
  return {
    resumed: false,
    ...(refusal.code === 'resource_busy' && refusal.state === 'waiting'
      ? { waitingForCapacity: true as const }
      : {}),
    refusal: { kind: refusal.code, message: refusal.message },
  };
}
