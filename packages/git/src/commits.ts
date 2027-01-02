import { exitedUnclassified, GitFailure } from './errors';
import { execFileAsync } from './exec';
import { gitDeadline } from './git-deadline';
import { stalePackTableReport } from './git-failure';
import type { RepoPath, WorktreePath } from './types';

/**
 * The commit a revision names in the repository at `cwd`. Undefined means Git finds no such
 * commit: an unknown name, a missing object, or an object that is not a commit. A throw means
 * Git could not answer, which includes a commit that is there but that a stale pack table hides.
 */
export async function commitOf(
  cwd: RepoPath | WorktreePath,
  rev: string
): Promise<string | undefined> {
  const find = async (...config: string[]): Promise<string | undefined> => {
    const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`];
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...config, ...args]);
    return stdout.trim() || undefined;
  };
  try {
    return await find();
  } catch (error) {
    if (!exitedUnclassified(error, [1])) throw error;
    const stale = await stalePackTableReport(cwd, undefined, gitDeadline());
    if (stale === undefined) return undefined;
    const hidden = await find('-c', 'core.multiPackIndex=false').catch((retry: unknown) => {
      if (exitedUnclassified(retry, [1])) return undefined;
      throw retry;
    });
    if (hidden === undefined) return undefined;
    throw new GitFailure('unclassified', `Git finds no commit ${rev} in ${cwd}.\n${stale}`, error);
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
