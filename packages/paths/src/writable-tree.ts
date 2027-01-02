/**
 * Give the owner back the rights to change, look into or remove a tree.
 *
 * Two kinds of tree lack them:
 * - A published workflow source is sealed (`workflow-source/store.ts`): every write bit is
 *   stripped from its files and directories so a write through a run's link fails instead of
 *   changing a capture other runs share. It cannot be removed on POSIX (unlinking needs write
 *   on the directory) nor on Windows (the read-only attribute blocks deletion), so every path
 *   that removes one, or edits its files, calls `restoreWrite` first.
 * - A run's own files may hold folders the run locked, such as one a permission test left at
 *   mode 0600: `withFoldersOpen` looks inside such a tree, and `removeTree` removes it.
 */
import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPathError } from './missing-path';

/** A path whose mode was changed, with the mode it had. */
interface ChangedMode {
  path: string;
  mode: number;
}

/**
 * Give the owner the rights missing on `path` and everything under it, adding each path to
 * `changed` as it goes, so a walk that fails part way still says what it changed. A folder
 * gets read, write and search, before it is listed; a file gets write, and only for `all`.
 * Links and junctions are never followed, and their targets keep their modes. A path that is
 * missing, or goes while it is walked, is skipped.
 */
async function giveBack(
  path: string,
  what: 'all' | 'folders',
  changed: ChangedMode[]
): Promise<void> {
  try {
    const info = await lstat(path);
    const isFolder = info.isDirectory();
    if (info.isSymbolicLink() || (!isFolder && what === 'folders')) return;
    const needed = isFolder ? 0o700 : 0o200;
    if ((info.mode & needed) !== needed) {
      await chmod(path, info.mode | needed);
      changed.push({ path, mode: info.mode });
    }
    if (!isFolder) return;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const walked = what === 'all' ? !entry.isSymbolicLink() : entry.isDirectory();
      if (walked) await giveBack(join(path, entry.name), what, changed);
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

/**
 * Give the owner write on `path` and everything under it, and read and search on its folders.
 * A missing path is a no-op, and links are never followed. It changes files too, so it is for
 * a tree Archon wrote: a file in a run's own files may be a hard link to one outside them,
 * which has the same mode (`removeTree`).
 */
export async function restoreWrite(path: string): Promise<void> {
  await giveBack(path, 'all', []);
}

function isRefused(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')
  );
}

/**
 * Run `use`, which looks inside `path`. When it is refused access, open the folders the owner
 * locked in that tree, run `use` again from the start, and put every mode back, whether or not
 * it succeeds.
 */
export async function withFoldersOpen<T>(path: string, use: () => Promise<T>): Promise<T> {
  try {
    return await use();
  } catch (refused) {
    if (!isRefused(refused)) throw refused;
    const opened: ChangedMode[] = [];
    const useOpened = async (): Promise<T> => {
      await giveBack(path, 'folders', opened);
      if (opened.length === 0) throw refused;
      return use();
    };
    const [outcome] = await Promise.allSettled([useOpened()]);
    const cause: unknown = outcome.status === 'rejected' ? outcome.reason : undefined;
    await putBack(opened, cause);
    if (outcome.status === 'rejected') throw cause;
    return outcome.value;
  }
}

/** Put the modes back, inner folders first, while the folders above them are still open. */
async function putBack(opened: readonly ChangedMode[], cause: unknown): Promise<void> {
  const failures: string[] = [];
  for (const { path, mode } of [...opened].reverse()) {
    try {
      await chmod(path, mode);
    } catch (error) {
      if (!isMissingPathError(error)) failures.push(String(error));
    }
  }
  if (failures.length > 0)
    throw new Error(`folder rights were not put back: ${failures.join('; ')}`, { cause });
}

/**
 * Remove `path` and everything under it; a missing path is a no-op and links are never
 * followed. When removal is refused, the folders the owner locked in the tree are opened and it
 * is tried once more. Only folders: unlinking a file needs rights on its folder, and a file's
 * mode is shared with its hard links outside the tree, such as the repository a local
 * `git clone` took its objects from.
 */
export async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (refused) {
    const opened: ChangedMode[] = [];
    await giveBack(path, 'folders', opened);
    if (opened.length === 0) throw refused;
    await rm(path, { recursive: true, force: true });
  }
}
