/**
 * Orchestrator Agent - Main entry point for AI-powered message routing
 *
 * Single entry point for all platforms:
 * - Knows all registered projects and workflows upfront
 * - Can answer directly or invoke workflows
 * - Does NOT require a project to be selected before starting a conversation
 */
import {
  executionUserIdOf,
  requireStartActor,
  type StartActor,
} from '../operations/run-authorization';
import { existsSync } from 'fs';
import type { IPlatformAdapter, HandleMessageContext, Conversation, Codebase } from '../types';
import type { SendQueryOptions } from '@archon/providers/types';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import { mintTurnCredential, revokeTurnCredential } from '../db/operator-tokens';
import * as commandHandler from '../handlers/command-handler';
import { classifyAndFormatError } from '../utils/error-formatter';
import { replyText } from '../utils/public-message';
import { toError } from '../utils/error';
import { parseSlashCommand } from '../utils/command-args';
import { adminMay } from '../operations/run-authorization';
import { defaultCwdProblem, moveProjectRemedy } from '../utils/codebase-path';
import { getAgentProvider } from '../services/provider-admission';
import { operationTools } from './operation-tools';
import { operatorOperations } from '../operations/operator-operations';
import { buildInvokeWorkflowTool, type ChatLaunch } from './chat-tools';
import { ensureArchonWorkspacesPath } from '@archon/paths';
import type { ResolvedWorkflow, WorkflowWithSource } from '@archon/workflows/schemas/workflow';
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
  reportWorkspaceSync,
} from './chat-context';
import { dispatchOrchestratorWorkflow, handleWorkflowRunCommand } from './workflow-dispatch';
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
  const entry = commandHandler.findChatCommand(command);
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
      await platform.sendMessage(conversationId, replyText(platform, result));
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

    // Runs before the persist below so a refused turn leaves no `user` row without its
    // `assistant` pair, and after the deterministic-command early-returns above so
    // the commands that get out of this state keep working.
    if (await refuseMissingCwdOverride(platform, conversationId, conversation)) {
      return 'answered';
    }

    // 3. Load codebases, discover workflows, build prompt
    //
    // The codebase load sits ABOVE the user-message persist so the missing-project
    // guard below can read `default_cwd` without paying a second query. It reads
    // `remote_agent_codebases` while the persist writes `remote_agent_messages`, so
    // the two are independent in both directions, and every OTHER consumer of
    // `codebases` runs far below (the guard just under this line is the one that
    // needed the hoist). Keep it here: moved back down, the guard would have to
    // refuse AFTER the user row is written, which is exactly the orphaned-row bug
    // this ordering exists to prevent.
    const codebases = await codebaseDb.listCodebaseClaims();
    if (await refuseUnusableProjectDirectory(platform, conversationId, conversation, codebases)) {
      return 'answered';
    }

    // Persist inbound turns only when core owns message storage.
    // Placed AFTER every early return that declines the turn — deterministic
    // commands, the missing-cwd guard and
    // the missing-project guard above — so only AI-bound turns get a user row (no
    // orphaned user message without an assistant reply), and BEFORE the AI call so
    // the user row's timestamp precedes the assistant row's. A plain message at a
    // gate is NOT a refusal since #2577; it flows into the AI turn and earns its
    // user row.
    //
    // A new refusal that needs nothing computed below belongs above this block. One
    // that needs data from further down (workflow discovery, gate lookup) has to
    // hoist that dependency first, the way `codebases` was hoisted here — putting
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
    }

    await reportWorkspaceSync(platform, conversationId, discovery);
    const workflowContext = await loadWorkflowResultContext(conversation, conversationId);
    const pausedGateContext = await loadPausedGateContext(platform, conversation, conversationId);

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
    const { turn, pendingLaunch } = await withTurnCredential(context, async turnCredential => {
      const { providerKey, requestOptions, caps } = await prepareChatTurnRequest({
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
        // The sender's own standing, credential or not: the operation tools run as the sender
        // on every install. The prompt builder decides which operations it applies to.
        mayAdmin: await adminMay(context.actor, context.operatorDeps.userOf),
      });

      // 5. Send to AI provider
      const aiClient = getAgentProvider(providerKey);
      const tools = attachNativeTools(context, workflowsWithSource, caps, requestOptions);
      const chatTurn = await runChatTurn(
        {
          platform,
          conversationId,
          aiClient,
          fullPrompt,
          cwd,
          session,
          conversation,
          requestOptions,
        },
        providerKey
      );
      return { turn: chatTurn, pendingLaunch: tools.pendingLaunch };
    });

    await dispatchPendingLaunch(
      platform,
      conversationId,
      conversation,
      pendingLaunch.launch,
      turn,
      context
    );
    await reportSourceWork(platform, conversationId, conversation, discoveredCodebase);

    getLog().debug({ conversationId }, 'orchestrator_message_completed');
    return turn.failed ? 'failed' : 'answered';
  } catch (error) {
    const err = toError(error);
    getLog().error({ err, conversationId }, 'orchestrator_message_failed');
    const userMessage = classifyAndFormatError(err, platform);
    try {
      await platform.sendMessage(conversationId, userMessage);
    } catch (sendError) {
      getLog().error({ err: toError(sendError), conversationId }, 'error_notification_failed');
    }
    return 'failed';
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

async function dispatchPendingLaunch(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  launch: ChatLaunch | null,
  turn: Pick<ChatTurn, 'failed' | 'stopped'>,
  context: MessageContext
): Promise<void> {
  // A launch has committed nothing yet, so it is dropped when the turn throws, ends in an
  // error result, or is stopped by the operator; the user sees the error or the stop instead.
  if (launch !== null && (turn.failed || turn.stopped)) {
    getLog().info(
      { conversationId, workflowName: launch.entry.workflow.name },
      'orchestrator.invoke_workflow_dropped_unfinished_turn'
    );
  } else if (launch !== null) {
    const { entry, codebase, prompt, inputs } = launch;
    getLog().info(
      {
        conversationId,
        workflowName: entry.workflow.name,
        codebaseId: codebase.id,
        inputNames: Object.keys(inputs),
      },
      'orchestrator.invoke_workflow_dispatching'
    );
    await dispatchOrchestratorWorkflow(
      platform,
      conversationId,
      conversation,
      codebase,
      {
        kind: 'start',
        definition: entry.workflow,
        args: prompt,
        parseWarnings: entry.parseWarnings,
      },
      context.actor,
      {
        inputs,
        operatorDeps: context.operatorDeps,
        onRunStarted: context.onRunStarted,
        pullRequest: context.pullRequest,
      }
    );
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
  // user can push or commit + push before the next worktree creation or
  // re-clone reclaims that work. No-op when no codebase is attached.
  // Use the codebase already fetched by discoverAllWorkflows — no second DB call.
  if (codebase) {
    try {
      await reportUnpushedWorkInSource(conversationId, codebase, platform);
    } catch (err) {
      getLog().warn(
        { err: err as Error, conversationId, codebaseId: conversation.codebase_id },
        'orchestrator.post_message_reminder_failed'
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
    stopped: false,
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
  const { actor } = context;
  if (!command) return false;
  getLog().debug({ command: command.name, conversationId }, 'deterministic_command');

  const result = await commandHandler.handleCommand(conversation, message, actor, platform);
  if (result.workflow === undefined) {
    await platform.sendMessage(conversationId, replyText(platform, result));
    return true;
  }
  // No line of our own before the start: the table's answer is the first word on it.
  await handleWorkflowRunCommand(platform, conversationId, conversation, result.workflow, actor, {
    operatorDeps: context.operatorDeps,
    onRunStarted: context.onRunStarted,
    pullRequest: context.pullRequest,
  });
  return true;
}

// A conversation's `cwd` override can outlive the directory it names. Every
// path that tears a worktree down (`archon isolation cleanup`, the periodic
// reaper, the isolation API route, a user's own `rm -rf`) marks the env row
// destroyed without touching the conversation row, so `cwd` keeps pointing at
// a path that is gone. Only the WORKFLOW path re-resolves isolation and
// notices; a chat turn reads `cwd` verbatim and hands it to the provider,
// which spawns its subprocess there and fails ENOENT — an error the Claude
// SDK reports as a binary/libc mismatch, sending the operator after entirely
// the wrong thing.
//
// Deliberately does NOT fall back to codebase.default_cwd: this conversation
// asked to work in an isolated worktree, and quietly relocating the agent
// into the live checkout would widen its write scope without consent.
// `/setproject` clears the cwd override whether or not a worktree is still
// attached, so it is the one remedy offered.
async function refuseMissingCwdOverride(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation
): Promise<boolean> {
  if (conversation.codebase_id !== null && conversation.cwd !== null) {
    if (!existsSync(conversation.cwd)) {
      getLog().warn(
        {
          conversationId: conversation.id,
          cwd: conversation.cwd,
          isolationEnvId: conversation.isolation_env_id,
        },
        'orchestrator.conversation_cwd_missing'
      );
      const gone = "This conversation's working directory no longer exists";
      const remedy = 'Run `/setproject <name>` to rebind this conversation to a project.';
      await platform.sendMessage(
        conversationId,
        replyText(platform, {
          message: `${gone}:\n\`${conversation.cwd}\`\n\n${remedy}`,
          publicMessage: `${gone}.\n\n${remedy}`,
        })
      );
      return true;
    }
  }
  return false;
}

// A registered project's directory can vanish under a long-lived conversation —
// the clone deleted, the folder moved, the volume holding it unmounted.
// Providers pass `cwd` straight to their subprocess, and `posix_spawn` reports
// a missing WORKING DIRECTORY as ENOENT against the EXECUTABLE's path, so the
// failure surfaces as "No such file or directory (os error 2)" on Codex or a
// bogus libc/architecture mismatch on Claude. Neither names the directory
// (#2663).
//
// A stored path that is not absolute names no directory at all, and is refused whatever
// `conversation.cwd` holds: discovery reads the project's workflows and config from the stored
// path and swallows the refusal, so the turn would otherwise run without them and say nothing.
//
// The missing-directory check is scoped to `conversation.cwd === null` on purpose. A
// conversation WITH a cwd override is a different situation with different recovery advice,
// handled by `refuseMissingCwdOverride` (#2551). Those two conditions are disjoint on the same
// field with no mutation between the reads, which is what lets them sit side by side.
//
// `&& conversation.cwd === null` is load-bearing. Dropping it while leaving the
// target as `default_cwd` refuses a healthy turn: a conversation working in a
// live worktree, whose project root happens to be gone, would be told its
// project directory no longer exists and offered `projectMove` for a
// directory that turn never touches. Covered by `runs the turn when the cwd
// override is healthy but default_cwd is gone`.
//
// Widening it the other way — to `conversation.cwd ?? default_cwd`, moving the
// target with the condition — is instead unobservable here, because the guard
// `refuseMissingCwdOverride` already returns for every `cwd !== null` case. No test holds you to
// that one. Keep it narrow anyway: it becomes observable the moment that guard
// is moved, narrowed, or removed, at which point this guard would answer
// for a stale worktree with project-root advice.
//
// Refuses rather than falling back to the workspaces root the way the
// `scopedCodebase === undefined` branch in `handleMessage` does: relocating the agent into a
// directory the user did not scope would widen its write scope without consent.
async function refuseUnusableProjectDirectory(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  codebases: readonly Codebase[]
): Promise<boolean> {
  if (conversation.codebase_id === null) return false;
  const scoped = codebases.find(c => c.id === conversation.codebase_id);
  if (scoped === undefined) return false;
  const switchProject = `- ${platform.projectChoice ?? '`/setproject <name>` to switch this conversation to a different project'}`;
  const problem = defaultCwdProblem(scoped.default_cwd, scoped.name);
  if (problem) {
    getLog().warn(
      { conversationId, codebaseId: scoped.id, cwd: scoped.default_cwd },
      'orchestrator.codebase_cwd_not_absolute'
    );
    await platform.sendMessage(
      conversationId,
      `${replyText(platform, problem)}\n\n${switchProject}`
    );
    return true;
  }
  if (conversation.cwd === null && !existsSync(scoped.default_cwd)) {
    getLog().warn(
      { conversationId, codebaseId: scoped.id, cwd: scoped.default_cwd },
      'orchestrator.codebase_cwd_missing'
    );
    const gone = "This conversation's project directory no longer exists";
    const remedy =
      `The project "${scoped.name}" is still registered, but its folder is gone — ` +
      'deleted, moved, or on a volume that is no longer mounted.\n\n' +
      // By id: the row is already known, and a name another project shares is refused.
      `- Move it to the new location: ${moveProjectRemedy(scoped.id, '<new-path>')}\n` +
      switchProject;
    await platform.sendMessage(
      conversationId,
      replyText(platform, {
        message: `${gone}:\n\`${scoped.default_cwd}\`\n\n${remedy}`,
        publicMessage: `${gone}.\n\n${remedy}`,
      })
    );
    return true;
  }
  return false;
}

/**
 * Give providers with in-process tools the chat's typed tools. Returns the holder
 * `invoke_workflow` writes during the turn, which `handleMessage` acts on once it ends.
 */
function attachNativeTools(
  context: Pick<HandleMessageContext, 'actor' | 'operatorDeps'>,
  workflowsWithSource: readonly WorkflowWithSource[],
  caps: ChatTurnRequest['caps'],
  requestOptions: SendQueryOptions
): {
  pendingLaunch: { launch: ChatLaunch | null };
} {
  // Written by `invoke_workflow` and dispatched once the turn ends: a launch is
  // dispatched only once the turn it was queued in ended. Held in an object because
  // a `let` assigned only from a callback narrows to `null`.
  const pendingLaunch: { launch: ChatLaunch | null } = { launch: null };

  // Providers with in-process native tools launch workflows through their own tool, and reach
  // every operator operation (attention, runs, holds, projects, worktrees, the install)
  // through one tool per table entry, run over the host's deps like
  // the CLI and the HTTP API run it.
  if (caps.nativeTools) {
    requestOptions.nativeTools = [
      buildInvokeWorkflowTool({
        workflows: workflowsWithSource,
        listCodebaseClaims: () => codebaseDb.listCodebaseClaims(),
        onLaunch: launch => {
          if (pendingLaunch.launch !== null) return pendingLaunch.launch;
          pendingLaunch.launch = launch;
          return null;
        },
      }),
      ...operationTools(
        operatorOperations,
        context.operatorDeps,
        context.actor,
        MODEL_SURFACES.chat
      ),
    ];
  }
  return { pendingLaunch };
}
