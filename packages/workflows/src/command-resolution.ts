import { readFile } from 'fs/promises';
import { join } from 'path';
import * as archonPaths from '@archon/paths';
import { parsePackagedResourceReference } from './packaged-workflow';
import { resolvePackagedCommand } from './packaged-command';
import { commandBody, type CommandResolution } from './command-result';
import { assertCapturedFilesPresent, capturedSourceReadGuard } from './workflow-source/integrity';
import type { LiveWorkflowSourceRoots, WorkflowSourceRoots } from './workflow-source/roots';

export type { CommandResolution } from './command-result';

export interface CommandLookup {
  /** The configured extra command folder of the project. */
  commandFolder?: string;
  /** `false` turns bundled commands off, as `defaults.loadDefaultCommands` does. */
  loadDefaultCommands?: boolean;
  /** A run's verified capture: a verified file that cannot be read fails the lookup. */
  verifiedFiles?: ReadonlySet<string>;
}

/**
 * The one lookup of a command file and its body, shared by the loader, include
 * expansion, `archon validate` and the run, so they accept and refuse the same command
 * with the same words. Flat names search the project's command folders, then
 * `~/.archon/commands/`, then (for a capture taken by an older build) its frozen flat
 * defaults; the first directory holding the name decides. Callers check the name with
 * `isValidCommandName` first.
 */
export async function resolveCommand(
  roots: WorkflowSourceRoots,
  commandName: string,
  lookup: CommandLookup = {}
): Promise<CommandResolution> {
  const packaged = parsePackagedResourceReference(commandName);
  if (packaged !== null) {
    const command = await resolvePackagedCommand(roots, packaged, lookup);
    // A verified captured file that vanished reads as absent; this refuses the run instead.
    await assertCapturedFilesPresent(lookup.verifiedFiles);
    return command;
  }

  const searched = commandSearchPath(roots, lookup);
  for (const { dir } of searched) {
    const command = await readCommandFromDir(dir, commandName, lookup.verifiedFiles);
    if (command !== undefined) return command;
  }
  return { kind: 'not_found', tried: searched.map(({ label }) => label) };
}

/** One folder that holds flat commands. */
interface CommandFolder {
  dir: string;
  /** The folder as an operator knows it, such as `.archon/commands`. */
  label: string;
  scope: 'project' | 'global' | 'bundled';
}

/** The folders searched for a flat command, in order; the first one holding a name decides. */
function commandSearchPath(roots: WorkflowSourceRoots, lookup: CommandLookup): CommandFolder[] {
  const folders = archonPaths.getCommandFolderSearchPaths(lookup.commandFolder);
  const { project } = roots;
  const searched: CommandFolder[] =
    project === null
      ? []
      : folders.map(folder => ({ dir: join(project, folder), label: folder, scope: 'project' }));
  searched.push({ dir: roots.globalCommands, label: '~/.archon/commands', scope: 'global' });
  // Every bundled command a build ships now is packaged. A run captured by an older build may
  // have frozen flat bundled commands; it keeps reading those.
  if (lookup.loadDefaultCommands !== false && roots.kind === 'captured') {
    searched.push({ dir: roots.bundledCommands, label: 'app defaults', scope: 'bundled' });
  }
  return searched;
}

export interface CommandListing {
  /** Each command's name and its file, under its folder's label. */
  commands: { name: string; path: string }[];
  /** The folder that could not be read; no folder after it was looked at. */
  unreadable?: { folder: string; scope: CommandFolder['scope']; cause: unknown };
}

/**
 * The flat commands `resolveCommand` finds under live roots. It stops at the first folder it
 * cannot read, because `resolveCommand` does: a run refuses every name that only a later
 * folder holds. A packaged command belongs to its workflow and is not listed.
 */
export async function listCommands(
  roots: LiveWorkflowSourceRoots,
  lookup: Pick<CommandLookup, 'commandFolder'> = {}
): Promise<CommandListing> {
  const paths = new Map<string, string>();
  const listing = (): CommandListing['commands'] =>
    [...paths].map(([name, path]) => ({ name, path }));
  for (const { dir, label, scope } of commandSearchPath(roots, lookup)) {
    try {
      for (const { commandName, relativePath } of await archonPaths.findCommandFiles(dir)) {
        if (!paths.has(commandName)) paths.set(commandName, join(label, relativePath));
      }
    } catch (cause) {
      return { commands: listing(), unreadable: { folder: label, scope, cause } };
    }
  }
  return { commands: listing() };
}

/** A command from one search directory; `undefined` when the directory lacks it. */
async function readCommandFromDir(
  dir: string,
  commandName: string,
  verifiedFiles: ReadonlySet<string> | undefined
): Promise<CommandResolution | undefined> {
  let entries: Awaited<ReturnType<typeof archonPaths.findCommandFiles>>;
  try {
    entries = await archonPaths.findCommandFiles(dir, capturedSourceReadGuard(verifiedFiles));
  } catch (error) {
    return unreadable(dir, error, 'inspect');
  }
  // A verified captured file that vanished reads as absent; this refuses the run instead.
  await assertCapturedFilesPresent(verifiedFiles);
  const match = entries.find(entry => entry.commandName === commandName);
  if (!match) return undefined;
  const path = match.relativePath;
  const filePath = join(dir, path);
  try {
    const content = await readFile(filePath, 'utf-8');
    return commandBody(path, content);
  } catch (error) {
    return unreadable(filePath, error, 'read');
  }
}

function unreadable(
  path: string,
  cause: unknown,
  operation: 'inspect' | 'read'
): Extract<CommandResolution, { kind: 'unreadable' }> {
  const message = cause instanceof Error ? cause.message : String(cause);
  return { kind: 'unreadable', path, message, cause, operation };
}

/** The one message for a command that did not resolve to a body. */
export function commandProblem(
  commandName: string,
  command: Exclude<CommandResolution, { kind: 'found' }>
): string {
  const name = parsePackagedResourceReference(commandName)?.name ?? commandName;
  switch (command.kind) {
    case 'empty':
      return `Command file is empty: ${command.path}`;
    case 'unreadable':
      return `Command '${name}' cannot be read at ${command.path}: ${command.message}`;
    case 'not_found':
      return `Command '${name}' not found (searched: ${command.tried.join(', ')})`;
  }
}
