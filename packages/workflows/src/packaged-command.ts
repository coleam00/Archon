import { readFile } from 'fs/promises';
import { join, relative, sep } from 'path';
import { BUNDLED_COMMANDS, BUNDLED_SCRIPT_PACKS } from './defaults/bundled-defaults';
import {
  formatPackagedResourceReference,
  PACK_SHARED_COMMANDS_PATH,
  type PackagedResourceReference,
} from './packaged-workflow';
import { packDirectory, type WorkflowSourceRoots } from './workflow-source';

export type PackagedCommandFile =
  | { kind: 'found'; path: string; packRelativePath: string; content: string }
  | { kind: 'empty'; path: string }
  | { kind: 'unreadable'; path: string; cause: NodeJS.ErrnoException }
  | { kind: 'not_found'; tried: readonly [own: string, shared: string] };

function classify(pack: string, path: string, content: string): PackagedCommandFile {
  if (!content.trim()) return { kind: 'empty', path };
  const packRelativePath = relative(pack, path).split(sep).join('/');
  return { kind: 'found', path, packRelativePath, content };
}

export function packagedCommandPaths(
  { owner, name }: PackagedResourceReference,
  pack: string
): readonly [string, string] {
  return [
    join(pack, owner.workflow, 'commands', `${name}.md`),
    join(pack, PACK_SHARED_COMMANDS_PATH, `${name}.md`),
  ];
}

export async function resolvePackagedCommandFile(
  roots: WorkflowSourceRoots,
  packaged: PackagedResourceReference,
  verifiedFiles?: ReadonlySet<string>
): Promise<PackagedCommandFile | null> {
  const pack = await packDirectory(roots, {
    source: packaged.owner.source,
    key: packaged.owner.pack,
  });
  if (pack === null) return null;
  const tried = packagedCommandPaths(packaged, pack);
  for (const path of tried) {
    try {
      const content = await readFile(path, 'utf-8');
      // The bundled inventory normalizes CRLF before embedding or capturing shared files.
      const normalizeShared =
        packaged.owner.source === 'bundled' && roots.kind === 'live' && path === tried[1];
      return classify(pack, path, normalizeShared ? content.replaceAll('\r\n', '\n') : content);
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code !== 'ENOENT' || verifiedFiles?.has(path)) {
        return { kind: 'unreadable', path, cause };
      }
    }
  }
  return { kind: 'not_found', tried };
}

export function bundledPackagedCommand(packaged: PackagedResourceReference): PackagedCommandFile {
  const { owner, name } = packaged;
  const tried = packagedCommandPaths(packaged, owner.pack);
  const reference = formatPackagedResourceReference(owner, name);
  if (Object.hasOwn(BUNDLED_COMMANDS, reference)) {
    return classify(owner.pack, tried[0], BUNDLED_COMMANDS[reference]);
  }
  const files = BUNDLED_SCRIPT_PACKS[owner.pack]?.files;
  const sharedPath = `${PACK_SHARED_COMMANDS_PATH}/${name}.md`;
  return files !== undefined && Object.hasOwn(files, sharedPath)
    ? classify(owner.pack, tried[1], files[sharedPath])
    : { kind: 'not_found', tried };
}

export function packagedCommandProblem(
  name: string,
  file: Exclude<PackagedCommandFile, { kind: 'found' }>
): string {
  switch (file.kind) {
    case 'empty':
      return `Command file is empty: ${file.path}`;
    case 'unreadable':
      return `Error reading packaged command ${file.path}: ${file.cause.message}`;
    case 'not_found':
      return `Packaged command '${name}' not found (searched: ${file.tried.join(', ')})`;
  }
}
