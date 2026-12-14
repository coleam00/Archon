import { commandBody, type CommandResolution } from './command-result';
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
 * A packaged `command:` resolves from the workflow's own `commands/<name>.md`; only when it
 * is absent does the pack's `.shared/commands/<name>.md` answer. An own file that is empty
 * or cannot be read is reported at its path and stops the lookup there.
 */
function choose(pack: string, own: PackFile, shared: PackFile | undefined): CommandResolution {
  const file = own.kind === 'missing' && shared !== undefined ? shared : own;
  switch (file.kind) {
    case 'found':
      return commandBody(`${pack}/${file.packPath}`, file.content);
    case 'unreadable':
      return { ...file, cause: file.cause, operation: 'read' };
    case 'missing':
      return { kind: 'not_found', tried: shared ? [own.path, shared.path] : [own.path] };
  }
}

function notFound({ owner, name }: PackagedResourceReference): CommandResolution {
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
): Promise<CommandResolution> {
  const { owner, name } = packaged;
  if (owner.source === 'bundled' && options.loadDefaultCommands === false) {
    return notFound(packaged);
  }
  const files = await packFiles(roots, { source: owner.source, key: owner.pack });
  if (files === null) return notFound(packaged);
  const own = await readPackFile(files, ownCommandPath(owner.workflow, name));
  const shared =
    own.kind === 'missing' ? await readPackFile(files, sharedCommandPath(name)) : undefined;
  return choose(owner.pack, own, shared);
}

/** A bundled packaged command from this build's embedded records, synchronously. */
export function resolveEmbeddedPackagedCommand(
  packaged: PackagedResourceReference
): CommandResolution {
  const files = embeddedPackFiles(packaged.owner.pack);
  const own = readEmbeddedPackFile(files, ownCommandPath(packaged.owner.workflow, packaged.name));
  const shared =
    own.kind === 'missing'
      ? readEmbeddedPackFile(files, sharedCommandPath(packaged.name))
      : undefined;
  return choose(packaged.owner.pack, own, shared);
}
