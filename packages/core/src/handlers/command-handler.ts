/**
 * Chat slash commands. This module owns the table of chat commands: the
 * orchestrator routes by it, `handleCommand` dispatches by it, and `/help`
 * renders from it. Each command group's behaviour lives under `./commands/`,
 * and the project commands' under `../orchestrator/project-commands`.
 */
import { parseSlashCommand } from '../utils/command-args';
import type { RunActor } from '../operations/run-authorization';
import type { WorkflowOperations } from '../operations/workflow-operations';
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { Conversation, CommandResult, IPlatformAdapter } from '../types';
import {
  handleDetachProject,
  handleRegisterProject,
  handleRemoveProject,
  handleSetProject,
  handleUpdateProject,
} from '../orchestrator/project-commands';
import { createSqlWorkflowOperations } from '../workflows/sql-host';
import { helpCommand, listRegisteredCommands, type ChatCommandHelp } from './commands/help';
import { handleStatusCommand } from './commands/status';
import { handleResetCommand } from './commands/reset';
import { REMOVED_CHAT_COMMANDS, findRemoved, removedCommandReply } from './commands/removed';
import { WORKFLOW_COMMAND, handleWorkflowCommand } from './commands/workflow';
import { handleInitCommand } from './commands/init';

export { startWorkflow } from './commands/workflow';

/** One chat command sent in a conversation that exists. */
interface ChatCommandInput {
  conversation: Conversation;
  /** The whole command message; the project commands parse it themselves. */
  message: string;
  /** The words after the command. */
  args: string[];
  actor: RunActor;
  surface: WorkflowCommandSurface;
  operations: WorkflowOperations;
}

/** One chat command sent before its conversation row is created or inherits context. */
interface PreConversationCommandInput {
  platform: IPlatformAdapter;
  /** The platform's id for the conversation, which may not have a row yet. */
  conversationId: string;
  args: string[];
  parentConversationId?: string;
}

/**
 * How a typed chat command runs. Most run in the conversation (`phase: 'conversation'`),
 * through `handleCommand`. A `before-conversation` command runs before the
 * orchestrator creates the conversation row or inherits thread context:
 * `/detach-project` must neither create a conversation nor bind one.
 */
export type ChatCommandRoute = { readonly name: string } & (
  | {
      readonly phase: 'conversation';
      readonly handler: (input: ChatCommandInput) => Promise<CommandResult> | CommandResult;
    }
  | {
      readonly phase: 'before-conversation';
      readonly handler: (input: PreConversationCommandInput) => Promise<CommandResult>;
    }
);

/** A chat command: how it runs and how `/help` presents it. */
export type ChatCommand = ChatCommandHelp & ChatCommandRoute;

/** A project command's reply; these report success and refusal alike as text. */
async function projectReply(reply: Promise<string>): Promise<CommandResult> {
  return { success: true, message: await reply };
}

/**
 * Every chat command the router accepts, in `/help` order within each group.
 * Routing, dispatch and `/help` read this table, so a command added here is
 * routed, run and advertised at once.
 */
export const CHAT_COMMANDS: readonly ChatCommand[] = [
  {
    name: WORKFLOW_COMMAND,
    args: '<subcommand>',
    summary: 'Run and drive workflows; the subcommands follow',
    group: 'workflows',
    phase: 'conversation',
    handler: ({ conversation, args, surface }) =>
      handleWorkflowCommand(conversation, args, surface),
  },
  {
    name: 'register-project',
    args: '<name> <path>',
    summary: 'Register a local project',
    group: 'projects',
    phase: 'conversation',
    handler: ({ message }) => projectReply(handleRegisterProject(message)),
  },
  {
    name: 'update-project',
    args: '<id|name> <new-path>',
    summary: "Update a project's path",
    group: 'projects',
    phase: 'conversation',
    handler: ({ message }) => projectReply(handleUpdateProject(message)),
  },
  {
    name: 'remove-project',
    args: '<id|name>',
    summary: 'Remove a registered project',
    group: 'projects',
    phase: 'conversation',
    handler: ({ message, actor }) => projectReply(handleRemoveProject(message, actor)),
  },
  {
    name: 'setproject',
    args: '<id|name>',
    summary: 'Bind this conversation to a registered project',
    group: 'projects',
    phase: 'conversation',
    // Takes the full Conversation: it updates by the DB primary key
    // (conversation.id, not the platform conversation id) and needs the prior
    // cwd/isolation state for the detach note.
    handler: ({ message, conversation }) => projectReply(handleSetProject(message, conversation)),
  },
  {
    name: 'detach-project',
    args: '"<current-project-name>"',
    summary:
      'Make this conversation neutral after resolving its runs and attached environment; keep the project registered',
    group: 'projects',
    phase: 'before-conversation',
    handler: ({ platform, conversationId, args, parentConversationId }) =>
      projectReply(handleDetachProject(platform, conversationId, args, parentConversationId)),
  },
  {
    name: 'commands',
    summary: 'List the commands registered for this project',
    group: 'projects',
    phase: 'conversation',
    handler: ({ conversation }) => listRegisteredCommands(conversation),
  },
  {
    name: 'init',
    summary: "Create the .archon folder in this conversation's project",
    group: 'projects',
    phase: 'conversation',
    handler: ({ conversation }) => handleInitCommand(conversation),
  },
  {
    name: 'status',
    summary: 'Show current session and project info',
    group: 'session',
    phase: 'conversation',
    handler: ({ conversation, surface }) => handleStatusCommand(conversation, surface),
  },
  {
    name: 'reset',
    summary: 'Clear conversation and start fresh',
    group: 'session',
    phase: 'conversation',
    handler: ({ conversation, actor, operations }) =>
      handleResetCommand(conversation, actor, operations),
  },
  {
    name: 'help',
    summary: 'Show this help message',
    group: 'session',
    phase: 'conversation',
    handler: ({ surface, conversation }) => helpCommand(surface, CHAT_COMMANDS, conversation.id),
  },
];

/**
 * The route for a typed command name. A removed command routes too, so it is answered
 * with its CLI replacement instead of reaching the AI turn; it is kept out of
 * `CHAT_COMMANDS`, so `/help` never lists it as a command.
 */
export function findChatCommand(command: string): ChatCommandRoute | undefined {
  const entry = CHAT_COMMANDS.find(c => c.name === command);
  if (entry) return entry;
  const removed = findRemoved(REMOVED_CHAT_COMMANDS, command);
  return (
    removed && {
      name: removed.name,
      phase: 'conversation',
      handler: ({ conversation }) =>
        removedCommandReply(`/${removed.name}`, removed, conversation.id),
    }
  );
}

/**
 * Run a chat command in its conversation. A `before-conversation` command is
 * not run here: it needs the platform, and the orchestrator runs it before
 * this conversation exists.
 */
export async function handleCommand(
  conversation: Conversation,
  message: string,
  actor: RunActor,
  surface: WorkflowCommandSurface = {},
  operations: WorkflowOperations = createSqlWorkflowOperations()
): Promise<CommandResult> {
  const { command, args } = parseSlashCommand(message);
  const entry = findChatCommand(command);
  if (entry?.phase !== 'conversation') {
    return {
      success: false,
      message: `Unknown command: /${command}\n\nType /help to see available commands.`,
    };
  }
  return entry.handler({ conversation, message, args, actor, surface, operations });
}
