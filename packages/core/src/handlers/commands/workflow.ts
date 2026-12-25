import { basename, isAbsolute } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { DuplicateScriptNameError } from '@archon/workflows/script-discovery';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import {
  findWorkflowLoadError,
  type WorkflowWithSource,
  type WorkflowLoadError,
} from '@archon/workflows/schemas/workflow';
import { spellWorkflowChatCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import { loadConfig } from '../../config/config-loader';
import * as codebaseDb from '../../db/codebases';
import type { CommandReply, CommandResult, Conversation } from '../../types';
import { getLog } from './log';
import { REMOVED_WORKFLOW_SUBCOMMANDS, findRemoved, removedCommandReply } from './removed';
import { failureReply, publicFailureLine } from '../../utils/public-message';
import { resolveWorkflowSourceRoot } from '../../utils/workflow-source-root';

/** One `/workflow <subcommand>` invocation: its arguments and who sent it from where. */
interface WorkflowCommand {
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
 * advertised at once. They read and start workflows; a verb that performs an
 * operator operation belongs to the operator table, which chat reaches through
 * its tools (see `./removed`).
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

function publicLoadErrorLabel(error: WorkflowLoadError): string {
  return isAbsolute(error.filename)
    ? (error.workflowName ?? basename(error.filename))
    : error.filename;
}

function publicLoadErrorText(error: WorkflowLoadError): string {
  return error.publicError ?? publicFailureLine('Could not load this workflow.');
}

function hasDuplicateScriptCause(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (current instanceof DuplicateScriptNameError) return true;
    seen.add(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

function loadErrorAdvice(error: WorkflowLoadError): string {
  if (hasDuplicateScriptCause(error.cause)) {
    return 'Rename or remove one of the duplicate script files and try again.';
  }
  if (error.errorType === 'read_error') {
    return 'Fix the problem and try again.';
  }
  return 'Fix the YAML file and try again.';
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
  conversation: Conversation,
  args: string[],
  surface: WorkflowCommandSurface
): Promise<CommandResult> {
  const input: WorkflowCommand = { conversation, args, surface };
  const verb = args[0];
  const subcommand = WORKFLOW_SUBCOMMANDS.find(
    s => s.name === verb || (verb !== undefined && s.aliases?.includes(verb))
  );
  if (subcommand) return subcommand.handler(input, subcommand);
  const removed = findRemoved(REMOVED_WORKFLOW_SUBCOMMANDS, verb);
  return removed
    ? removedCommandReply(spellWorkflowChatCommand(surface, removed.name), removed, conversation.id)
    : workflowUsage(input);
}

async function listWorkflows(conversation: Conversation): Promise<CommandReply> {
  const workflowCwd = await resolveWorkflowCwd(conversation);
  let workflowEntries: readonly WorkflowWithSource[];
  let errors: readonly WorkflowLoadError[];
  try {
    const result = await discoverWorkflowsWithConfig(workflowCwd, loadConfig);
    workflowEntries = result.workflows;
    errors = result.errors;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_list_failed');
    return { success: false, ...failureReply(err, 'Failed to load workflows') };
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
    getLog().warn(
      {
        cwd: workflowCwd,
        errors: errors.map(e => ({ filename: e.filename, error: e.error })),
      },
      'cmd.workflow_list_load_errors'
    );
    const displayErrors = errors.slice(0, 10);
    const header = `\n---\n\n**${String(errors.length)} workflow(s) failed to load:**\n\n`;
    const suffix = errors.length > 10 ? `\n...and ${String(errors.length - 10)} more\n` : '';
    const fullErrors = displayErrors.map(e => `- \`${e.filename}\`: ${e.error}\n`).join('');
    const publicErrors = displayErrors
      .map(e => `- \`${publicLoadErrorLabel(e)}\`: ${publicLoadErrorText(e)}\n`)
      .join('');
    return {
      success: true,
      message: msg + header + fullErrors + suffix,
      publicMessage: msg + header + publicErrors + suffix,
    };
  }

  return { success: true, message: msg };
}

async function reloadWorkflows(conversation: Conversation): Promise<CommandReply> {
  const workflowCwd = await resolveWorkflowCwd(conversation);
  try {
    const { workflows: reloadedWorkflows, errors: reloadErrors } =
      await discoverWorkflowsWithConfig(workflowCwd, loadConfig);
    const msg = `Discovered ${String(reloadedWorkflows.length)} workflow(s).`;
    if (reloadErrors.length > 0) {
      getLog().warn(
        {
          cwd: workflowCwd,
          errors: reloadErrors.map(e => ({ filename: e.filename, error: e.error })),
        },
        'cmd.workflow_reload_load_errors'
      );
      const header = `\n\n**${String(reloadErrors.length)} failed to load:**\n`;
      const fullErrors = reloadErrors.map(e => `- \`${e.filename}\`: ${e.error}\n`).join('');
      const publicErrors = reloadErrors
        .map(e => `- \`${publicLoadErrorLabel(e)}\`: ${publicLoadErrorText(e)}\n`)
        .join('');
      return {
        success: true,
        message: msg + header + fullErrors,
        publicMessage: msg + header + publicErrors,
      };
    }
    return { success: true, message: msg };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_reload_failed');
    return { success: false, ...failureReply(err, 'Failed to reload workflows') };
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

function workflowUsage(input: WorkflowCommand): CommandReply {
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
 * as its message. Chat reaches this through `/workflow run`.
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
    const result = await discoverWorkflowsWithConfig(workflowCwd, loadConfig);
    workflowEntries = result.workflows;
    loadErrors = result.errors;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd: workflowCwd }, 'cmd.workflow_discovery_failed');
    return { success: false, ...failureReply(err, 'Failed to load workflows') };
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
      getLog().warn(
        {
          workflowName,
          filename: loadError.filename,
          error: loadError.error,
          cwd: workflowCwd,
        },
        'cmd.workflow_run_load_error'
      );
      const advice = loadErrorAdvice(loadError);
      const label = publicLoadErrorLabel(loadError);
      return {
        success: false,
        message: `Workflow \`${workflowName}\` failed to load: ${loadError.error}\n\n${advice}`,
        publicMessage: `Workflow \`${workflowName}\` (\`${label}\`) failed to load: ${publicLoadErrorText(loadError)}\n\n${advice}`,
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

  // The orchestrator starts it; the table's answer is what the conversation hears.
  return {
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
