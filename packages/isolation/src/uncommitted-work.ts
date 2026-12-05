/**
 * Whether a worktree holds uncommitted work, the one check every remover makes.
 *
 * `copyFiles` places copies of the canonical checkout's files in each worktree. When
 * Git does not ignore such a path it shows as untracked, and counting it as work pins
 * every worktree forever. An untracked regular file whose bytes equal the canonical
 * checkout's file at the same path is that copy, or the same bytes: removing it loses
 * nothing, because the canonical checkout still holds them. Every other change is work.
 */
import { lstat, readFile, stat } from 'fs/promises';
import { join } from 'path';
import { execFileAsync } from '@archon/git';
import type { RepoPath, WorktreePath } from '@archon/git';

export interface UncommittedWork {
  /** A change that is not a placed copy: modified, staged, deleted, or untracked and new. */
  work: boolean;
  /** Untracked paths, relative to the worktree, identical to the canonical checkout's. */
  placed: string[];
}

/**
 * Read the worktree's uncommitted changes regardless of user status settings: untracked
 * files one by one and submodule changes included. Without `canonicalRepoPath` nothing
 * counts as placed. A failed status read throws; it is never read as clean.
 */
export async function readUncommittedWork(
  worktreePath: WorktreePath,
  canonicalRepoPath?: RepoPath
): Promise<UncommittedWork> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      worktreePath,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ],
    { timeout: 5 * 60 * 1000 }
  );
  const placed: string[] = [];
  // NUL-separated `XY path` entries. A rename or copy entry is followed by its origin
  // as a separate field, but any entry other than `??` is already work, so reading
  // stops there.
  for (const entry of stdout.split('\0')) {
    if (entry === '') continue;
    const path = entry.slice(3);
    if (
      !entry.startsWith('?? ') ||
      !canonicalRepoPath ||
      !(await isPlacedCopy(worktreePath, canonicalRepoPath, path))
    ) {
      return { work: true, placed };
    }
    placed.push(path);
  }
  return { work: false, placed };
}

/** The worktree's file is a regular file with the same bytes as the canonical one. */
async function isPlacedCopy(
  worktreePath: string,
  canonicalRepoPath: string,
  path: string
): Promise<boolean> {
  const copy = join(worktreePath, path);
  // `copyFile` follows a symlinked source, so the canonical side is read through links.
  const original = join(canonicalRepoPath, path);
  const [copyStat, originalStat] = await Promise.all([
    lstat(copy),
    stat(original).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }),
  ]);
  if (!copyStat.isFile() || !originalStat?.isFile() || copyStat.size !== originalStat.size) {
    return false;
  }
  const [copyBytes, originalBytes] = await Promise.all([readFile(copy), readFile(original)]);
  return copyBytes.equals(originalBytes);
}
