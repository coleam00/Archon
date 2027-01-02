import { tellOperator } from '@archon/paths/operator-warning';
import { getHomeCommandsPath } from '@archon/paths';
import type { DagNode } from '../schemas';
import { isAgentNode, isLoopNode } from '../schemas';
import { isValidCommandName } from '../command-validation';
import { findSimilar } from '../utils/fuzzy-match';
import { parsePackagedResourceReference } from '../packaged-workflow';
import type { LiveWorkflowSourceRoots } from '../workflow-source';
import {
  commandProblem,
  listCommands,
  resolveCommand,
  type CommandResolution,
} from '../command-resolution';
import { retiredVariableProblem } from '../workflow-variables';
import type { ResourceValidation } from './context';
import type { CommandValidationResult, ValidationIssue } from './types';
import { getLog } from './log';

/**
 * Discover all available flat command names from the project and home search paths.
 * Returns deduplicated, sorted list of command names.
 */
export async function discoverAvailableCommands(roots: LiveWorkflowSourceRoots): Promise<string[]> {
  const { commands, unreadable } = await listCommands(roots);
  if (unreadable !== undefined) {
    // A broken home folder must not take down the project's own commands.
    if (unreadable.scope === 'project') throw unreadable.cause;
    getLog().warn(
      { err: unreadable.cause, path: getHomeCommandsPath() },
      'commands.home_discovery_failed'
    );
    tellOperator(
      `The commands in ${getHomeCommandsPath()} could not be listed: ${(unreadable.cause as Error).message}`
    );
  }
  return commands.map(({ name }) => name).sort();
}

/**
 * The issue for a command that does not resolve to a body, or whose body names a retired
 * variable (the loader refuses every workflow that runs it), or undefined when it is usable.
 * Resolution and wording are the loader's and the run's (`resolveCommand`); a missing
 * flat command gets the names it is close to.
 */
async function commandIssue(
  commandName: string,
  roots: LiveWorkflowSourceRoots,
  availableCommands: () => Promise<readonly string[]>
): Promise<(Omit<ValidationIssue, 'field'> & { kind: CommandResolution['kind'] }) | undefined> {
  const resolved = await resolveCommand(roots, commandName);
  if (resolved.kind === 'found') {
    const problem = retiredVariableProblem(resolved.content);
    return problem === undefined
      ? undefined
      : { kind: resolved.kind, level: 'error', message: `Command '${commandName}' ${problem}` };
  }
  const packaged = parsePackagedResourceReference(commandName) !== null;
  if (resolved.kind === 'empty') {
    return {
      kind: resolved.kind,
      level: 'error',
      message: commandProblem(commandName, resolved),
      hint: `Add a prompt to ${resolved.path}`,
    };
  }
  if (resolved.kind !== 'not_found' || packaged) {
    return {
      kind: resolved.kind,
      level: 'error',
      message: commandProblem(commandName, resolved),
      ...(resolved.kind === 'not_found' ? { hint: `Create ${resolved.tried.join(' or ')}` } : {}),
    };
  }
  const similar = findSimilar(commandName, await availableCommands());
  return {
    kind: resolved.kind,
    level: 'error',
    message: `Command '${commandName}' not found`,
    hint:
      similar.length > 0
        ? `Did you mean: ${similar.map(s => `'${s}'`).join(', ')}? Or create .archon/commands/${commandName}.md`
        : `Create .archon/commands/${commandName}.md or use an existing command name`,
    ...(similar.length > 0 ? { suggestions: similar } : {}),
  };
}

/**
 * Command nodes and `loop.command` resolve to a command file. Returns false when the
 * node's command name is invalid; the node's remaining checks are then skipped.
 */
export async function validateCommandReferences(
  validation: ResourceValidation,
  node: DagNode
): Promise<boolean> {
  if (isAgentNode(node) && node.source.kind === 'command') {
    return validateCommandReference(validation, node.id, 'command', node.source.name);
  }
  if (isLoopNode(node) && node.loop.command !== undefined) {
    await validateCommandReference(validation, node.id, 'loop.command', node.loop.command);
  }
  return true;
}

/** Report an invalid or unresolvable command name; returns whether the name is valid. */
async function validateCommandReference(
  validation: ResourceValidation,
  nodeId: string,
  field: 'command' | 'loop.command',
  commandName: string
): Promise<boolean> {
  if (!isValidCommandName(commandName)) {
    validation.issues.push({
      level: 'error',
      nodeId,
      field,
      message: `Invalid command name '${commandName}' — must not contain '/', '\\', '..', or start with '.'`,
      hint: 'Use a simple name like "my-command" (without path separators or the .md extension)',
    });
    return false;
  }

  const issue = await commandIssue(
    commandName,
    validation.sourceRoots,
    async () => validation.availableCommands
  );
  if (issue !== undefined) {
    const { kind: _kind, ...reported } = issue;
    validation.issues.push({ ...reported, nodeId, field });
  }
  return true;
}

/**
 * Validate a single command file: exists, non-empty, valid name.
 */
export async function validateCommand(
  commandName: string,
  roots: LiveWorkflowSourceRoots
): Promise<CommandValidationResult> {
  const issues: ValidationIssue[] = [];

  if (!isValidCommandName(commandName)) {
    issues.push({
      level: 'error',
      field: 'name',
      message: `Invalid command name '${commandName}' — must not contain '/', '\\', '..', or start with '.'`,
      hint: 'Use a simple name like "my-command" (without path separators)',
    });
    return { commandName, valid: false, issues };
  }

  const issue = await commandIssue(commandName, roots, () => discoverAvailableCommands(roots));
  if (issue !== undefined) {
    const { kind, ...reported } = issue;
    issues.push({ ...reported, field: kind === 'empty' || kind === 'found' ? 'content' : 'file' });
  }

  return {
    commandName,
    valid: issues.filter(i => i.level === 'error').length === 0,
    issues,
  };
}
