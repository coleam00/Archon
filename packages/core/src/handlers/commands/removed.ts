import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import { operatorDeclarations } from '../../operations/operator-declarations';
import type { CommandReply } from '../../types';

/**
 * A chat command that once performed an operator operation. Chat has no command that
 * performs one: a removed name answers as an unknown command and names the CLI command that
 * replaces it. It is data, not a handler, so it cannot run anything.
 */
export interface RemovedCommand {
  /** The name as typed: after `/` for a top-level command, after `/workflow` for a verb. */
  readonly name: string;
  /** The CLI commands that replace it. */
  readonly instead: readonly string[];
  /** The run page in the Web UI has a control that does it. */
  readonly webUi: boolean;
  /** What to ask the assistant in this chat instead, when it can do it. */
  readonly assistant?: string;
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
  { name: 'status', instead: [cli('status')], webUi: false },
  { name: 'get', instead: [cli('get <run-id>')], webUi: false },
  { name: 'cancel', instead: [cli('cancel --run <run-id>')], webUi: true },
  { name: 'resume', instead: [cli('resume --run <run-id>')], webUi: true },
  { name: 'abandon', instead: [cli('abandon --run <run-id>')], webUi: true },
  {
    name: 'reset-sessions',
    instead: [cli(`reset-sessions --workflow <name> --scope ${CONVERSATION_ID}`)],
    // Saved node sessions have no Web UI control; the assistant knows this conversation's id.
    webUi: false,
    assistant: "Ask the assistant to reset this conversation's saved sessions for the workflow.",
  },
  // The Web UI answers a run's pause in its attention panel.
  ...['approve', 'reject', 'respond'].map(name => ({
    name,
    instead: [ANSWER_BY_REF],
    webUi: true,
  })),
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
    webUi: false,
  },
  {
    name: 'remove-project',
    instead: [
      `archon ${operatorDeclarations.projectRemove.cli.command.join(' ')} --project <id|name|key>`,
    ],
    webUi: false,
    assistant: 'Ask the assistant to remove the project.',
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
): CommandReply {
  return {
    success: false,
    message: [
      `Unknown command: ${typed}`,
      '',
      'Chat commands no longer perform operator operations.',
      ...(removed.assistant === undefined ? [] : [removed.assistant, '']),
      `${removed.assistant === undefined ? 'Use' : 'Or use'} the CLI:`,
      ...insteadIn(removed, conversationId).map(command => `  ${command}`),
      '',
      ...(removed.webUi ? ['Run controls are also on the run in the Web UI.'] : []),
      'Type /help to see chat commands.',
    ].join('\n'),
  };
}
