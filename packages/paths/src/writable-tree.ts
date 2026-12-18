/**
 * Undo a read-only seal so a tree can be changed or removed.
 *
 * Archon seals a published workflow source (`workflow-source/store.ts`): every write bit is
 * stripped from its files and directories so a write through a run's link fails instead of
 * changing a capture other runs share. A sealed tree cannot be removed on POSIX (unlinking
 * needs write on the directory) nor on Windows (the read-only attribute blocks deletion), so
 * every path that removes or edits one gives write back with this first.
 */
import { chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPathError } from './missing-path';

/**
 * Give the owner write on `path` and everything under it. A missing path is a no-op. Links
 * and junctions are never followed, and their targets keep their modes, so nothing outside
 * the tree changes. A directory gets write before it is read, so a sealed one can be listed
 * and its children reached.
 */
export async function restoreWrite(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) return;
  await chmod(path, info.mode | 0o200);
  if (!info.isDirectory()) return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) await restoreWrite(join(path, entry.name));
  }
}
