/**
 * Replace a file whole. The contents go to a sibling temp file of their own, which is renamed
 * over `path`; a failed write or rename removes it. For a file that must be created once and
 * never replaced, where the first writer wins, use `publishOnce`.
 *
 * What holds under concurrent readers and replaces:
 * - Every platform: a reader of `path` sees the old file or a complete new one, never part of
 *   one. Overlapping replaces of one path each write their own temp file, and the last rename
 *   to succeed wins.
 * - POSIX: the rename never fails because `path` is open or being replaced.
 * - Windows: a rename refused because another handle holds `path` (EPERM, EBUSY or EACCES)
 *   is retried for up to 2 s of elapsed time (`retryWindowsHandles`); after that the temp
 *   file is removed and the original error thrown. The sync form blocks the thread while it
 *   retries.
 *
 * Neither form creates the parent directory or wraps an error: each caller owns both.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { restrictToOwner } from './publish-once';
import { retryWindowsHandles, retryWindowsHandlesSync } from './windows-handles';

/**
 * How the replaced file may be accessed. `owner-only` is best effort, as `restrictToOwner`
 * is; `executable` throws when the mode cannot be set. Absent: the umask decides.
 */
export type ReplacePermissions = 'owner-only' | 'executable';

export interface ReplaceFileOptions {
  permissions?: ReplacePermissions;
}

export function replaceFile(
  path: string,
  contents: string | Uint8Array,
  options: ReplaceFileOptions = {}
): void {
  const temp = tempPathFor(path);
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: createMode(options) });
    applyPermissions(temp, options);
    retryWindowsHandlesSync('rename', path, () => renameSync(temp, path));
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch (cleanupError) {
      throw notReplaced(path, temp, error, cleanupError);
    }
    throw error;
  }
}

/** The asynchronous {@link replaceFile}. */
export async function replaceFileAsync(
  path: string,
  contents: string | Uint8Array,
  options: ReplaceFileOptions = {}
): Promise<void> {
  const temp = tempPathFor(path);
  try {
    await writeFile(temp, contents, { flag: 'wx', mode: createMode(options) });
    applyPermissions(temp, options);
    await retryWindowsHandles('rename', path, () => rename(temp, path));
  } catch (error) {
    try {
      await rm(temp, { force: true });
    } catch (cleanupError) {
      throw notReplaced(path, temp, error, cleanupError);
    }
    throw error;
  }
}

/**
 * A name of this call's own, so overlapping writes to one path never share a temp file
 * (`wx` fails loudly if they ever did). The `.tmp` suffix keeps it out of directory readers
 * that take only `*.json` or an exact name, such as the trigger loader.
 */
function tempPathFor(path: string): string {
  return `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
}

/** The mode the temp file is created with; the umask dilutes it, so `applyPermissions` sets it. */
function createMode(options: ReplaceFileOptions): number {
  return options.permissions === 'owner-only' ? 0o600 : 0o666;
}

/**
 * Set the mode on the temp file, before the rename: a rename keeps the inode, so `path`
 * never appears with the wrong mode. Synchronous in both forms, so the forms cannot differ.
 */
function applyPermissions(temp: string, options: ReplaceFileOptions): void {
  if (options.permissions === 'owner-only') restrictToOwner(temp);
  if (options.permissions === 'executable') chmodSync(temp, 0o755);
}

function notReplaced(path: string, temp: string, error: unknown, cleanupError: unknown): Error {
  return new AggregateError(
    [error, cleanupError],
    `${path} was not replaced, and its temp file ${temp} could not be removed`
  );
}
