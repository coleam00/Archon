import { lstat, readFile, readdir, realpath, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { isPathInside } from '@archon/paths';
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

export function directoryPackFiles(
  root: string,
  gaps: ReadonlyMap<string, string> = new Map()
): DirectoryPackFiles {
  return { kind: 'directory', root, gaps };
}

/** A workflow's own command file, relative to its pack. */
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
 * Whether every segment of `packPath` is spelled on disk exactly as asked. A
 * case-insensitive volume answers `Check.md` for `check.md`; the embedded records, keyed
 * by the names on disk, would not, so the folder lookup refuses the mismatch too.
 */
async function spelledExactly(files: DirectoryPackFiles, packPath: string): Promise<boolean> {
  const segments = packPath.split('/');
  for (let end = 1; end <= segments.length; end++) {
    const parent = dirname(packFilePath(files, segments.slice(0, end).join('/')));
    if (!(await readdir(parent)).includes(segments[end - 1] ?? '')) return false;
  }
  return true;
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
    if (!(await spelledExactly(files, packPath))) return { kind: 'missing', path };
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

/** The directories of a pack the lookup reads, besides each workflow's own `commands/`. */
const SHARED_LOOKUP_DIRECTORIES = [
  { dir: PACK_SHARED_COMMANDS_PATH, extension: '.md' },
  { dir: PACK_SHARED_SCHEMAS_PATH, extension: '.yaml' },
] as const;

/**
 * The lookup entries of the pack at `root` that a capture must not copy as files: each
 * one the lookup would refuse, keyed by its pack-relative path, with the reason. A capture
 * skips them and records the reasons, so the captured pack refuses them as the live pack
 * did rather than reading a dereferenced copy, or a gap, in their place.
 */
export async function packLookupGaps(root: string): Promise<Map<string, string>> {
  const files = directoryPackFiles(root);
  const gaps = new Map<string, string>();
  const scan = async (dir: string, extension: string): Promise<void> => {
    const listing = await listPackDirectory(files, dir);
    if ('problem' in listing) {
      gaps.set(dir, listing.problem.message);
      return;
    }
    for (const name of listing.names) {
      if (!name.endsWith(extension)) continue;
      const file = await readPackFile(files, `${dir}/${name}`);
      if (file.kind === 'unreadable') gaps.set(`${dir}/${name}`, file.message);
    }
  };
  for (const { dir, extension } of SHARED_LOOKUP_DIRECTORIES) await scan(dir, extension);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    // An unreadable pack root is the capture walk's to report; it cannot copy it either.
    return gaps;
  }
  for (const entry of entries.sort()) {
    if (!entry.startsWith('.')) await scan(`${entry}/commands`, '.md');
  }
  return gaps;
}
