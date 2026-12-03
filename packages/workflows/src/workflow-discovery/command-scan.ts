import { readFile } from 'fs/promises';
import { join } from 'path';
import * as archonPaths from '@archon/paths';
import type { DagNode, IncludeDirective, WorkflowDefinition } from '../schemas';
import { isValidCommandName } from '../command-validation';
import { collectFileBackedCommandNames } from '../command-file';
import {
  parsePackagedResourceReference,
  type PackagedResourceReference,
} from '../packaged-workflow';
import type { IncludeCommandContent } from '../compiled-command';
import {
  packagedCommandProblem,
  resolvePackagedCommand,
  type PackagedCommand,
} from '../packaged-command';
import {
  assertCapturedFilesPresent,
  workflowSourceConfigForRoots,
  type WorkflowSourceRoots,
} from '../workflow-source';

/**
 * Command-resolution config that keeps the include safety scan at parity with the
 * runtime/validator command lookup: the configured extra `commandFolder` and the
 * `loadDefaultCommands` opt-out. Threaded from `discoverWorkflowsWithConfig` (which loads
 * `.archon/config.yaml`); direct `discoverWorkflows` callers get the defaults.
 */
export interface CommandScanConfig {
  commandFolder?: string;
  loadDefaultCommands?: boolean;
}

/**
 * Resolve a command name to its file CONTENT, mirroring the runtime/validator search
 * order (repo `.archon/commands/` + configured `commandFolder` → `~/.archon/commands/` →
 * a capture's frozen flat defaults, unless `loadDefaultCommands` is false). Packaged lookups
 * preserve the resource diagnostic. Legacy lookups return null when no candidate resolves
 * and a path-bearing error when an inspection or read fails. The include expander can compile a
 * block's command body while proving its lexical reference boundary.
 */
export async function resolveCommandContentForScan(
  roots: WorkflowSourceRoots,
  commandName: string,
  config: CommandScanConfig
): Promise<IncludeCommandContent> {
  if (!isValidCommandName(commandName)) return null;

  const packaged = parsePackagedResourceReference(commandName);
  if (packaged !== null) {
    return commandContent(await resolvePackagedCommand(roots, packaged, config), packaged);
  }

  const dirs: string[] = [];
  if (roots.project !== null) {
    // Pass the configured folder so a repo with a custom command directory is scanned
    // (not silently skipped → downgraded to WARN). Matches getCommandFolderSearchPaths use
    // in the validator/executor.
    for (const folder of archonPaths.getCommandFolderSearchPaths(config.commandFolder)) {
      dirs.push(join(roots.project, folder));
    }
  }
  dirs.push(roots.globalCommands);

  for (const dir of dirs) {
    const content = await readCommandFromDir(dir, commandName);
    if (content !== undefined) return content;
  }

  // Every bundled command a build ships now is packaged and resolved above. A run captured
  // by an older build may have frozen flat bundled commands and keeps the basename walk
  // over them — unless the repo opted out (loadDefaultCommands: false), matching discovery.
  if (config.loadDefaultCommands === false || roots.kind !== 'captured') return null;
  return (await readCommandFromDir(roots.bundledCommands, commandName)) ?? null;
}

/** The include compiler's view of a packaged command. */
export function commandContent(
  command: PackagedCommand,
  { owner, name }: PackagedResourceReference
): IncludeCommandContent {
  switch (command.kind) {
    case 'found':
      return { kind: 'found', path: `${owner.pack}/${command.packPath}`, content: command.content };
    case 'unreadable':
      return {
        kind: 'read_error',
        path: command.path,
        message: command.message,
        operation: 'read',
        cause: command.cause,
      };
    default:
      return { kind: command.kind, message: packagedCommandProblem(name, command) };
  }
}

/** A command's content from one search directory; `undefined` when the directory lacks it. */
async function readCommandFromDir(
  dir: string,
  commandName: string
): Promise<IncludeCommandContent | undefined> {
  let entries: Awaited<ReturnType<typeof archonPaths.findCommandFiles>>;
  try {
    entries = await archonPaths.findCommandFiles(dir);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return undefined;
    return {
      kind: 'read_error',
      path: dir,
      message: err.message,
      operation: 'inspect',
      cause: error,
    };
  }
  const match = entries.find(e => e.commandName === commandName);
  if (!match) return undefined;
  const commandPath = join(dir, match.relativePath);
  try {
    return {
      kind: 'found',
      path: `${commandName}.md`,
      content: await readFile(commandPath, 'utf-8'),
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return {
      kind: 'read_error',
      path: commandPath,
      message: err.message,
      operation: 'read',
      cause: error,
    };
  }
}

/**
 * Pre-resolve command-file contents for every file-backed command node (including
 * `loop.command` and loop_group bodies) of every workflow in the catalog. The include
 * expander compiles an included block's command bodies from this map, and the flattened
 * graph check reads each remaining command node's body for its output references (#5706).
 */
export async function resolveCatalogCommandContents(
  roots: WorkflowSourceRoots,
  byName: ReadonlyMap<string, WorkflowDefinition>,
  config: CommandScanConfig
): Promise<Map<string, IncludeCommandContent>> {
  const contents = new Map<string, IncludeCommandContent>();
  for (const workflow of byName.values()) {
    for (const commandName of collectFileBackedCommandNames(workflow.nodes)) {
      if (!contents.has(commandName)) {
        contents.set(commandName, await resolveCommandContentForScan(roots, commandName, config));
      }
    }
  }
  return contents;
}

/**
 * Resolve file-backed command bodies for runtime composition from the same frozen
 * source roots discovery used. Static include expansion normally owns this step;
 * composed fan-out reuses it when materializing its load-resolved body per item.
 */
export async function resolveWorkflowCommandContents(
  roots: WorkflowSourceRoots,
  workflows: readonly {
    readonly nodes: readonly (DagNode | IncludeDirective)[];
  }[],
  verifiedFiles: ReadonlySet<string> | undefined
): Promise<Map<string, IncludeCommandContent>> {
  const sourceConfig = workflowSourceConfigForRoots(roots);
  const contents = new Map<string, IncludeCommandContent>();
  for (const workflow of workflows) {
    for (const commandName of collectFileBackedCommandNames(workflow.nodes)) {
      if (contents.has(commandName)) continue;
      contents.set(
        commandName,
        await resolveCommandContentForScan(roots, commandName, {
          commandFolder: sourceConfig.command_folder,
          loadDefaultCommands: sourceConfig.load_default_commands,
        })
      );
    }
  }
  await assertCapturedFilesPresent(verifiedFiles);
  return contents;
}
