import { join } from 'path';
import { readFile } from 'fs/promises';
import { getCommandFolderSearchPaths, getHomeCommandsPath, findCommandFiles } from '@archon/paths';
import type { DagNode } from '../schemas';
import { isAgentNode, isLoopNode } from '../schemas';
import { isBinaryBuild } from '../defaults/bundled-defaults';
import { bundlesPackagedResources } from '../defaults/bundle-inventory';
import { isValidCommandName } from '../command-validation';
import { findSimilar } from '../utils/fuzzy-match';
import { parsePackagedResourceReference } from '../packaged-workflow';
import { liveSourceRoots } from '../workflow-source';
import {
  bundledPackagedCommand,
  packagedCommandPaths,
  packagedCommandProblem,
  resolvePackagedCommandFile,
  type PackagedCommandFile,
} from '../packaged-command';
import type { PackagedResourceReference } from '../packaged-workflow';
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
 * Resolve a command name to a file path within a single directory, walking at
 * most 1 subfolder deep. Returns the first `.md` file whose basename matches
 * `commandName`, or `null` if nothing matches.
 *
 * Within a single scope, if two files in different subfolders share a basename
 * (e.g. `triage/review.md` and `team/review.md`), the earlier match by the
 * deterministic walk order wins — duplicates within a scope are a user error.
 */
async function resolveCommandInDir(rootDir: string, commandName: string): Promise<string | null> {
  const entries = await findCommandFiles(rootDir);
  const match = entries.find(e => e.commandName === commandName);
  return match ? join(rootDir, match.relativePath) : null;
}

/**
 * Check if a command file can be resolved via the standard search paths.
 * Returns the resolved path if found, null otherwise.
 *
 * Resolution precedence (first hit wins):
 *   1. Repo-local — `<cwd>/.archon/commands/` and configured folders
 *   2. Home-scoped — `~/.archon/commands/` (personal helpers, reusable across repos)
 *
 * The caller handles packaged references using the packaged resolver.
 */
async function resolveCommand(
  commandName: string,
  cwd: string,
  config?: ValidationConfig
): Promise<string | null> {
  // Each scope is walked 1 subfolder deep by basename — so `triage/review.md`
  // is resolvable as `review`. This matches the workflows/scripts discovery
  // convention and makes the listed commands in `discoverAvailableCommands`
  // actually resolvable.

  // 1. Repo search paths
  const searchPaths = getCommandFolderSearchPaths(config?.commandFolder);
  for (const folder of searchPaths) {
    const resolved = await resolveCommandInDir(join(cwd, folder), commandName);
    if (resolved) return resolved;
  }

  // 2. Home-scoped commands (~/.archon/commands/).
  // ENOENT on the home dir already returns null; only wrap for other errors so a
  // broken home-scope reads as unresolved rather than failing validation.
  try {
    const homeResolved = await resolveCommandInDir(getHomeCommandsPath(), commandName);
    if (homeResolved) return homeResolved;
  } catch (err) {
    getLog().warn({ err, commandName }, 'commands.home_resolve_failed');
  }

  return null;
}

async function resolvePackagedCommand(
  packaged: PackagedResourceReference,
  cwd: string,
  config: ValidationConfig | undefined
): Promise<PackagedCommandFile> {
  const missing = {
    kind: 'not_found',
    tried: packagedCommandPaths(packaged, packaged.owner.pack),
  } as const;
  if (packaged.owner.source === 'bundled') {
    if (config?.loadDefaultCommands === false) return missing;
    if (isBinaryBuild()) return bundledPackagedCommand(packaged);
    if (!(await bundlesPackagedResources(packaged.owner.pack))) return missing;
  }
  return (await resolvePackagedCommandFile(liveSourceRoots(cwd), packaged)) ?? missing;
}

function packagedCommandIssue(
  name: string,
  resolved: PackagedCommandFile
): Pick<ValidationIssue, 'level' | 'message' | 'hint'> | undefined {
  if (resolved.kind === 'found') return undefined;
  return {
    level: 'error',
    message: packagedCommandProblem(name, resolved),
    ...(resolved.kind === 'not_found' ? { hint: `Create ${resolved.tried.join(' or ')}` } : {}),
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

  const packaged = parsePackagedResourceReference(commandName);
  if (packaged !== null) {
    const resolved = await resolvePackagedCommand(
      packaged,
      validation.sourceRoot,
      validation.config
    );
    const issue = packagedCommandIssue(packaged.name, resolved);
    if (issue !== undefined) validation.issues.push({ ...issue, nodeId, field });
    return true;
  }
  const resolved = await resolveCommand(commandName, validation.sourceRoot, validation.config);
  if (!resolved) {
    const similar = findSimilar(commandName, [...validation.availableCommands]);
    const issue: ValidationIssue = {
      level: 'error',
      nodeId,
      field,
      message: `Command '${commandName}' not found`,
      hint: `Create .archon/commands/${commandName}.md or use an existing command name`,
    };
    if (similar.length > 0) {
      issue.hint = `Did you mean: ${similar.map(s => `'${s}'`).join(', ')}? Or create .archon/commands/${commandName}.md`;
      issue.suggestions = similar;
    }
    validation.issues.push(issue);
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

  const packaged = parsePackagedResourceReference(commandName);
  if (packaged !== null) {
    const resolved = await resolvePackagedCommand(packaged, cwd, config);
    const issue = packagedCommandIssue(packaged.name, resolved);
    if (issue !== undefined) issues.push({ ...issue, field: 'file' });
    return { commandName, valid: issues.length === 0, issues };
  }
  const resolved = await resolveCommand(commandName, cwd, config);
  if (!resolved) {
    const availableCommands = await discoverAvailableCommands(cwd, config);
    const similar = findSimilar(commandName, availableCommands);
    const issue: ValidationIssue = {
      level: 'error',
      field: 'file',
      message: `Command '${commandName}' not found`,
      hint: `Create .archon/commands/${commandName}.md`,
    };
    if (similar.length > 0) {
      issue.hint = `Did you mean: ${similar.map(s => `'${s}'`).join(', ')}?`;
      issue.suggestions = similar;
    }
    issues.push(issue);
    return { commandName, valid: false, issues };
  }

  try {
    const content = await readFile(resolved, 'utf-8');
    if (content.trim().length === 0) {
      issues.push({
        level: 'error',
        field: 'content',
        message: `Command file '${commandName}' is empty`,
        hint: `Add prompt content to ${resolved}`,
      });
    }
  } catch (e) {
    const err = e as Error;
    issues.push({
      level: 'error',
      field: 'file',
      message: `Cannot read command file '${commandName}': ${err.message}`,
      hint: 'Check file permissions',
    });
  }

  return {
    commandName,
    valid: issues.filter(i => i.level === 'error').length === 0,
    issues,
  };
}
