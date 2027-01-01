/**
 * Orchestrator Agent - Main entry point for AI-powered message routing
 *
 * Single entry point for all platforms:
 * - Knows all registered projects and workflows upfront
 * - Can answer directly or invoke workflows
 * - Does NOT require a project to be selected before starting a conversation
 */
import { tellOperator } from '@archon/paths/operator-warning';
import {
  executionUserIdOf,
  requireStartActor,
  type StartActor,
} from '../operations/run-authorization';
import type { IPlatformAdapter, HandleMessageContext, Conversation, Codebase } from '../types';
import type { SendQueryOptions } from '@archon/providers/types';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import { mintTurnCredential, revokeTurnCredential } from '../db/operator-tokens';
import * as commandHandler from '../handlers/command-handler';
import { classifyAndFormatError } from '../utils/error-formatter';
import { toError } from '../utils/error';
import { parseSlashCommand } from '../utils/command-args';
import { adminMay } from '../operations/run-authorization';
import { workingDirectoryRefusal } from '../utils/conversation-directory';
import { getAgentProvider } from '../services/provider-admission';
import { operationTools } from './operation-tools';
import { operatorOperations } from '../operations/operator-operations';
import { userRunAs } from '../operations/run-start-operation';
import {
  type ResolveTurnGithubAccess,
  withTurnGithubAccess,
} from '../github-auth/turn-github-access';
import { ensureArchonWorkspacesPath } from '@archon/paths';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { loadConfig } from '../config/config-loader';
import { reportUnpushedWorkInSource } from './post-message-reminder';
import { getLog } from './agent-log';
import {
  type ChatTurn,
  type ChatTurnInput,
  handleBatchMode,
  handleStreamMode,
  reportChatTurn,
} from './chat-turn';
import { prepareChatTurnRequest, type ChatTurnRequest } from './chat-request';
import {
  buildFullPrompt,
  discoverAllWorkflows,
  inheritThreadContext,
  loadPausedGateContext,
  loadWorkflowResultContext,
  projectWorkflow,
  reportWorkspaceSync,
} from './chat-context';
import { checkInConversation } from './check-in-conversation';
import { startInConversation } from './dispatch/start';
import { chatWriters } from './chat-writers';
import { MODEL_SURFACES } from '../operations/model-surfaces';

/** A message whose sender is known, or who has none by design. */
type MessageContext = HandleMessageContext & { readonly actor: StartActor };

/** The chat command a message invokes, if any. */
function chatCommandOf(
  trimmedMessage: string
): { command: commandHandler.ChatCommandRoute; args: string[] } | undefined {
  if (!trimmedMessage.startsWith('/')) return undefined;
  const { command, args } = parseSlashCommand(trimmedMessage);
  const entry = commandHandler.findChatCommand(command, args);
  return entry && { command: entry, args };
}

// ─── Main Handler ───────────────────────────────────────────────────────────

/**
 * How handling one message ended, for a caller that reports it as a status (the CLI's exit
 * code). 'failed': the message threw, or its chat turn ended in failure (`ChatTurn.failed`).
 * The user has been told in a reply either way; refusals, questions and stopped turns are
 * 'answered'.
 */
export type MessageOutcome = 'answered' | 'failed';

/**
 * Handle a message through the orchestrator agent.
 * Single entry point for all platforms — routes slash commands deterministically,
 * and routes everything else through the AI orchestrator which knows all projects
 * and workflows upfront.
 * It never throws: a failure is sent to the platform as a reply, and the returned
 * `MessageOutcome` says whether the message failed.
 */
