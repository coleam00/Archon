import { readFile } from 'fs/promises';
import { join } from 'path';
import * as archonPaths from '@archon/paths';
import {
  parsePackagedResourceReference,
  type PackagedResourceReference,
} from './packaged-workflow';
import { resolvePackagedCommand, type PackagedCommand } from './packaged-command';
import { assertCapturedFilesPresent, capturedSourceReadGuard } from './workflow-source/integrity';
import type { WorkflowSourceRoots } from './workflow-source/roots';

/**
 * What a `command:` name resolves to under a workflow source. `path` is the file as an
 * author knows it (`plan.md`, `triage/plan.md`, `<pack>/<workflow>/commands/plan.md`), the
 * same whether the roots are a live checkout or a run's frozen capture.
 */
export type CommandResolution =
  | { kind: 'found'; path: string; content: string }
  | { kind: 'empty'; path: string }
  | {
      kind: 'unreadable';
      path: string;
      message: string;
      cause: unknown;
      /** `inspect`: a search directory could not be listed; `read`: the matched file. */
      operation: 'inspect' | 'read';
    }
  | { kind: 'not_found'; tried: readonly string[] };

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
    return packagedResolution(packaged, command);
  }

  const folders = archonPaths.getCommandFolderSearchPaths(lookup.commandFolder);
  const { project } = roots;
  const searched: { dir: string; label: string }[] = [
    ...(project === null
      ? []
      : folders.map(folder => ({ dir: join(project, folder), label: folder }))),
    { dir: roots.globalCommands, label: '~/.archon/commands' },
  ];
  // Every bundled command a build ships now is packaged and resolved above. A run captured
  // by an older build may have frozen flat bundled commands; it keeps reading those.
  if (lookup.loadDefaultCommands !== false && roots.kind === 'captured') {
    searched.push({ dir: roots.bundledCommands, label: 'app defaults' });
  }
  for (const { dir } of searched) {
    const command = await readCommandFromDir(dir, commandName, lookup.verifiedFiles);
    if (command !== undefined) return command;
  }
  return { kind: 'not_found', tried: searched.map(({ label }) => label) };
}

/** A packaged lookup's result in the shared shape. */
export function packagedResolution(
  packaged: PackagedResourceReference,
  command: PackagedCommand
): CommandResolution {
  switch (command.kind) {
    case 'found':
      return {
        kind: 'found',
        path: `${packaged.owner.pack}/${command.packPath}`,
        content: command.content,
      };
    case 'empty':
      return { kind: 'empty', path: `${packaged.owner.pack}/${command.packPath}` };
    case 'unreadable':
      return { ...command, cause: command.cause, operation: 'read' };
    case 'not_found':
      return command;
  }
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
    return content.trim() ? { kind: 'found', path, content } : { kind: 'empty', path };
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
