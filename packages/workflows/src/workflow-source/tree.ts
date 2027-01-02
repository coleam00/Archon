import { tellOperator } from '@archon/paths/operator-warning';
import { copyFile, mkdir, readdir, realpath, stat } from 'fs/promises';
import type { Stats } from 'fs';
import { basename, join, sep } from 'path';
import * as archonPaths from '@archon/paths';
import { isSystemError } from './integrity';
import { getLog } from './log';

/**
 * The only directories excluded from a capture.
 *
 * Deliberately tiny. An earlier version also skipped `node_modules`, `.venv`, and `venv`
 * on the theory that they are caches — but a packaged script may legitimately import from
 * a sibling `node_modules` or run against a checked-in virtualenv, so excluding them
 * produced a script that worked live and failed only once captured. Saving disk is not
 * worth breaking a workflow that runs today.
 *
 * What remains has to be provably not-executable-input:
 *  - `.git` is VCS metadata. Nothing reads it as source, and copying it can dwarf the
 *    tree it belongs to.
 *  - `__pycache__` is derived bytecode Python regenerates on demand. Copying it does not
 *    just waste space: stale `.pyc` files next to edited sources can change behavior.
 */
const SKIP_DIRECTORIES = new Set(['.git', '__pycache__']);

/** The project config, relative to a project root. */
export const PROJECT_CONFIG_FILE = '.archon/config.yaml';

/** Project-relative directories that hold executable source. */
export function projectSourceDirs(commandFolder: string | undefined): string[] {
  return dedupeNestedDirs([
    ...archonPaths.getWorkflowFolderSearchPaths(),
    '.archon/scripts',
    ...archonPaths.getCommandFolderSearchPaths(commandFolder),
  ]);
}

/**
 * The paths a project's definitions live at, relative to its root with `/` separators: its
 * source directories for every command folder named, and its config.
 */
export function projectDefinitionPaths(commandFolders: readonly (string | undefined)[]): string[] {
  const dirs = new Set(commandFolders.flatMap(folder => projectSourceDirs(folder)));
  return [...[...dirs].map(path => path.split(sep).join('/')), PROJECT_CONFIG_FILE];
}

/**
 * Drop any directory contained by another in the list, so nesting cannot produce a
 * duplicate copy. Compares on path segments rather than string prefixes: `.archon/cmd`
 * is not inside `.archon/c` even though one string starts with the other.
 */
function dedupeNestedDirs(dirs: readonly string[]): string[] {
  const normalized = [...new Set(dirs.map(d => d.split(/[\\/]/).filter(Boolean).join(sep)))];
  return normalized.filter(
    candidate =>
      !normalized.some(other => other !== candidate && (candidate + sep).startsWith(other + sep))
  );
}

/**
 * True when `path` exists and is a directory.
 *
 * `stat`, not `lstat`: a scope root is routinely a symlink — the dotfiles layout the
 * global-workflows guide recommends makes `~/.archon/workflows` one — and dropping it
 * here would silently omit that whole scope from the capture. This matches `listTree`
 * below, which dereferences symlinks on purpose.
 */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isSystemError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

