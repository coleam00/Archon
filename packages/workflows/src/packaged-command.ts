import { embeddedPackFiles, packFiles } from './pack-file-source';
import {
  ownCommandPath,
  readEmbeddedPackFile,
  readPackFile,
  sharedCommandPath,
  type PackFile,
} from './pack-files';
import type { PackagedResourceReference } from './packaged-workflow';
import type { WorkflowSourceRoots } from './workflow-source/roots';

/**
 * What a packaged `command:` resolves to. The workflow's own `commands/<name>.md` wins;
 * only when it is absent does the pack's `.shared/commands/<name>.md` answer. An own file
 * that is empty or cannot be read is reported at its path and stops the lookup there.
 */
export type PackagedCommand =
  | { kind: 'found'; path: string; packPath: string; content: string }
  | { kind: 'empty'; path: string }
  | { kind: 'unreadable'; path: string; message: string; cause?: unknown }
  | { kind: 'not_found'; tried: readonly string[] };

/** The precedence rule, in one place for every source: own first, shared only on absence. */
function choose(own: PackFile, shared: PackFile | undefined): PackagedCommand {
  const file = own.kind === 'missing' && shared !== undefined ? shared : own;
  switch (file.kind) {
    case 'found':
      return file.content.trim() ? file : { kind: 'empty', path: file.path };
    case 'unreadable':
      return file;
    case 'missing':
      return { kind: 'not_found', tried: shared ? [own.path, shared.path] : [own.path] };
  }
}

function notFound({ owner, name }: PackagedResourceReference): PackagedCommand {
  return {
    kind: 'not_found',
    tried: [
      `${owner.pack}/${ownCommandPath(owner.workflow, name)}`,
      `${owner.pack}/${sharedCommandPath(name)}`,
    ],
  };
}

/**
 * Resolve a packaged command under `roots`: the one lookup discovery, the include compiler,
 * the executor and the validator share. `loadDefaultCommands: false` turns bundled commands
 * off, as the project config's `defaults.loadDefaultCommands` does.
 */
export async function resolvePackagedCommand(
  roots: WorkflowSourceRoots,
  packaged: PackagedResourceReference,
  options: { loadDefaultCommands?: boolean } = {}
): Promise<PackagedCommand> {
  const { owner, name } = packaged;
  if (owner.source === 'bundled' && options.loadDefaultCommands === false) {
    return notFound(packaged);
  }
  const files = await packFiles(roots, { source: owner.source, key: owner.pack });
  if (files === null) return notFound(packaged);
  const own = await readPackFile(files, ownCommandPath(owner.workflow, name));
  const shared =
    own.kind === 'missing' ? await readPackFile(files, sharedCommandPath(name)) : undefined;
  return choose(own, shared);
}

/** A bundled packaged command from this build's embedded records, synchronously. */
export function resolveEmbeddedPackagedCommand(
  packaged: PackagedResourceReference
): PackagedCommand {
  const files = embeddedPackFiles(packaged.owner.pack);
  const own = readEmbeddedPackFile(files, ownCommandPath(packaged.owner.workflow, packaged.name));
  const shared =
    own.kind === 'missing'
      ? readEmbeddedPackFile(files, sharedCommandPath(packaged.name))
      : undefined;
  return choose(own, shared);
}

export function packagedCommandProblem(
  name: string,
  command: Exclude<PackagedCommand, { kind: 'found' }>
): string {
  switch (command.kind) {
    case 'empty':
      return `Command file is empty: ${command.path}`;
    case 'unreadable':
      return `Packaged command '${name}' cannot be read: ${command.message}`;
    case 'not_found':
      return `Packaged command '${name}' not found (searched: ${command.tried.join(', ')})`;
  }
}
