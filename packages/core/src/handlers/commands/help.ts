import { spellWorkflowChatCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import type { CommandResult, Conversation } from '../../types';
import * as codebaseDb from '../../db/codebases';
import { WORKFLOW_COMMAND, WORKFLOW_SUBCOMMANDS, spellingsOf } from './workflow';
import { REMOVED_CHAT_COMMANDS, REMOVED_WORKFLOW_SUBCOMMANDS, insteadIn } from './removed';

/** How `/help` presents one top-level chat command. */
export interface ChatCommandHelp {
  readonly name: string;
  /** The arguments after the command, e.g. `<name> <path>`; absent when it takes none. */
  readonly args?: string;
  readonly summary: string;
  readonly group: 'workflows' | 'projects' | 'session';
}

/**
 * `/help`. The command lists render from `commands` (the chat command table in
 * command-handler.ts) and from `WORKFLOW_SUBCOMMANDS`, so help names every
 * command the router accepts and every `/workflow` subcommand. The run-control
 * list renders from the removed-command tables, so it names each CLI command a
 * removed chat command points to, with this conversation's id where one takes it.
 */
export function helpCommand(
  surface: WorkflowCommandSurface,
  commands: readonly ChatCommandHelp[],
  conversationId: string
): CommandResult {
  const line = (spellings: readonly string[], summary: string): string =>
    `- ${spellings.map(spelling => `\`${spelling}\``).join(' or ')} — ${summary}`;
  const usage = ({ name, args }: ChatCommandHelp): string =>
    name === WORKFLOW_COMMAND
      ? spellWorkflowChatCommand(surface, args ?? '')
      : `/${name}${args ? ` ${args}` : ''}`;
  const groupLines = (group: ChatCommandHelp['group']): string[] =>
    commands.filter(c => c.group === group).map(c => line([usage(c)], c.summary));
  const workflowLines = [
    ...groupLines('workflows'),
    ...WORKFLOW_SUBCOMMANDS.map(s => line(spellingsOf(surface, s), s.summary)),
  ];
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
${workflowLines.join('\n')}

**Projects**
${groupLines('projects').join('\n')}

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

/** `/commands`: the commands registered for this conversation's project. */
export async function listRegisteredCommands(conversation: Conversation): Promise<CommandResult> {
  if (!conversation.codebase_id) {
    return { success: false, message: 'No codebase configured.' };
  }

  const commands = await codebaseDb.getCodebaseCommands(conversation.codebase_id);

  if (!Object.keys(commands).length) {
    return {
      success: true,
      message: 'No commands registered.\n\nAdd .md files to .archon/commands/ in your project.',
    };
  }

  let msg = 'Registered Commands:\n\n';
  for (const [name, def] of Object.entries(commands)) {
    msg += `${name} - ${def.path}\n`;
  }
  return { success: true, message: msg };
}