/** A file found while walking a live source tree. */
export interface TreeFile {
  /** Path relative to the walked root, platform separator. */
  readonly relPath: string;
  readonly absPath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * One live source tree, walked once.
 *
 * Listing before acting is what lets the bundled scope be checked for change and copied by
 * the same walk: the copy consumes the listing, and the cache compares two listings.
 */
export interface TreeListing {
  /** Every directory in the tree, relative to the root, `''` for the root itself. */
  readonly dirs: readonly string[];
  readonly files: readonly TreeFile[];
}

/**
 * Recursively list `root`, skipping cache directories.
 *
 * Directory symlinks are followed rather than preserved, so a link pointing at one of its
 * own ancestors would otherwise re-enter the same tree: the walk only stops when the kernel
 * refuses the path with ELOOP, by which point the same files have been visited a dozen-plus
 * times. `ancestors` holds the canonical (symlink-resolved) path of every directory open
 * above the current one, which cuts the cycle at the first repeat.
 */
export async function listTree(
  root: string,
  /** Absolute paths left out, with everything below them. */
  skip: ReadonlySet<string> = new Set()
): Promise<TreeListing> {
  const dirs: string[] = [];
  const files: TreeFile[] = [];

  const walk = async (dir: string, rel: string, ancestors: ReadonlySet<string>): Promise<void> => {
    dirs.push(rel);
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const absPath = join(dir, entry.name);
      const relPath = rel === '' ? entry.name : join(rel, entry.name);
      if (skip.has(absPath)) continue;

      // Symlinks are DEREFERENCED into ordinary files. Preserving the link would keep a
      // live reference to a path outside the capture, which is the exact mutability this
      // module exists to remove. `stat` (not `lstat`) resolves the target; a dangling
      // link throws and is skipped rather than failing the whole capture.
      const info = await statOrSkip(absPath);
      if (info === undefined) continue;

      if (info.isDirectory()) {
        const canonical = await enterableDirectory(entry.name, absPath, ancestors);
        if (canonical !== undefined) {
          await walk(absPath, relPath, new Set([...ancestors, canonical]));
        }
        continue;
      }

      if (!info.isFile()) continue; // sockets, fifos, devices — nothing a workflow reads

      files.push({ relPath, absPath, size: info.size, mtimeMs: info.mtimeMs });
    }
  };

  // Seed the cycle guard with this root's canonical path so a link straight back to the
  // top of the tree is caught at depth one.
  const rootCanonical = await realpath(root).catch(() => root);
  await walk(root, '', new Set([rootCanonical]));
  return { dirs, files };
}

async function statOrSkip(absPath: string): Promise<Stats | undefined> {
  try {
    return await stat(absPath);
  } catch (error) {
    getLog().warn({ err: error as Error, path: absPath }, 'workflow.source_capture_entry_skipped');
    tellOperator(
      `${absPath} could not be read, so the run's copy of the workflow source lacks it: ${(error as Error).message}`
    );
    return undefined;
  }
}

/** The canonical path to descend into, or `undefined` for a directory the walk skips. */
async function enterableDirectory(
  name: string,
  absPath: string,
  ancestors: ReadonlySet<string>
): Promise<string | undefined> {
  if (SKIP_DIRECTORIES.has(name)) return undefined;
  // Not caught: the directory exists, so a failure is a fault (macOS refuses one it may not
  // read here, Linux at `readdir`), and skipping it would silently leave out its files.
  const canonical = await realpath(absPath);
  if (ancestors.has(canonical)) {
    // A link back into a directory we are already inside. Copying it would duplicate
    // that subtree under itself, so record it and move on.
    getLog().warn({ path: absPath, canonical }, 'workflow.source_capture_cycle_skipped');
    tellOperator(
      `${absPath} links back to ${canonical}, so the run's copy of the workflow source lacks it.`
    );
    return undefined;
  }
  return canonical;
}

/**
 * A `.env` or `.env.*` file: secrets, never executable source. This is the one rule every
 * capture job (project, global, installed packs, the pack root) applies, through
 * `copyListing`. Scripts get their environment from the engine (Bun runs with
 * `--no-env-file`), so no supported path reads one beside a script; the skip is still
 * logged by path so a script that opened one explicitly is not a silent difference.
 */
function isEnvFile(relPath: string): boolean {
  const name = basename(relPath);
  return name === '.env' || name.startsWith('.env.');
}

/**
 * Copy a listed tree into `to`, leaving out every `.env` file. Empty directories are
 * recreated too. The counts cover only the files copied.
 */
export async function copyListing(
  listing: TreeListing,
  to: string
): Promise<{ files: number; bytes: number }> {
  for (const dir of listing.dirs) await mkdir(join(to, dir), { recursive: true });
  let files = 0;
  let bytes = 0;
  for (const file of listing.files) {
    if (isEnvFile(file.relPath)) {
      getLog().warn({ path: file.absPath }, 'workflow.source_capture_env_file_skipped');
      tellOperator(
        `${file.absPath} is an env file, so the run's copy of the workflow source lacks it.`
      );
      continue;
    }
    await copyFile(file.absPath, join(to, file.relPath));
    files += 1;
    bytes += file.size;
  }
  return { files, bytes };
}
