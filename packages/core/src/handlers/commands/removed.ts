import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import type { CommandResult } from '../../types';

/**
 * A chat command that once performed an operator operation: operated runs or worktrees, or
 * reset sessions. Chat has no command that performs one: a removed name answers as an
 * unknown command and names the CLI command that replaces it. It is data, not a handler, so
 * it cannot run anything.
 */
export interface RemovedCommand {
  /** The name as typed: after `/` for a top-level command, after `/workflow` for a verb. */
  readonly name: string;
  /** The CLI commands that replace it. */
  readonly instead: readonly string[];
}

const cli = (command: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, command);

/** A pause is answered by its ref, which `attention <run-id>` shows with its choices. */
const ANSWER_BY_REF = `${cli('attention <run-id>')}, then ${cli('answer --ref <ref> --choose <decision> [--text <text>]')}`;

/**
 * Where a replacement takes the id of the conversation the command was typed in. Chat
 * prints the conversation's id in its place (`insteadIn`), so the command runs as shown.
 */
const CONVERSATION_ID = '<conversation-id>';

/** Removed `/workflow` verbs. Routing, the `/workflow` dispatcher and `/help` read this. */
export const REMOVED_WORKFLOW_SUBCOMMANDS: readonly RemovedCommand[] = [
  { name: 'status', instead: [cli('status')] },
  { name: 'get', instead: [cli('get <run-id>')] },
  { name: 'cancel', instead: [cli('cancel --run <run-id>')] },
  { name: 'resume', instead: [cli('resume --run <run-id>')] },
  { name: 'abandon', instead: [cli('abandon --run <run-id>')] },
  {
    name: 'reset-sessions',
    instead: [cli(`reset-sessions --workflow <name> --scope ${CONVERSATION_ID}`)],
  },
  ...['approve', 'reject', 'respond'].map(name => ({ name, instead: [ANSWER_BY_REF] })),
];

/** Removed top-level chat commands. */
export const REMOVED_CHAT_COMMANDS: readonly RemovedCommand[] = [
  {
    name: 'worktree',
    instead: [
      'archon isolation list',
      'archon isolation cleanup --days <n>',
      'archon isolation cleanup --merged',
      'archon isolation complete --branch <branch>',
    ],
  },
];

export function findRemoved(
  table: readonly RemovedCommand[],
  name: string | undefined
): RemovedCommand | undefined {
  return table.find(entry => entry.name === name);
}

/** The commands that replace `removed`, as typed in the conversation `conversationId`. */
export function insteadIn(removed: RemovedCommand, conversationId: string): string[] {
  return removed.instead.map(command => command.replaceAll(CONVERSATION_ID, conversationId));
}

/**
 * The reply to a removed command typed as `typed` (e.g. `/workflow cancel`) in the
 * conversation `conversationId`.
 */
export function removedCommandReply(
  typed: string,
  removed: RemovedCommand,
  conversationId: string
): CommandResult {
  return {
    success: false,
    message: [
      `Unknown command: ${typed}`,
      '',
      'Chat commands no longer perform operator operations. Use the CLI:',
      ...insteadIn(removed, conversationId).map(command => `  ${command}`),
      '',
      'Run controls are also on the run in the Web UI. Type /help to see chat commands.',
    ].join('\n'),
  };
}