export async function handleMessage(
  platform: IPlatformAdapter,
  conversationId: string,
  message: string,
  received: HandleMessageContext
): Promise<MessageOutcome> {
  // Anchor "is this a slash command" at the true start of the message —
  // leading whitespace (e.g. from a platform that doesn't pre-trim after
  // stripping a bot mention) must not let a command masquerade as a plain
  // AI turn. Mirrors the trim already done inside parseSlashCommand.
  const trimmedMessage = message.trim();
  // Read by the catch: an error thrown before the turn's request is prepared holds none of them.
  let credentialValues: readonly string[] = [];
  // Each start the assistant's tool made, read once the reply ended.
  const starts: Promise<unknown>[] = [];
  try {
    // First, and for commands too: a message refused later would leave a conversation
    // without an owner.
    const context: MessageContext = { ...received, actor: requireStartActor(received.actor) };
    const { issueContext, threadContext, parentConversationId, attachedFiles, actor } = context;
    const userId = executionUserIdOf(actor);
    getLog().debug({ conversationId, userId }, 'orchestrator_message_received');

    const invoked = chatCommandOf(trimmedMessage);
    if (invoked?.command.phase === 'before-conversation') {
      const result = await invoked.command.handler({
        platform,
        conversationId,
        args: invoked.args,
        parentConversationId,
      });
      await platform.sendMessage(conversationId, result.message);
      return 'answered';
    }

    // 1. Get/create conversation and inherit thread context.
    // userId is recorded on the conversation row only on first creation —
    // first-user-wins. The row's user_id is provenance plus a fallback for
    // execution identity; each turn's prefs/credentials resolve from the
    // SENDER when the adapter supplied one (see executionUserId in prepareChatTurnRequest).
    // Per-message attribution happens on workflow_runs.
    let conversation = await chatWriters.getOrCreateConversation(
      platform.getPlatformType(),
      conversationId,
      context.codebaseId,
      parentConversationId,
      userId
    );
    conversation = await inheritThreadContext(
      platform,
      conversation,
      parentConversationId,
      conversationId
    );

    // 2. Check for deterministic commands
    if (
      await handleDeterministicCommand(
        platform,
        conversationId,
        message,
        conversation,
        invoked?.command,
        context
      )
    ) {
      return 'answered';
    }

    // 3. Load codebases, discover workflows, build prompt
    //
    // The directory check runs after the deterministic commands above, so the commands that get
    // a conversation out of this state keep working, and before the persist below, so a refused
    // turn leaves no `user` row without its `assistant` pair.
    const codebases = await codebaseDb.listCodebaseClaims();
    const project = codebases.find(c => c.id === conversation.codebase_id) ?? null;
    const refusal = workingDirectoryRefusal(conversation, project, platform);
    if (refusal) {
      await platform.sendMessage(conversationId, refusal);
      return 'answered';
    }

    // Persist inbound turns only when core owns message storage.
    // Placed AFTER every early return that declines the turn — deterministic
    // commands and the directory check above — so only AI-bound turns get a user row (no
    // orphaned user message without an assistant reply), and BEFORE the AI call so
    // the user row's timestamp precedes the assistant row's. A plain message at a
    // gate is NOT a refusal since #2577; it flows into the AI turn and earns its
    // user row.
    //
    // A new refusal that needs nothing computed below belongs above this block. One
    // that needs data from further down (workflow discovery, gate lookup) has to
    // hoist that dependency first, the way `codebases` was hoisted above — putting
    // the refusal below the persist instead is what orphans the row.
    // Fire-and-forget: a DB failure must not break platform delivery (#1182).
    if (platform.capabilities.messagePersistence === 'core') {
      chatWriters
        .addMessage(conversation.id, 'user', message, undefined, userId)
        .catch((e: unknown) => {
          const err = e instanceof Error ? e : new Error(String(e));
          getLog().warn(
            { err, errorType: err.constructor.name, conversationId },
            'orchestrator.user_message_persist_failed'
          );
          tellOperator(`Your message was not saved to the conversation: ${err.message}`);
        });
    }

    const discovery = await discoverAllWorkflows(conversation);
    const {
      workflows: workflowsWithSource,
      errors: workflowErrors,
      config: discoveredConfig,
      codebase: discoveredCodebase,
    } = discovery;
    const workflows: readonly ResolvedWorkflow[] = workflowsWithSource.map(ws => ws.workflow);
    if (workflowErrors.length > 0) {
      getLog().warn(
        { errorCount: workflowErrors.length, errors: workflowErrors },
        'workflow.discovery_errors_present'
      );
      for (const { filename, error } of workflowErrors)
        tellOperator(`Workflow ${filename} did not load, so chat cannot start it: ${error}`);
    }

    await reportWorkspaceSync(platform, conversationId, discovery);
    const workflowContext = await loadWorkflowResultContext(conversation, conversationId);
    const pausedGateContext = await loadPausedGateContext(
      platform,
      conversation,
      conversationId,
      context.operatorDeps
    );

    const fullPrompt = buildFullPrompt(
      message,
      issueContext,
      threadContext,
      attachedFiles,
      workflowContext,
      pausedGateContext
    );
    const cwd = await resolveChatCwd(conversation, codebases);

    // 4. Update activity and get/create session
    await chatWriters.touchConversation(conversation.id);
    let session = await sessionDb.getActiveSession(conversation.id);
    if (!session) {
      session = await chatWriters.transitionSession(conversation.id, 'first-message', {
        ai_assistant_type: conversation.ai_assistant_type,
      });
    }

    // Reuse the config already loaded during workflow discovery (avoids a second disk read).
    // Fall back to loadConfig only when no codebase is scoped (discoveredConfig is undefined).
    const config = discoveredConfig ?? (await loadConfig());
    const github = {
      codebaseId: conversation.codebase_id,
      userId: () => userRunAs(context.operatorDeps.runStart, actor),
    };
    const answer = async (
      turnCredential: string | undefined,
      githubAccess: ResolveTurnGithubAccess
    ): Promise<ChatTurn> => {
      const request = await prepareChatTurnRequest({
        platform,
        conversationId,
        conversation,
        message,
        trimmedMessage,
        senderUserId: userId,
        codebases,
        workflows,
        config,
        cwd,
        abortSignal: context.abortSignal,
        turnCredential,
        githubAccess,
        // The sender's own standing, credential or not: the operation tools run as the sender
        // on every install. The prompt builder decides which operations it applies to.
        mayAdmin: await adminMay(context.actor, context.operatorDeps.userOf),
      });
      const { providerKey, requestOptions, caps } = request;
      credentialValues = request.credentialValues;

      // 5. Send to AI provider
      const aiClient = getAgentProvider(providerKey);
      attachNativeTools(
        { platform, conversationId, conversation },
        context,
        starts,
        caps,
        requestOptions
      );
      return await runChatTurn(
        {
          platform,
          conversationId,
          aiClient,
          fullPrompt,
          cwd,
          session,
          conversation,
          requestOptions,
          credentialValues,
        },
        providerKey
      );
    };
    const turn = await withTurnCredential(context, turnCredential =>
      withTurnGithubAccess(context.operatorDeps.turnGithub, github, githubAccess =>
        answer(turnCredential, githubAccess)
      )
    );

    await reportSourceWork(platform, conversationId, conversation, discoveredCodebase);

    getLog().debug({ conversationId }, 'orchestrator_message_completed');
    return turn.failed ? 'failed' : 'answered';
  } catch (error) {
    const err = toError(error);
    getLog().error({ err, conversationId }, 'orchestrator_message_failed');
    const userMessage = classifyAndFormatError(err, platform, credentialValues);
    try {
      await platform.sendMessage(conversationId, userMessage);
    } catch (sendError) {
      getLog().error({ err: toError(sendError), conversationId }, 'error_notification_failed');
    }
    return 'failed';
  } finally {
    // A stopped or failed reply can end while a start is still being prepared. Its run and its
    // notice belong to this message, so the message ends only once each start has answered.
    await Promise.allSettled(starts);
  }
}

