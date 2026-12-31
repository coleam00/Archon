/**
 * One run's artifacts directory: where it is, which files it holds, what one path names, and its
 * bytes. Every surface that shows a run's files to a person or their agent reads them here, so
 * no two of them disagree about what a run left behind.
 */

import { readdir, readFile, realpath, stat } from 'fs/promises';
import type { Dirent } from 'fs';
import { join } from 'path';
import { isPathInside } from './home-paths';
import type { ProjectStorageIdentity } from './project-paths';
import {
  getRunArtifactsDirForRoot,
  isRunArtifactsEngineEntry,
  resolveRunStorageRoot,
} from './run-paths';

/**
 * A persisted run's `$ARTIFACTS_DIR`, or null when its location is unknown. A reader reports null
 * as such: an empty list must mean the run wrote nothing (#2200).
 */
export function resolveRunArtifactsDir(
  run: { id: string; output_root?: string | null },
  codebase: ProjectStorageIdentity | null | undefined
): string | null {
  const root = resolveRunStorageRoot(run, codebase);
  return root === null ? null : getRunArtifactsDirForRoot(root, run.id);
}

export interface RunArtifactListing {
  /** Every entry that is not a directory, links included, relative and `/`-separated. */
  paths: string[];
  /** Files under the engine's own child; 0 when the caller skips it. */
  engineFiles: number;
  /** Directories that could not be read, relative, with `''` for the artifacts directory itself. */
  unreadable: { path: string; error: Error }[];
}

/**
 * Lists a run's artifacts directory. A directory that does not exist holds nothing.
 *
 * The engine keeps its own bookkeeping in one child ({@link isRunArtifactsEngineEntry}), which
 * on a pack run outnumbers the reports a person reads, so its files are counted and not listed
 * (#3450). `'skip'` does not enter it at all: its scratch can hold whole checkouts.
 *
 * Each directory yields its own entries, sorted, before its subdirectories: a caller that shows
 * only the first entries then cuts nested content, not the reports at the top level.
 * A link is listed and never followed; {@link resolveRunArtifact} says what it names.
 */
export async function listRunArtifacts(
  dir: string,
  { engineFiles }: { engineFiles: 'count' | 'skip' }
): Promise<RunArtifactListing> {
  const listing: RunArtifactListing = { paths: [], engineFiles: 0, unreadable: [] };
  const walk = async (current: string, prefix: string, inEngine: boolean): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      // A directory that is simply gone dropped nothing an operator could open.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        listing.unreadable.push({ path: prefix, error: error as Error });
      }
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    const directories: { name: string; path: string; engine: boolean }[] = [];
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const engine = inEngine || isRunArtifactsEngineEntry(prefix, entry.name);
      if (engine && engineFiles === 'skip') continue;
      if (entry.isDirectory()) directories.push({ name: entry.name, path, engine });
      else if (engine) listing.engineFiles++;
      else listing.paths.push(path);
    }
    for (const { name, path, engine } of directories) {
      await walk(join(current, name), path, engine);
    }
  };
  await walk(dir, '', false);
  return listing;
}

type NoRunArtifactFile =
  | { kind: 'directory' }
  /** The path leads out of the directory. Where to is not said, so no caller can show it. */
  | { kind: 'outside' }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: Error };

export type ResolvedRunArtifact =
  | { kind: 'file'; realPath: string; size: number; modifiedAt: Date }
  | NoRunArtifactFile;

export type RunArtifactContent = { kind: 'file'; bytes: Buffer } | NoRunArtifactFile;

/**
 * What `path` names in a run's artifacts directory, with links followed. Both sides are resolved
 * before they are compared, so `..` and a link that points out are refused alike (#3160).
 */
export async function resolveRunArtifact(dir: string, path: string): Promise<ResolvedRunArtifact> {
  try {
    const realDir = await realpath(dir);
    const realPath = await realpath(join(dir, path));
    if (!isPathInside(realDir, realPath, { includeRoot: true, lexical: true })) {
      return { kind: 'outside' };
    }
    const found = await stat(realPath);
    if (found.isDirectory()) return { kind: 'directory' };
    // Reading a pipe or a socket would wait for a writer that may never come.
    if (!found.isFile()) return { kind: 'unreadable', error: new Error('not a regular file') };
    return { kind: 'file', realPath, size: found.size, modifiedAt: found.mtime };
  } catch (error) {
    return notRead(error as NodeJS.ErrnoException);
  }
}

/** The exact bytes of the file `path` names, under the same rules as {@link resolveRunArtifact}. */
export async function readRunArtifact(dir: string, path: string): Promise<RunArtifactContent> {
  const resolved = await resolveRunArtifact(dir, path);
  if (resolved.kind !== 'file') return resolved;
  try {
    return { kind: 'file', bytes: await readFile(resolved.realPath) };
  } catch (error) {
    return notRead(error as NodeJS.ErrnoException);
  }
}

function notRead(error: NodeJS.ErrnoException): NoRunArtifactFile {
  // ENOTDIR: a path that walks through a file, such as `plan.md/x`.
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { kind: 'missing' };
  return { kind: 'unreadable', error };
}
