import { providerRegistry } from '@archon/providers';
import { getArchonWorkspacesPath } from '@archon/paths';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import {
  findWorkflowLoadError,
  type WorkflowWithSource,
  type WorkflowLoadError,
} from '@archon/workflows/schemas/workflow';
import { spellWorkflowChatCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import type { WorkflowOperations } from '../../operations/workflow-operations';
import { loadConfig } from '../../config/config-loader';
import * as codebaseDb from '../../db/codebases';
import type { CommandResult, Conversation } from '../../types';
import { getLog } from './log';
import { REMOVED_WORKFLOW_SUBCOMMANDS, findRemoved, removedCommandReply } from './removed';
import { resolveWorkflowSourceRoot } from '../../utils/workflow-source-root';

/** One `/workflow <subcommand>` invocation: its arguments and who sent it from where. */
interface WorkflowCommand {
  operations: WorkflowOperations;
  conversation: Conversation;
  /** The words after `/workflow`; `args[0]` is the subcommand. */
  args: string[];
  surface: WorkflowCommandSurface;
}

/** One `/workflow` subcommand: how it is spelled, what it does, and who runs it. */
export interface WorkflowSubcommand {
  /** The verb after `/workflow`, e.g. `run`. */
  readonly name: string;
  /** Other verbs dispatched to the same handler. */
  readonly aliases?: readonly string[];
  /** The arguments after the verb, e.g. `<name> [message]`; absent when it takes none. */
  readonly args?: string;
  readonly summary: string;
  /** Receives its own entry, so its usage reply reads the same `args`. */
  readonly handler: (
    input: WorkflowCommand,
    subcommand: WorkflowSubcommand
  ) => Promise<CommandResult> | CommandResult;
}

/**
 * The `/workflow` subcommands. Dispatch, the usage reply, each verb's own usage
 * reply and `/help` all read this table, so a verb added here is routed and
 * advertised at once. They read and start workflows and manage this
 * conversation's workflow sessions; a verb that operates a run belongs to the
 * CLI (see `./removed`).
 */
export const WORKFLOW_SUBCOMMANDS: readonly WorkflowSubcommand[] = [
  {
    name: 'list',
    aliases: ['ls'],
    summary: 'Show available workflows',
    handler: ({ conversation }) => listWorkflows(conversation),
  },
  {
    name: 'reload',
    summary: 'Reload workflow definitions',
    handler: ({ conversation }) => reloadWorkflows(conversation),
  },
  {
    name: 'reset-sessions',
    args: '<workflow-name> [<node-id>]',
    summary: 'Clear persisted AI session memory for this conversation',
    handler: resetWorkflowSessions,
  },
  {
    name: 'run',
    args: '<name> [message]',
    summary: 'Run a workflow directly',
    handler: runWorkflow,
  },
];

/** A subcommand's verb with its arguments, e.g. `run <name> [message]`. */
export function usageOf(subcommand: WorkflowSubcommand, verb = subcommand.name): string {
  return subcommand.args ? `${verb} ${subcommand.args}` : verb;
}

/** The one-line usage reply for a subcommand typed without its required arguments. */
function usageLine(surface: WorkflowCommandSurface, subcommand: WorkflowSubcommand): string {
  return `Usage: ${spellWorkflowChatCommand(surface, usageOf(subcommand))}`;
}

/**
 * The top-level chat command these subcommands belong to. A surface may spell it
 * its own way (Slack's `/archon-workflow`), through `spellWorkflowChatCommand`.
 */
export const WORKFLOW_COMMAND = 'workflow';

/** Every way an operator on `surface` can type a subcommand: its usage, then each alias. */
export function spellingsOf(
  surface: WorkflowCommandSurface,
  subcommand: WorkflowSubcommand
): string[] {
  return [subcommand.name, ...(subcommand.aliases ?? [])].map(verb =>
    spellWorkflowChatCommand(surface, usageOf(subcommand, verb))
  );
}

export async function handleWorkflowCommand(
  operations: WorkflowOperations,
  conversation: Conversation,
  args: string[],
  surface: WorkflowCommandSurface
): Promise<CommandResult> {
  const input: WorkflowCommand = { operations, conversation, args, surface };
  const verb = args[0];
  const subcommand = WORKFLOW_SUBCOMMANDS.find(
    s => s.name === verb || (verb !== undefined && s.aliases?.includes(verb))
  );
  if (subcommand) return subcommand.handler(input, subcommand);
  const removed = findRemoved(REMOVED_WORKFLOW_SUBCOMMANDS, verb);
  return removed
    ? removedCommandReply(spellWorkflowChatCommand(surface, removed.name), removed)
    : workflowUsage(input);
}

async function listWorkflows(conversation: Conversation): Promise<CommandResult> {
  const workflowCwd = await resolveWorkflowCwd(conversation);
  let workflowEntries: readonly WorkflowWithSource[];
  let errors: readonly WorkflowLoadError[];
  try {
    const result = await discoverWorkflowsWithConfig(workflowCwd, loadConfig, providerRegistry);
    workflowEntries = result.workflows;
    errors = result.errors;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_list_failed');
    return {
      success: false,
      message: `Failed to load workflows: ${err.message}`,
    };
  }

  if (workflowEntries.length === 0 && errors.length === 0) {
    return {
      success: true,
      message: 'No workflows found.\n\nCreate workflows in `.archon/workflows/` as YAML files.',
    };
  }

  let msg = '';

  if (workflowEntries.length > 0) {
    msg += 'Available Workflows:\n\n';
    for (const { workflow: w, parseWarnings } of workflowEntries) {
      const modeInfo = `DAG: ${String(w.nodes.length)} nodes`;
      msg += `**\`${w.name}\`**\n  ${w.description}\n  ${modeInfo}\n`;
      // Keys the engine silently drops (#2213). Rendered inline with the
      // workflow rather than in a trailer so the author sees which of their
      // workflows is affected without cross-referencing.
      for (const warning of parseWarnings ?? []) {
        msg += `  ⚠️ ${warning}\n`;
      }
      msg += '\n';
    }
  }

  if (errors.length > 0) {
    const displayErrors = errors.slice(0, 10);
    msg += `\n---\n\n**${String(errors.length)} workflow(s) failed to load:**\n\n`;
    for (const e of displayErrors) {
      msg += `- \`${e.filename}\`: ${e.error}\n`;
    }
    if (errors.length > 10) {
      msg += `\n...and ${String(errors.length - 10)} more\n`;
    }
  }

  return { success: true, message: msg };
}

async function reloadWorkflows(conversation: Conversation): Promise<CommandResult> {
  const workflowCwd = await resolveWorkflowCwd(conversation);
  try {
    const { workflows: reloadedWorkflows, errors: reloadErrors } =
      await discoverWorkflowsWithConfig(workflowCwd, loadConfig, providerRegistry);
    let msg = `Discovered ${String(reloadedWorkflows.length)} workflow(s).`;
    if (reloadErrors.length > 0) {
      msg += `\n\n**${String(reloadErrors.length)} failed to load:**\n`;
      for (const e of reloadErrors) {
        msg += `- \`${e.filename}\`: ${e.error}\n`;
      }
    }
    return { success: true, message: msg };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_reload_failed');
    return {
      success: false,
      message: `Failed to reload workflows: ${err.message}`,
    };
  }
}

function runWorkflow(
  input: WorkflowCommand,
  subcommand: WorkflowSubcommand
): Promise<CommandResult> | CommandResult {
  const { conversation, args, surface } = input;
  // Directly invoke a workflow by name (bypasses AI router)
  const workflowName = args[1];
  const restArgs = args.slice(2);
  const force = restArgs.includes('--force');
  const workflowArgs = restArgs.filter(arg => arg !== '--force').join(' ');

  if (!workflowName) {
    return {
      success: false,
      message: `${usageLine(surface, subcommand)}\n\nUse ${spellWorkflowChatCommand(surface, 'list')} to see available workflows.`,
    };
  }

  return startWorkflow(conversation, workflowName, workflowArgs, force, surface);
}

async function resetWorkflowSessions(
  input: WorkflowCommand,
  subcommand: WorkflowSubcommand
): Promise<CommandResult> {
  const { operations, conversation, args, surface } = input;
  const workflowName = args[1];
  const nodeId = args[2];
  if (!workflowName) {
    return {
      success: false,
      message: `${usageLine(surface, subcommand)}\n\nClears persisted AI session memory for this workflow in this conversation.`,
    };
  }
  try {
    const { deleted } = await operations.resetWorkflowNodeSessions({
      workflow_name: workflowName,
      scope_key: conversation.id,
      node_id: nodeId,
    });
    const nodeSuffix = nodeId ? ` node \`${nodeId}\` of` : '';
    return {
      success: true,
      message: `Cleared ${deleted} persisted session(s) for${nodeSuffix} workflow \`${workflowName}\` in this conversation.`,
    };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowName, nodeId }, 'cmd.workflow_reset_sessions_failed');
    return {
      success: false,
      message: `Failed to reset workflow sessions: ${err.message}`,
    };
  }
}