/**
 * Run one chat turn with the credential its assistant's shell acts as the chatting member by
 * (`TURN_CREDENTIAL_ENV`), so every `archon` call the assistant makes goes through the
 * operator table as that member. Only a member's turn on an install with distinct users gets
 * one: there the CLI would otherwise act as the install operator. The operator's turn, and
 * every turn on a single-user install, gets none, so the assistant's shell acts as the
 * operator. The turn's operation tools run as the message's sender either way.
 * The credential is revoked when the turn ends, however it ends; a revoke that fails is
 * logged and left to the credential's expiry, so it never hides the turn's own outcome.
 */
async function withTurnCredential<T>(
  { actor, operatorDeps }: Pick<MessageContext, 'actor' | 'operatorDeps'>,
  turn: (turnCredential: string | undefined) => Promise<T>
): Promise<T> {
  if (actor.kind === 'operator' || !operatorDeps.nodeSessions.distinctUsers())
    return await turn(undefined);
  const { id, token } = await mintTurnCredential(actor.kind === 'user' ? actor.userId : null);
  try {
    return await turn(token);
  } finally {
    await revokeTurnCredential(id).catch((err: unknown) => {
      getLog().warn(
        { err: toError(err), credentialId: id },
        'orchestrator.turn_credential_revoke_failed'
      );
    });
  }
}

async function reportSourceWork(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  codebase: Codebase | null | undefined
): Promise<void> {
  // Direct-chat turns may have written to source/. If there is local-only state
  // (uncommitted edits, unpushed commits), surface a one-line reminder so the
  // user knows to push it: a run's worktree is cut from the remote. No-op when
  // no codebase is attached.
  // Use the codebase already fetched by discoverAllWorkflows — no second DB call.
  if (codebase) {
    try {
      await reportUnpushedWorkInSource(conversationId, codebase, platform);
    } catch (err) {
      getLog().warn(
        { err: err as Error, conversationId, codebaseId: conversation.codebase_id },
        'orchestrator.post_message_reminder_failed'
      );
      tellOperator(
        `Whether the project holds unpushed work could not be checked: ${(err as Error).message}`
      );
    }
  }
}

