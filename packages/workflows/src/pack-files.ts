import { lstat, readFile, readdir, realpath, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { isPathInside } from '@archon/paths';
import { liveFiles } from './workflow-discovery/files';
import { readPackWorkflowFolders } from './workflow-discovery/pack-layout';
import {
  isValidWorkflowFolderSegment,
  PACK_SHARED_COMMANDS_PATH,
  PACK_SHARED_DIRECTORY,
  PACK_SHARED_SCHEMAS_PATH,
} from './packaged-workflow';

/**
 * The one lookup for a pack's resource files: the pack's shared `.shared/commands/<name>.md`
 * and named `.shared/schemas/<name>.yaml`, and the workflow's own `commands/<name>.md` that
 * wins over a shared command. Discovery, the executor, the validator, bundling and capture
 * all read these through here, so they agree on three rules:
 *
 * - A `.shared/` file never leaves the pack. One whose real path is outside the pack's
 *   real root is refused, so a symlink cannot make every workflow of a pack depend on a
 *   file the pack does not ship. The pack root itself may be a symlink. A workflow's own
 *   files keep following links, as they always have: a workflow folder may itself be a
 *   link to a directory elsewhere.
 * - Absence is the only "not here". A dangling symlink, a directory, a file that cannot be
 *   read, or one that leaves the pack is `unreadable`, and the error names its path. A
 *   caller that falls back from one file to another falls back only on `missing`.
 * - A read error belongs to the file. Nothing here reads a pack eagerly, so a broken file
 *   fails only the workflows that name it.
 *
 * Text is returned with CRLF folded to LF, as the bundle inventory folds it before
 * embedding, so a pack read from disk and the same pack embedded in a binary give the same
 * bytes.
 *
 * Where the files come from (a directory, a binary's embedded records, or a run's capture)
 * is chosen by `pack-file-source.ts`; this module only reads.
 */
export type PackFiles =
  | {
      readonly kind: 'directory';
      /** The pack root, as discovery reached it (it may be a symlink). */
      readonly root: string;
      /**
       * Pack-relative paths a capture could not freeze, with the reason. A captured pack
       * reports these as the live pack did instead of reading them as absent.
       */
      readonly gaps: ReadonlyMap<string, string>;
    }
  | {
      readonly kind: 'embedded';
      /** The pack's key, which names its files in diagnostics. */
      readonly label: string;
      /** Content by pack-relative path. */
      readonly files: Readonly<Record<string, string>>;
    };

export type EmbeddedPackFiles = Extract<PackFiles, { kind: 'embedded' }>;
export type DirectoryPackFiles = Extract<PackFiles, { kind: 'directory' }>;

export type PackFile =
  | {
      readonly kind: 'found';
      readonly path: string;
      /** Relative to the pack, with `/`: how an author names the file. */
      readonly packPath: string;
      readonly content: string;
    }
  | { readonly kind: 'missing'; readonly path: string }
  | {
      readonly kind: 'unreadable';
      readonly path: string;
      readonly message: string;
      /** The filesystem error, when there was one; a recorded capture gap has none. */
      readonly cause?: unknown;
    };

type UnreadablePackFile = Extract<PackFile, { kind: 'unreadable' }>;
export type FoundPackFile = Extract<PackFile, { kind: 'found' }>;

export function directoryPackFiles(
  root: string,
  gaps: ReadonlyMap<string, string> = new Map()
): DirectoryPackFiles {
  return { kind: 'directory', root, gaps };
}

/** A workflow's own command file, relative to its pack; `workflow` is its pack-relative folder. */
export function ownCommandPath(workflow: string, name: string): string {
  return `${workflow}/commands/${name}.md`;
}

export function sharedCommandPath(name: string): string {
  return `${PACK_SHARED_COMMANDS_PATH}/${name}.md`;
}

export function sharedSchemaPath(name: string): string {
  return `${PACK_SHARED_SCHEMAS_PATH}/${name}.yaml`;
}

/** The schema name a pack-relative path holds, when it is a named schema file. */
export function packSchemaName(path: string): string | undefined {
  const prefix = `${PACK_SHARED_SCHEMAS_PATH}/`;
  if (!path.startsWith(prefix) || !path.endsWith('.yaml')) return undefined;
  const name = path.slice(prefix.length, -'.yaml'.length);
  return isValidWorkflowFolderSegment(name) ? name : undefined;
}

/** Where `packPath` is reported: the absolute path on disk, or `<pack>/<path>` when embedded. */
export function packFilePath(files: PackFiles, packPath: string): string {
  return files.kind === 'directory'
    ? join(files.root, ...packPath.split('/'))
    : `${files.label}/${packPath}`;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isAbsence(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function unreadable(path: string, error: unknown): UnreadablePackFile {
  return {
    kind: 'unreadable',
    path,
    message: `Cannot read ${path}: ${(error as Error).message}`,
    cause: error,
  };
}

function recordedGap(gaps: ReadonlyMap<string, string>, packPath: string): string | undefined {
  const segments = packPath.split('/');
  for (let end = segments.length; end > 0; end--) {
    const gap = gaps.get(segments.slice(0, end).join('/'));
    if (gap !== undefined) return gap;
  }
  return undefined;
}

/** Whether the boundary applies: to the pack's shared files, which every workflow reads. */
function isShared(packPath: string): boolean {
  return packPath === PACK_SHARED_DIRECTORY || packPath.startsWith(`${PACK_SHARED_DIRECTORY}/`);
}

/** The first folder on the way to `packPath` that is a symlink to nothing, if any. */
async function brokenAncestor(
  files: DirectoryPackFiles,
  packPath: string
): Promise<UnreadablePackFile | undefined> {
  const segments = packPath.split('/');
  for (let end = 1; end < segments.length; end++) {
    const path = packFilePath(files, segments.slice(0, end).join('/'));
    try {
      if (!(await lstat(path)).isSymbolicLink()) continue;
    } catch {
      return undefined;
    }
    try {
      await realpath(path);
    } catch (error) {
      return {
        kind: 'unreadable',
        path,
        message: `${path} is a symlink whose target does not exist`,
        cause: error,
      };
    }
  }
  return undefined;
}

/**
 * Whether a segment of `packPath` is spelled otherwise on disk. A case-insensitive volume
 * answers `Check.md` for `check.md`; the embedded records, keyed by the names on disk, would
 * not, so the folder lookup reads a mis-spelled path as absent, before it asks what the
 * path is. A folder that cannot be listed stops the check: the classification that follows
 * reports why.
 */
async function misspelled(files: DirectoryPackFiles, packPath: string): Promise<boolean> {
  const segments = packPath.split('/');
  for (let end = 1; end <= segments.length; end++) {
    let names: string[];
    try {
      names = await readdir(dirname(packFilePath(files, segments.slice(0, end).join('/'))));
    } catch {
      return false;
    }
    if (!names.includes(segments[end - 1] ?? '')) return true;
  }
  return false;
}

/**
 * Where `path` really is, or why the lookup refuses it. `undefined` means absent. Shared
 * by file reads and directory listings, so both judge the boundary the same way.
 */
async function locate(
  files: DirectoryPackFiles,
  packPath: string
): Promise<{ real: string } | { problem: UnreadablePackFile } | undefined> {
  const path = packFilePath(files, packPath);
  if (await misspelled(files, packPath)) return undefined;
  try {
    await lstat(path);
  } catch (error) {
    if (!isAbsence(error)) return { problem: unreadable(path, error) };
    // Absent only when no folder on the way is a broken link: a dangling `commands/` link
    // must not read as "no own command" and hand the lookup to the shared one.
    const broken = await brokenAncestor(files, packPath);
    return broken === undefined ? undefined : { problem: broken };
  }
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    if (isAbsence(error)) {
      return {
        problem: {
          kind: 'unreadable',
          path,
          message: `${path} is a symlink whose target does not exist`,
          cause: error,
        },
      };
    }
    return { problem: unreadable(path, error) };
  }
  if (!isShared(packPath)) return { real };
  let root: string;
  try {
    root = await realpath(files.root);
  } catch (error) {
    return { problem: unreadable(files.root, error) };
  }
  if (!isPathInside(root, real, { includeRoot: true })) {
    return {
      problem: {
        kind: 'unreadable',
        path,
        message: `${path} resolves to ${real}, outside its pack; a pack's shared files must live in the pack`,
      },
    };
  }
  return { real };
}

export async function readPackFile(files: PackFiles, packPath: string): Promise<PackFile> {
  if (files.kind === 'embedded') return readEmbeddedPackFile(files, packPath);
  const path = packFilePath(files, packPath);
  const gap = recordedGap(files.gaps, packPath);
  if (gap !== undefined) return { kind: 'unreadable', path, message: gap };
  const located = await locate(files, packPath);
  if (located === undefined) return { kind: 'missing', path };
  if ('problem' in located) return located.problem;
  try {
    if (!(await stat(located.real)).isFile()) {
      return { kind: 'unreadable', path, message: `${path} is not a file` };
    }
    // Read through the authored path, so an error names the file the pack holds.
    const content = await readFile(path, 'utf-8');
    return { kind: 'found', path, packPath, content: content.replaceAll('\r\n', '\n') };
  } catch (error) {
    return unreadable(path, error);
  }
}

export function readEmbeddedPackFile(files: EmbeddedPackFiles, packPath: string): PackFile {
  const path = packFilePath(files, packPath);
  return Object.hasOwn(files.files, packPath)
    ? { kind: 'found', path, packPath, content: files.files[packPath] ?? '' }
    : { kind: 'missing', path };
}

/**
 * The entry names of a pack directory the lookup reads from, such as `.shared/schemas`.
 * An absent directory has none; one that leaves the pack or cannot be listed is refused
 * with its path, for the caller to scope to the lookups that needed it.
 */
export async function listPackDirectory(
  files: DirectoryPackFiles,
  packDir: string
): Promise<{ names: readonly string[] } | { problem: UnreadablePackFile }> {
  const path = packFilePath(files, packDir);
  const gap = recordedGap(files.gaps, packDir);
  if (gap !== undefined) return { problem: { kind: 'unreadable', path, message: gap } };
  // A file a capture left out is still listed, so a lookup reports why, not "not found".
  const recorded = [...files.gaps.keys()].flatMap(key =>
    key.startsWith(`${packDir}/`) && !key.slice(packDir.length + 1).includes('/')
      ? [key.slice(packDir.length + 1)]
      : []
  );
  const located = await locate(files, packDir);
  if (located === undefined) return { names: recorded.sort() };
  if ('problem' in located) return located;
  try {
    return { names: [...new Set([...(await readdir(path)), ...recorded])].sort() };
  } catch (error) {
    if (errnoCode(error) === 'ENOTDIR') return { names: [] };
    return { problem: unreadable(path, error) };
  }
}

/**
 * Every file of a pack the lookup can select, as the lookup judges it: the shared commands,
 * the named schemas, and the own commands of each of `workflows` (each folder the pack
 * layout lists when omitted). This is the one enumeration of lookup files: capture records
 * the refused ones and keeps the found ones, and bundle generation ships exactly the found
 * ones. `workflows` is the folders it scanned, for `isLookupResourcePath`.
 *
 * `refused` holds each file or folder the lookup refuses, by pack-relative path, with the
 * reason. A `.yaml` whose name no `output_format:` can spell is no named schema: it is
 * still refused when unreadable, but never found.
 */
export async function scanPackLookup(
  files: DirectoryPackFiles,
  workflows?: readonly string[]
): Promise<{ found: FoundPackFile[]; refused: Map<string, string>; workflows: readonly string[] }> {
  const found: FoundPackFile[] = [];
  const refused = new Map<string, string>();
  const folders = workflows ?? (await packFolders(files.root));
  const dirs = [
    { dir: PACK_SHARED_COMMANDS_PATH, extension: '.md' },
    { dir: PACK_SHARED_SCHEMAS_PATH, extension: '.yaml' },
    ...folders.map(folder => ({ dir: `${folder}/commands`, extension: '.md' })),
  ];
  for (const { dir, extension } of dirs) {
    const listing = await listPackDirectory(files, dir);
    if ('problem' in listing) {
      refused.set(dir, listing.problem.message);
      continue;
    }
    for (const name of listing.names.filter(entry => entry.endsWith(extension))) {
      const file = await readPackFile(files, `${dir}/${name}`);
      if (file.kind === 'unreadable') refused.set(`${dir}/${name}`, file.message);
      const named = dir !== PACK_SHARED_SCHEMAS_PATH || packSchemaName(`${dir}/${name}`);
      if (file.kind === 'found' && named) found.push(file);
    }
  }
  return { found, refused, workflows: folders };
}

/**
 * Whether `packPath` names a lookup resource (a shared command, a named schema, or the own
 * command of one of `workflows`, the folders `scanPackLookup` scanned) in any letter case.
 * A listing taken elsewhere, such as Git's, drops these and takes the found ones from
 * `scanPackLookup`, in their on-disk spelling, so it cannot hold a file the lookup refused
 * or a stale spelling of one it found.
 */
export function isLookupResourcePath(packPath: string, workflows: readonly string[]): boolean {
  const path = packPath.replaceAll('\\', '/').toLowerCase();
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (slash < 0 || name === '') return false;
  if (dir === PACK_SHARED_COMMANDS_PATH) return name.endsWith('.md');
  if (dir === PACK_SHARED_SCHEMAS_PATH) return name.endsWith('.yaml');
  return (
    name.endsWith('.md') && workflows.some(folder => `${folder.toLowerCase()}/commands` === dir)
  );
}

/** Every folder the pack layout lists, workflow or not, as the lookup's default scan. */
async function packFolders(root: string): Promise<string[]> {
  const listing = await readPackWorkflowFolders(liveFiles, root, root);
  // An unreadable pack root is the capture walk's to report; it cannot copy it either.
  return 'error' in listing ? [] : listing.folders.map(entry => entry.folder);
}

/**
 * The lookup files of the pack at `root` that a capture must not copy, with the reason
 * (`scanPackLookup`). A capture skips them and records the reasons, so the captured pack
 * refuses them as the live pack did rather than reading a dereferenced copy, or a gap, in
 * their place.
 */
export async function packLookupGaps(root: string): Promise<Map<string, string>> {
  return (await scanPackLookup(directoryPackFiles(root))).refused;
}
