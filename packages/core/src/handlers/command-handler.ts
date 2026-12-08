/**
 * Chat slash commands. This module owns the table of chat commands: the
 * orchestrator routes by it, `handleCommand` dispatches by it, and `/help`
 * renders from it. Each command group's behaviour lives under `./commands/`.
 */
import { parseSlashCommand } from '../utils/command-args';
import type { RunActor } from '../operations/run-authorization';
import type { WorkflowOperations } from '../operations/workflow-operations';
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { Conversation, CommandResult } from '../types';
import { createSqlWorkflowOperations } from '../workflows/sql-host';
import { helpCommand, listRegisteredCommands, type ChatCommandHelp } from './commands/help';
import { handleStatusCommand } from './commands/status';
import { handleResetCommand } from './commands/reset';
import { handleWorktreeCommand } from './commands/worktree';
import { handleWorkflowCommand } from './commands/workflow';
import { handleInitCommand } from './commands/init';

export { startWorkflow } from './commands/workflow';

export function parseCommand(text: string): { command: string; args: string[] } {
  return parseSlashCommand(text);
}

/** One invocation of a handler-owned chat command. */
interface ChatCommandInput {
  conversation: Conversation;
  /** The words after the command. */
  args: string[];
  actor: RunActor;
  surface: WorkflowCommandSurface;
  operations: WorkflowOperations;
}

/**
 * A chat command. `handler` entries run here, through `handleCommand`.
 * `orchestrator` entries are run by the orchestrator itself: the project
 * commands change which project a conversation is bound to, and
 * `/detach-project` must run before the conversation row exists.
 */
type ChatCommandEntry =
  | (ChatCommandHelp & {
      readonly owner: 'handler';
      readonly handler: (input: ChatCommandInput) => Promise<CommandResult> | CommandResult;
    })
  | (ChatCommandHelp & { readonly owner: 'orchestrator' });

/** Every chat command the router accepts, in `/help` order within each group. */
export const CHAT_COMMANDS = [
  {
    name: 'workflow',
    args: '<subcommand>',
    summary: 'Run and drive workflows',
    group: 'workflows',
    owner: 'handler',
    handler: ({ operations, conversation, args, surface, actor }) =>
      handleWorkflowCommand(operations, conversation, args, surface, actor),
  },
  {
    name: 'register-project',
    args: '<name> <path>',
    summary: 'Register a local project',
    group: 'projects',
    owner: 'orchestrator',
  },
  {
    name: 'update-project',
    args: '<name> <new-path>',
    summary: "Update a project's path",
    group: 'projects',
    owner: 'orchestrator',
  },
  {
    name: 'remove-project',
    args: '<name>',
    summary: 'Remove a registered project',
    group: 'projects',
    owner: 'orchestrator',
  },
  {
    name: 'setproject',
    args: '<name>',
    summary: 'Bind this conversation to a registered project',
    group: 'projects',
    owner: 'orchestrator',
  },
  {
    name: 'detach-project',
    args: '"<current-project-name>"',
    summary:
      'Make this conversation neutral after resolving its runs and attached environment; keep the project registered',
    group: 'projects',
    owner: 'orchestrator',
  },
  {
    name: 'commands',
    summary: 'List the commands registered for this project',
    group: 'projects',
    owner: 'handler',
    handler: ({ conversation }) => listRegisteredCommands(conversation),
  },
  {
    name: 'init',
    summary: "Create the .archon folder in this conversation's project",
    group: 'projects',
    owner: 'handler',
    handler: ({ conversation }) => handleInitCommand(conversation),
  },
  {
    name: 'worktree',
    args: '<create|list|remove|cleanup|orphans>',
    summary: "Manage this conversation's worktree",
    group: 'projects',
    owner: 'handler',
    handler: ({ conversation, args }) => handleWorktreeCommand(conversation, args),
  },
  {
    name: 'status',
    summary: 'Show current session and project info',
    group: 'session',
    owner: 'handler',
    handler: ({ conversation, surface }) => handleStatusCommand(conversation, surface),
  },
  {
    name: 'reset',
    summary: 'Clear conversation and start fresh',
    group: 'session',
    owner: 'handler',
    handler: ({ conversation, actor, operations }) =>
      handleResetCommand(conversation, actor, operations),
  },
  {
    name: 'help',
    summary: 'Show this help message',
    group: 'session',
    owner: 'handler',
    handler: ({ surface }): CommandResult => helpCommand(surface, CHAT_COMMANDS),
  },
] as const satisfies readonly ChatCommandEntry[];

export type ChatCommand = (typeof CHAT_COMMANDS)[number];

/** The commands the orchestrator runs itself; it must hold a handler for each. */
export type OrchestratorCommandName = Extract<ChatCommand, { owner: 'orchestrator' }>['name'];

export function findChatCommand(command: string): ChatCommand | undefined {
  return CHAT_COMMANDS.find(entry => entry.name === command);
}

export async function handleCommand(
  conversation: Conversation,
  message: string,
  actor: RunActor,
  surface: WorkflowCommandSurface = {},
  operations: WorkflowOperations = createSqlWorkflowOperations()
): Promise<CommandResult> {
  const { command, args } = parseCommand(message);
  const entry = findChatCommand(command);
  if (entry?.owner !== 'handler') {
    return {
      success: false,
      message: `Unknown command: /${command}\n\nType /help to see available commands.`,
    };
  }
  return entry.handler({ conversation, args, actor, surface, operations });
}
