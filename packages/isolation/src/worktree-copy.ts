/**
 * Worktree file copy utility
 *
 * Copies the files listed under `worktree.copyFiles` in .archon/config.yaml from
 * the canonical repo to a new worktree
 */

import { copyFile, cp, stat, mkdir } from 'fs/promises';
import { join, dirname, isAbsolute } from 'path';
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

type CopyFailure = { kind: 'outside_root' } | { kind: 'copy_failed'; code?: string };

/** `missing`: the source does not exist, which is expected of an optional entry. */
type CopyOutcome = { kind: 'copied' } | { kind: 'missing' } | CopyFailure;

/** `entry` is spelled as configured. */
export type CopyProblem = { entry: string } & CopyFailure;

/**
 * Copy a single file or directory from source repo to worktree
 *
 * @param sourceRoot - Canonical repo path
 * @param destRoot - Worktree path
 * @param entry - Parsed copy file entry
 * @returns What became of the entry. A path outside its root, or the root itself,
 *   is `outside_root`; a filesystem error is `copy_failed`. Both are logged as errors.
 */
export async function copyWorktreeFile(
  sourceRoot: string,
  destRoot: string,
  entry: CopyFileEntry
): Promise<CopyOutcome> {
  const sourcePath = join(sourceRoot, entry.source);
  const destPath = join(destRoot, entry.destination);

  // Security: each path must lie strictly inside its root. The root itself is
  // refused too: it would copy the whole repository, `.env` included.
  // `join` puts an absolute entry below the root, which is not the path it names.
  if (isAbsolute(entry.source) || !isPathInside(sourceRoot, sourcePath)) {
    getLog().error(
      { source: entry.source, sourceRoot, reason: 'Source path is not inside the repository root' },
      'path_traversal_blocked'
    );
    return { kind: 'outside_root' };
  }

  if (isAbsolute(entry.destination) || !isPathInside(destRoot, destPath)) {
    getLog().error(
      {
        destination: entry.destination,
        destRoot,
        reason: 'Destination path is not inside the worktree root',
      },
      'path_traversal_blocked'
    );
    return { kind: 'outside_root' };
  }

  try {
    // Only a missing source is expected; an ENOENT from the copy itself is a failure.
    const stats = await stat(sourcePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stats) {
      getLog().debug({ source: entry.source }, 'file_skipped_not_found');
      return { kind: 'missing' };
    }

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
    return { kind: 'copied' };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    // The caller gets only the code, so log the full error.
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
    return { kind: 'copy_failed', code: err.code };
  }
}

/**
 * Copy all configured files from canonical repo to worktree
 *
 * @param canonicalRepoPath - Path to the main repository
 * @param worktreePath - Path to the new worktree
 * @param copyFiles - Array of file paths from config
 * @returns The entries copied, and those that failed or were refused. A missing
 *   source is in neither: operators list optional files.
 */
export async function copyWorktreeFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  copyFiles: string[]
): Promise<{ copied: CopyFileEntry[]; problems: CopyProblem[] }> {
  const copied: CopyFileEntry[] = [];
  const problems: CopyProblem[] = [];

  for (const path of copyFiles) {
    const entry = { source: path, destination: path };
    const outcome = await copyWorktreeFile(canonicalRepoPath, worktreePath, entry);
    if (outcome.kind === 'copied') copied.push(entry);
    else if (outcome.kind !== 'missing') problems.push({ entry: path, ...outcome });
  }

  return { copied, problems };
}