function workflowUsage(input: WorkflowCommand): CommandResult {
  return {
    success: false,
    message: [
      'Usage:',
      ...WORKFLOW_SUBCOMMANDS.map(
        s => `  ${spellingsOf(input.surface, s).join(' or ')} - ${s.summary}`
      ),
    ].join('\n'),
  };
}

/** The part of a conversation that decides where its workflows are discovered. */
type WorkflowScope = Pick<Conversation, 'codebase_id' | 'cwd'>;

/** Workflow commands work with or without a project context. */
async function resolveWorkflowCwd(conversation: WorkflowScope): Promise<string> {
  const codebase = conversation.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  const cwd = codebase ? (conversation.cwd ?? codebase.default_cwd) : getArchonWorkspacesPath();
  return (await resolveWorkflowSourceRoot(cwd)) ?? cwd;
}

/**
 * Resolve a workflow by name and return the request that starts it with `workflowArgs`
 * as its message. Chat reaches this through `/workflow run`; the run route calls it
 * directly so the message is never tokenized as a command.
 */
export async function startWorkflow(
  conversation: WorkflowScope,
  workflowName: string,
  workflowArgs: string,
  force: boolean,
  surface: WorkflowCommandSurface
): Promise<CommandResult> {
  const cmd = (command: string): string => spellWorkflowChatCommand(surface, command);
  const workflowCwd = await resolveWorkflowCwd(conversation);

  getLog().debug(
    { workflowName, args: workflowArgs, cwd: workflowCwd },
    'cmd.workflow_run_invoked'
  );

  // Discover workflows with error handling
  let workflowEntries: readonly WorkflowWithSource[];
  let loadErrors: readonly WorkflowLoadError[];
  try {
    const result = await discoverWorkflowsWithConfig(workflowCwd, loadConfig, providerRegistry);
    workflowEntries = result.workflows;
    loadErrors = result.errors;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_discovery_failed');
    return {
      success: false,
      message: `Failed to load workflows: ${err.message}`,
    };
  }

  const workflows = workflowEntries.map(ws => ws.workflow);
  getLog().debug(
    {
      count: workflows.length,
      names: workflows.map(w => w.name),
      searchingFor: workflowName,
    },
    'cmd.workflows_discovered'
  );

  const workflow = resolveWorkflowName(workflowName, workflows);

  if (!workflow) {
    // Check if the requested workflow had a load error
    const loadError = findWorkflowLoadError(loadErrors, workflowName);
    if (loadError) {
      return {
        success: false,
        message: `Workflow \`${workflowName}\` failed to load: ${loadError.error}\n\nFix the YAML file and try again.`,
      };
    }
    getLog().warn(
      { requested: workflowName, available: workflows.map(w => w.name) },
      'cmd.workflow_not_found'
    );
    return {
      success: false,
      message: `Workflow \`${workflowName}\` not found.${
        workflows.length
          ? `\n\nDid you mean:\n${suggestWorkflowNames(workflowName, workflows)
              .map(name => `  - ${name}`)
              .join('\n')}`
          : ''
      }\n\nUse ${cmd('list')} to see available workflows.`,
    };
  }

  getLog().info({ workflow: workflow.name, args: workflowArgs }, 'cmd.workflow_starting');

  // Recover the discovery entry the `.map()` above dropped, so the keys the
  // engine ignores reach the conversation when the run STARTS — not only
  // when the author happens to browse `/workflow list` (#2213).
  const resolvedEntry = workflowEntries.find(ws => ws.workflow === workflow);

  // Return special result that triggers workflow execution in orchestrator
  return {
    success: true,
    message: `Starting workflow: \`${workflow.name}\``,
    workflow: {
      kind: 'start',
      definition: workflow,
      args: workflowArgs,
      force: force ? true : undefined,
      ...(resolvedEntry?.parseWarnings && resolvedEntry.parseWarnings.length > 0
        ? { parseWarnings: resolvedEntry.parseWarnings }
        : {}),
    },
  };
}
