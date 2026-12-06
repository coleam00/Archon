import { join } from 'path';
import { getCommandFolderSearchPaths, getHomeCommandsPath, findCommandFiles } from '@archon/paths';
import type { DagNode } from '../schemas';
import { isAgentNode, isLoopNode } from '../schemas';
import { isValidCommandName } from '../command-validation';
import { findSimilar } from '../utils/fuzzy-match';
import { parsePackagedResourceReference } from '../packaged-workflow';
import { liveSourceRoots } from '../workflow-source';
import { commandProblem, resolveCommand, type CommandResolution } from '../command-resolution';
import type { ResourceValidation } from './context';
import type { CommandValidationResult, ValidationConfig, ValidationIssue } from './types';
import { getLog } from './log';

/**
 * Discover all available flat command names from the project and home search paths.
 * Returns deduplicated, sorted list of command names.
 */
export async function discoverAvailableCommands(
  cwd: string,
  config?: ValidationConfig
): Promise<string[]> {
  const names = new Set<string>();

  // Each scope is walked 1 subfolder deep (matches the workflows/scripts
  // discovery convention — supports `defaults/` grouping, rejects deeper nesting).

  // 1. Repo search paths
  const searchPaths = getCommandFolderSearchPaths(config?.commandFolder);
  for (const folder of searchPaths) {
    const dirPath = join(cwd, folder);
    const files = await findCommandFiles(dirPath);
    for (const { commandName } of files) {
      names.add(commandName);
    }
  }

  // 2. Home-scoped commands (~/.archon/commands/) — personal helpers reusable across repos.
  // ENOENT already returns []; we only catch other errors (EACCES/EPERM/EIO) so a broken
  // home-scope doesn't take down repo discovery.
  const homePath = getHomeCommandsPath();
  try {
    const homeCommands = await findCommandFiles(homePath);
    for (const { commandName } of homeCommands) {
      names.add(commandName);
    }
  } catch (err) {
    getLog().warn({ err, path: homePath }, 'commands.home_discovery_failed');
  }

  return [...names].sort();
}

/**
 * The issue for a command that does not resolve to a body, or undefined when it does.
 * Resolution and wording are the loader's and the run's (`resolveCommand`); a missing
 * flat command gets the names it is close to.
 */
async function commandIssue(
  commandName: string,
  cwd: string,
  config: ValidationConfig | undefined,
  availableCommands: () => Promise<readonly string[]>
): Promise<(Omit<ValidationIssue, 'field'> & { kind: CommandResolution['kind'] }) | undefined> {
  const resolved = await resolveCommand(liveSourceRoots(cwd), commandName, {
    commandFolder: config?.commandFolder,
    loadDefaultCommands: config?.loadDefaultCommands,
  });
  if (resolved.kind === 'found') return undefined;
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
  const similar = findSimilar(commandName, [...(await availableCommands())]);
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
    validation.sourceRoot,
    validation.config,
    async () => [...validation.availableCommands]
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
  cwd: string,
  config?: ValidationConfig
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

  const issue = await commandIssue(commandName, cwd, config, () =>
    discoverAvailableCommands(cwd, config)
  );
  if (issue !== undefined) {
    const { kind, ...reported } = issue;
    issues.push({ ...reported, field: kind === 'empty' ? 'content' : 'file' });
  }

  return {
    commandName,
    valid: issues.filter(i => i.level === 'error').length === 0,
    issues,
  };
}
