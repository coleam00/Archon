import { exitedUnclassified } from './errors';
import { execFileAsync } from './exec';
import type { RepoPath, WorktreePath } from './types';

/**
 * The commit a revision names in the repository at `cwd`. Undefined means Git finds no such
 * commit: an unknown name, a missing object, or an object that is not a commit. A throw means
 * Git could not answer.
 */
export async function commitOf(
  cwd: RepoPath | WorktreePath,
  rev: string
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      cwd,
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${rev}^{commit}`,
    ]);
    return stdout.trim() || undefined;
  } catch (error) {
    if (exitedUnclassified(error, [1])) return undefined;
    throw error;
  }
}

/**
 * Whether `ancestor` is reachable from `descendant`; a commit is its own ancestor. Throws when
 * Git could not answer, which includes a revision that names no commit.
 */
export async function isAncestor(
  cwd: RepoPath | WorktreePath,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  try {
    await execFileAsync('git', [
      '-C',
      cwd,
      'merge-base',
      '--is-ancestor',
      '--end-of-options',
      ancestor,
      descendant,
    ]);
    return true;
  } catch (error) {
    if (exitedUnclassified(error, [1])) return false;
    throw error;
  }
}
