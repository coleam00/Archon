import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { CommandReply } from '../../types';
import { REMOVED_CHAT_COMMANDS, REMOVED_WORKFLOW_SUBCOMMANDS, insteadIn } from './removed';

/** How `/help` presents one chat command. */
export interface ChatCommandHelp {
  readonly name: string;
  /** The arguments after the command, e.g. `<name> <path>`; absent when it takes none. */
  readonly args?: string;
  readonly summary: string;
  readonly group: 'projects' | 'session';
  /**
   * The command chooses the conversation's project. A surface with `projectChoice` keeps no
   * such choice, so its `/help` leaves the command out and shows `projectChoice` instead.
   */
  readonly choosesProject?: true;
}

/** One line of `/help`'s command lists: how to type the command, and what it does. */
export interface HelpEntry {
  readonly usage: string;
  readonly summary: string;
  readonly group: ChatCommandHelp['group'];
}

/**
 * The commands `/help` lists on `surface`: each of `commands` (the chat command table in
 * command-handler.ts) with its arguments. A surface with `projectChoice` gets no
 * `choosesProject` command. The commands reference page is checked against the list of a
 * surface without it.
 */
export function helpEntries(
  surface: WorkflowCommandSurface,
  commands: readonly ChatCommandHelp[]
): HelpEntry[] {
  return commands
    .filter(c => !(c.choosesProject && surface.projectChoice !== undefined))
    .map(({ name, args, summary, group }) => ({
      usage: `/${name}${args ? ` ${args}` : ''}`,
      summary,
      group,
    }));
}

/**
 * `/help`. The command lists render from `helpEntries`, so help names every
 * command that works on `surface`. The operator command list renders from the
 * removed-command tables, so it names each CLI command a removed chat command points to
 * once, with this conversation's id where one takes it.
 */
export function helpCommand(
  surface: WorkflowCommandSurface,
  commands: readonly ChatCommandHelp[],
  conversationId: string
): CommandReply {
  const entries = helpEntries(surface, commands);
  const groupLines = (group: ChatCommandHelp['group']): string[] =>
    entries.filter(e => e.group === group).map(e => `- \`${e.usage}\` — ${e.summary}`);
  const projectLines = groupLines('projects');
  if (surface.projectChoice !== undefined) projectLines.unshift(`- ${surface.projectChoice}`);
  const operatorCommands = new Set(
    [...REMOVED_WORKFLOW_SUBCOMMANDS, ...REMOVED_CHAT_COMMANDS].flatMap(removed =>
      insteadIn(removed, conversationId)
    )
  );
  const operatorLines = [...operatorCommands].map(command => `- \`${command}\``);
  return {
    success: true,
    message: `## Archon Orchestrator

Talk naturally — the orchestrator routes your requests to the right workflow and project automatically.

### Commands

**Chat**
- Just type your message — the orchestrator handles routing
- Mention a project by name and the orchestrator will use it
- Ask to "run [workflow] on [project]" for explicit invocation

**Projects**
${projectLines.join('\n')}

**Session**
${groupLines('session').join('\n')}

**Operator commands**
Chat commands are only about the conversation. For everything else ask the assistant, or use the CLI; a run's controls are also in the Web UI:
${operatorLines.join('\n')}
- \`archon workflow logs <run-id>\` and the rest of \`archon --help\`

### Tips
- You don't need to select a project first — just describe what you want
- The orchestrator knows all your registered projects and available workflows
- For project setup, ask the orchestrator: "How do I add a new project?"`,
  };
}