async function runChatTurn(
  input: Omit<ChatTurnInput, 'turn'>,
  providerKey: string
): Promise<ChatTurn> {
  const { platform, conversationId, conversation, aiClient, requestOptions } = input;
  const mode = platform.getStreamingMode();
  // The one line that ties a chat turn to both conversation ids, so grepping the
  // URL id finds the provider and model of every turn. `model` is read from the
  // options handed to the provider, never re-resolved, so it cannot disagree.
  getLog().info(
    {
      conversationId: conversation.id,
      platformConversationId: conversationId,
      provider: providerKey,
      model: requestOptions.model,
    },
    'orchestrator.chat_dispatch_started'
  );
  const turn: ChatTurn = {
    startedAt: Date.now(),
    reported: false,
    failed: false,
  };
  const turnInput = { ...input, turn };
  try {
    if (mode === 'stream') {
      await handleStreamMode(turnInput);
    } else {
      await handleBatchMode(turnInput);
    }
  } catch (error) {
    // A provider that throws mid-turn never reaches the handler's own report. Count
    // the turn as failed here, once, then let the outer catch tell the user.
    if (!turn.reported) {
      reportChatTurn(turn, {
        platform: platform.getPlatformType(),
        provider: aiClient.getType(),
        model: requestOptions?.model,
        durationMs: Date.now() - turn.startedAt,
        outcome: 'failed',
      });
    }
    throw error;
  }
  return turn;
}

async function resolveChatCwd(
  conversation: Conversation,
  codebases: readonly Codebase[]
): Promise<string> {
  const scopedCodebase =
    conversation.codebase_id !== null
      ? codebases.find(c => c.id === conversation.codebase_id)
      : undefined;
  let cwd: string;
  if (scopedCodebase !== undefined) {
    cwd = conversation.cwd ?? scopedCodebase.default_cwd;
  } else {
    if (conversation.codebase_id !== null) {
      getLog().warn(
        { codebaseId: conversation.codebase_id },
        'orchestrator.scoped_codebase_not_found'
      );
      tellOperator(
        `This conversation's project ${conversation.codebase_id} is no longer registered, so the chat runs in the workspaces directory.`
      );
    }
    cwd = await ensureArchonWorkspacesPath();
  }
  return cwd;
}

/**
 * Answer a turn that a slash command owns, without the AI.
 * Returns whether the turn was handled.
 */
async function handleDeterministicCommand(
  platform: IPlatformAdapter,
  conversationId: string,
  message: string,
  conversation: Conversation,
  command: commandHandler.ChatCommandRoute | undefined,
  context: MessageContext
): Promise<boolean> {
  const { actor, operatorDeps } = context;
  if (!command) return false;
  getLog().debug({ command: command.name, conversationId }, 'deterministic_command');

  const result = await commandHandler.handleCommand(
    conversation,
    message,
    actor,
    operatorDeps,
    platform
  );
  await platform.sendMessage(conversationId, result.message);
  return true;
}

/**
 * Give providers with in-process tools one tool per operator operation a model may call
 * (attention, runs, holds, projects, worktrees, the install), run over the host's deps like the
 * CLI and the HTTP API run it. `runStart` starts for this conversation (`startInConversation`),
 * and each of its calls is added to `starts`. `workflowValidate` checks the folder the assistant
 * works in (`checkInConversation`).
 */
function attachNativeTools(
  chat: { platform: IPlatformAdapter; conversationId: string; conversation: Conversation },
  context: MessageContext,
  starts: Promise<unknown>[],
  caps: ChatTurnRequest['caps'],
  requestOptions: SendQueryOptions
): void {
  if (!caps.nativeTools) return;
  const { actor, operatorDeps, abortSignal } = context;
  requestOptions.nativeTools = operationTools(
    operatorOperations,
    operatorDeps,
    actor,
    MODEL_SURFACES.chat,
    {
      runStart: async raw => {
        // One at a time, since a refused start puts the conversation back where it found it.
        const start = Promise.allSettled(starts).then(() => {
          // Codex can deliver a call between the operator's stop and its process ending.
          if (abortSignal?.aborted)
            throw new Error('The reply was stopped, so nothing was started.');
          return startInConversation(
            { ...chat, actor, options: context },
            raw,
            MODEL_SURFACES.chat,
            projectWorkflow
          );
        });
        starts.push(start);
        return start;
      },
      workflowValidate: raw =>
        checkInConversation(chat.conversation, operatorDeps, raw, actor, MODEL_SURFACES.chat),
    }
  );
}
