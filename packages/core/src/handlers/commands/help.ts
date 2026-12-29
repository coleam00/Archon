import { spellWorkflowChatCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import { listCommands, type CommandListing } from '@archon/workflows/command-resolution';
import { liveSourceRoots } from '@archon/workflows/workflow-source';
import type { CommandReply, Conversation } from '../../types';
import { loadConfig } from '../../config/config-loader';
import { workingDirectoryRefusal } from '../../utils/conversation-directory';
import { toError } from '../../utils/error';
import { failureReply } from '../../utils/public-message';
import { getLog } from './log';
import {
  WORKFLOW_COMMAND,
  WORKFLOW_SUBCOMMANDS,
  resolveWorkflowCwd,
  spellingsOf,
} from './workflow';
import { REMOVED_CHAT_COMMANDS, REMOVED_WORKFLOW_SUBCOMMANDS, insteadIn } from './removed';

/** How `/help` presents one top-level chat command. */
export interface ChatCommandHelp {
  readonly name: string;
  /** The arguments after the command, e.g. `<name> <path>`; absent when it takes none. */
  readonly args?: string;
  readonly summary: string;
  readonly group: 'workflows' | 'projects' | 'session';
  /**
   * The command chooses the conversation's project. A surface with `projectChoice` keeps no
   * such choice, so its `/help` leaves the command out and shows `projectChoice` instead.
   */
  readonly choosesProject?: true;
}

/** One line of `/help`'s command lists: every way to type the command, and what it does. */
export interface HelpEntry {
  readonly spellings: readonly string[];
  readonly summary: string;
  readonly group: ChatCommandHelp['group'];
}

/**
 * The commands `/help` lists, spelled for `surface`: each top-level command in
 * `commands` (the chat command table in command-handler.ts) with its arguments,
 * and each `WORKFLOW_SUBCOMMANDS` verb with its aliases, in `/help` order. A surface
 * with `projectChoice` gets no `choosesProject` command. The commands reference page is
 * checked against the list of a surface without it.
 */
export function helpEntries(
  surface: WorkflowCommandSurface,
  commands: readonly ChatCommandHelp[]
): HelpEntry[] {
  const usage = ({ name, args }: ChatCommandHelp): string =>
    name === WORKFLOW_COMMAND
      ? spellWorkflowChatCommand(surface, args ?? '')
      : `/${name}${args ? ` ${args}` : ''}`;
  const top = commands
    .filter(c => !(c.choosesProject && surface.projectChoice !== undefined))
    .map(c => ({ spellings: [usage(c)], summary: c.summary, group: c.group }));
  return [
    ...top.filter(e => e.group === 'workflows'),
    ...WORKFLOW_SUBCOMMANDS.map(s => ({
      spellings: spellingsOf(surface, s),
      summary: s.summary,
      group: 'workflows' as const,
    })),
    ...top.filter(e => e.group !== 'workflows'),
  ];
}

/** How `/help` and the commands reference write a command's spellings: `` `a` or `b` ``. */
export function formatSpellings(spellings: readonly string[]): string {
  return spellings.map(spelling => `\`${spelling}\``).join(' or ');
}

/**
 * `/help`. The command lists render from `helpEntries`, so help names every
 * command that works on `surface` and every `/workflow` subcommand. The run-control
 * list renders from the removed-command tables, so it names each CLI command a
 * removed chat command points to, with this conversation's id where one takes it.
 */
export function helpCommand(
  surface: WorkflowCommandSurface,
  commands: readonly ChatCommandHelp[],
  conversationId: string
): CommandReply {
  const entries = helpEntries(surface, commands);
  const groupLines = (group: ChatCommandHelp['group']): string[] =>
    entries
      .filter(e => e.group === group)
      .map(e => `- ${formatSpellings(e.spellings)} — ${e.summary}`);
  const projectLines = groupLines('projects');
  if (surface.projectChoice !== undefined) projectLines.unshift(`- ${surface.projectChoice}`);
  const runControlLines = [...REMOVED_WORKFLOW_SUBCOMMANDS, ...REMOVED_CHAT_COMMANDS]
    .flatMap(removed => insteadIn(removed, conversationId))
    .map(command => `- \`${command}\``);
  return {
    success: true,
    message: `## Archon Orchestrator

Talk naturally — the orchestrator routes your requests to the right workflow and project automatically.

### Commands

**Chat**
- Just type your message — the orchestrator handles routing
- Mention a project by name and the orchestrator will use it
- Ask to "run [workflow] on [project]" for explicit invocation

**Workflows**
${groupLines('workflows').join('\n')}

**Projects**
${projectLines.join('\n')}

**Session**
${groupLines('session').join('\n')}

**Run control**
Chat commands do not operate runs, worktrees or saved sessions. Use the CLI, or the run's controls in the Web UI:
${runControlLines.join('\n')}
- \`archon workflow logs <run-id>\` and the rest of \`archon --help\`

### Tips
- You don't need to select a project first — just describe what you want
- The orchestrator knows all your registered projects and available workflows
- For project setup, ask the orchestrator: "How do I add a new project?"`,
  };
}

/**
 * `/commands`: the command files a run of this conversation's project can name, read from disk
 * when asked.
 */
export async function listProjectCommands(
  conversation: Conversation,
  surface: WorkflowCommandSurface
): Promise<CommandReply> {
  if (!conversation.codebase_id) {
    return { success: false, message: 'No codebase configured.' };
  }

  let listing: CommandListing;
  try {
    // A missing directory reads as an empty one, which would answer "no commands".
    const { cwd: root, refusal } = await resolveWorkflowCwd(
      conversation,
      surface,
      workingDirectoryRefusal
    );
    if (refusal) return { success: false, ...refusal };
    const { commands: configured } = await loadConfig(root);
    listing = await listCommands(liveSourceRoots(root), { commandFolder: configured.folder });
  } catch (error) {
    const err = toError(error);
    getLog().error({ err, codebaseId: conversation.codebase_id }, 'cmd.commands_list_failed');
    return { success: false, ...failureReply(err, "Failed to read this project's commands") };
  }

  const { commands, unreadable } = listing;
  const found = commands.length
    ? `Commands:\n\n${commands.map(({ name, path }) => `${name} - ${path}\n`).join('')}`
    : '';
  if (unreadable) {
    const err = toError(unreadable.cause);
    getLog().error(
      { err, codebaseId: conversation.codebase_id, folder: unreadable.folder },
      'cmd.commands_folder_unreadable'
    );
    const failure = failureReply(err, `Cannot read the command folder ${unreadable.folder}`);
    const before = found && `${found}\n`;
    return {
      success: false,
      message: `${before}${failure.message}`,
      publicMessage: `${before}${failure.publicMessage}`,
    };
  }
  return {
    success: true,
    message:
      found || 'No command files found.\n\nAdd .md files to .archon/commands/ in your project.',
  };
}
