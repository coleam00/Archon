/**
 * Worktree file copy utility
 *
 * Copies the files listed under `worktree.copyFiles` in .archon/config.yaml from
 * the canonical repo to a new worktree
 */

import { copyFile, cp, stat, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { createLogger, isPathInside } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('worktree-copy');
  return cachedLog;
}

export interface CopyFileEntry {
  source: string;
  destination: string;
}

/**
 * Copy a single file or directory from source repo to worktree
 *
 * @param sourceRoot - Canonical repo path
 * @param destRoot - Worktree path
 * @param entry - Parsed copy file entry
 * @returns true if copied successfully, false if:
 *   - Source doesn't exist (ENOENT) - expected, silently skipped
 *   - Path outside its root, or the root itself - logged as error
 *   - Other errors (permissions, disk full, etc.) - logged as error
 */
export async function copyWorktreeFile(
  sourceRoot: string,
  destRoot: string,
  entry: CopyFileEntry
): Promise<boolean> {
  const sourcePath = join(sourceRoot, entry.source);
  const destPath = join(destRoot, entry.destination);

  // Security: each path must lie strictly inside its root. The root itself is
  // refused too: it would copy the whole repository, `.env` included.
  if (!isPathInside(sourceRoot, sourcePath)) {
    getLog().error(
      { source: entry.source, sourceRoot, reason: 'Source path is not inside the repository root' },
      'path_traversal_blocked'
    );
    return false;
  }

  if (!isPathInside(destRoot, destPath)) {
    getLog().error(
      {
        destination: entry.destination,
        destRoot,
        reason: 'Destination path is not inside the worktree root',
      },
      'path_traversal_blocked'
    );
    return false;
  }

  try {
    const stats = await stat(sourcePath);

    // Ensure destination directory exists
    await mkdir(dirname(destPath), { recursive: true });

    if (stats.isDirectory()) {
      // Copy directory recursively
      await cp(sourcePath, destPath, { recursive: true });
    } else {
      // Copy single file
      await copyFile(sourcePath, destPath);
    }

    getLog().debug({ source: entry.source, destination: entry.destination }, 'file_copied');
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;

    if (err.code === 'ENOENT') {
      // Source doesn't exist - expected case, skip silently
      // This matches worktree-manager skill behavior
      getLog().debug({ source: entry.source }, 'file_skipped_not_found');
      return false;
    }

    // Unexpected error - log with full context for debugging
    getLog().error(
      {
        source: entry.source,
        destination: entry.destination,
        sourcePath,
        destPath,
        err,
        code: err.code ?? 'UNKNOWN',
      },
      'copy_failed'
    );
    return false;
  }
}

/**
 * Copy all configured files from canonical repo to worktree
 *
 * @param canonicalRepoPath - Path to the main repository
 * @param worktreePath - Path to the new worktree
 * @param copyFiles - Array of file paths from config
 * @returns Array of successfully copied entries
 */
export async function copyWorktreeFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  copyFiles: string[]
): Promise<CopyFileEntry[]> {
  const copied: CopyFileEntry[] = [];

  for (const path of copyFiles) {
    const entry = { source: path, destination: path };
    if (await copyWorktreeFile(canonicalRepoPath, worktreePath, entry)) copied.push(entry);
  }

  return copied;
}
