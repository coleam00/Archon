import { isAbsolute, relative, sep } from 'path';
import { BUNDLED_COMMANDS, BUNDLED_SCRIPT_PACKS, isBinaryBuild } from './defaults/bundled-defaults';
import { bundlesPackagedResources } from './defaults/bundle-inventory';
import {
  directoryPackFiles,
  ownCommandPath,
  type DirectoryPackFiles,
  type EmbeddedPackFiles,
  type PackFiles,
} from './pack-files';
import { parsePackagedResourceReference } from './packaged-workflow';
import type { WorkflowSource } from './schemas';
import { packDirectory } from './workflow-source/installed-packs';
import { readManifest } from './workflow-source/manifest';
import type { WorkflowSourceRoots } from './workflow-source/roots';

/**
 * Where one pack's files are read from under `roots`, or null when its scope has no source
 * there. This is the one place that decides it, for commands and schemas alike:
 *
 * - a live bundled pack in a compiled binary reads the records the binary embeds;
 * - a live bundled pack in a source build reads the app's pack folder, if the bundle index
 *   still ships it;
 * - a captured pack reads the run's capture, with the files the capture could not freeze;
 * - any other pack reads its folder.
 */
export async function packFiles(
  roots: WorkflowSourceRoots,
  pack: { source: WorkflowSource; key: string }
): Promise<PackFiles | null> {
  if (pack.source === 'bundled' && roots.kind === 'live') {
    if (isBinaryBuild()) return embeddedPackFiles(pack.key);
    if (!(await bundlesPackagedResources(pack.key))) return null;
  }
  const dir = await packDirectory(roots, pack);
  return dir === null ? null : packFilesAt(roots, dir);
}

/** The bundled pack `key` as this build embeds it: its shared files and its own commands. */
export function embeddedPackFiles(key: string): EmbeddedPackFiles {
  const files: Record<string, string> = { ...BUNDLED_SCRIPT_PACKS[key]?.files };
  for (const [reference, content] of Object.entries(BUNDLED_COMMANDS)) {
    const packaged = parsePackagedResourceReference(reference);
    if (packaged?.owner.pack === key) {
      files[ownCommandPath(packaged.owner.workflow, packaged.name)] = content;
    }
  }
  return { kind: 'embedded', label: key, files };
}

/**
 * The pack folder `dir` under `roots`. A pack inside a capture carries the files the
 * capture recorded as unavailable, so it reports them instead of reading them as absent.
 */
export async function packFilesAt(
  roots: WorkflowSourceRoots | undefined,
  dir: string
): Promise<DirectoryPackFiles> {
  const captureRoot = [
    roots?.kind === 'captured' ? roots.anchor.root : undefined,
    roots?.installed.kind === 'captured' ? roots.installed.captureRoot : undefined,
  ].find(root => root !== undefined && isInside(root, dir));
  if (captureRoot === undefined) return directoryPackFiles(dir);
  const manifest = await readManifest(captureRoot);
  const prefix = `${relative(captureRoot, dir).split(sep).join('/')}/`;
  const gaps = new Map<string, string>();
  for (const { path, error } of manifest.unavailable_pack_files ?? []) {
    if (path.startsWith(prefix)) gaps.set(path.slice(prefix.length), error);
  }
  return directoryPackFiles(dir, gaps);
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}
