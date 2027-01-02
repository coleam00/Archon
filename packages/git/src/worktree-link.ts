/**
 * The link between a worktree and its repository: a linked worktree's `.git` file names its entry
 * in the repository, and the entry names the `.git` file back.
 */
import { open, readFile, stat, writeFile } from 'fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { isMissingPathError } from '@archon/paths/missing-path';
import { GitFailure } from './errors';
import { toWorktreePath, type RepoPath, type WorktreePath } from './types';
import {
  getGitCheckoutIdentity,
  isSameWorktreePath,
  readWorktreeRecords,
  toNativeWorktreePath,
  type GitCheckoutIdentity,
} from './worktree';

/** The Git directory a worktree's `.git` file names; a relative one starts at the worktree. */
function linkTarget(worktreePath: string, gitContent: string): string {
  return resolve(worktreePath, gitContent.slice('gitdir:'.length).trim());
}

/**
 * Whether the Git directory a worktree's `.git` file names is gone, as after its repository
 * moved. Git reports that with the same exit code as a repository it will not read.
 */
async function linkTargetMissing(target: string): Promise<boolean> {
  try {
    await stat(target);
    return false;
  } catch (error) {
    return isMissingPathError(error);
  }
}

/**
 * Verify that the worktree at the given path belongs to the expected repo.
 *
 * Throws if the worktree's parent repo doesn't match the request, or if
 * ownership cannot be determined. The caller relies on the throw-or-return
 * contract: a successful return means the caller may safely adopt the
 * worktree. This is intentionally strict — a permissive fallback here
 * would re-introduce the cross-checkout bug this guard exists to prevent.
 *
 * The failure's kind says whether there was an answer. `ownership_unverified` means there was
 * none: Git timed out, did not start or failed for a reason nobody classified, or the link could
 * not be read, so asking again may work. Every other kind is the answer no: the Git directory the
 * link names is gone (`repository_gone`, which `reconnectWorktree` can mend), the link or the
 * expected repository is not there (`not_repository`), the path is no linked worktree
 * (`adoption_refused`), or it is another clone's (`different_clone`).
 *
 * Git's common-directory paths are normalized with `resolve()` before
 * comparison to handle trailing slashes and relative components.
 */
export async function verifyWorktreeOwnership(
  worktreePath: WorktreePath,
  expectedRepo: RepoPath
): Promise<void> {
  let gitContent: string;
  try {
    gitContent = await readFile(join(worktreePath, '.git'), 'utf-8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    // EISDIR: .git is a directory — path holds a full checkout, not a
    // worktree. Refusing adoption prevents accidentally treating an
    // unrelated repo at this path as ours.
    if (err.code === 'EISDIR') {
      throw new GitFailure(
        'adoption_refused',
        `Cannot adopt ${worktreePath}: path contains a full git checkout, not a worktree.`,
        err
      );
    }
    // ENOENT: .git file missing despite worktreeExists() reporting true —
    // a TOCTOU race or filesystem corruption. Fail fast.
    // EACCES/EIO/etc.: cannot verify ownership — fail fast rather than
    // defaulting to permissive adoption.
    throw new GitFailure(
      isMissingPathError(err) ? 'not_repository' : 'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: ${err.message}`,
      err
    );
  }

  if (!gitContent.startsWith('gitdir:')) {
    throw new GitFailure(
      'adoption_refused',
      `Cannot adopt ${worktreePath}: .git pointer is not a git-worktree reference.`
    );
  }

  let worktreeIdentity: GitCheckoutIdentity;
  let expectedIdentity: GitCheckoutIdentity;
  try {
    [worktreeIdentity, expectedIdentity] = await Promise.all([
      getGitCheckoutIdentity(worktreePath),
      getGitCheckoutIdentity(expectedRepo),
    ]);
  } catch (error) {
    const target = linkTarget(worktreePath, gitContent);
    if (await linkTargetMissing(target))
      throw new GitFailure(
        'repository_gone',
        `The repository of the worktree at ${worktreePath} is gone: its .git file names ${target}, which does not exist`,
        error
      );
    throw new GitFailure(
      error instanceof GitFailure && error.kind === 'not_repository'
        ? 'not_repository'
        : 'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: ${(error as Error).message}`,
      error
    );
  }
  if (!worktreeIdentity.linkedWorktree) {
    // Not a git-worktree pointer (e.g., submodule pointer, or malformed).
    // We cannot confirm this is our worktree, so refuse adoption.
    throw new GitFailure(
      'adoption_refused',
      `Cannot adopt ${worktreePath}: .git pointer is not a git-worktree reference.`
    );
  }

  // Compare resolved common-directory paths: the primary checkout and every
  // linked worktree share this Git identity, while separate clones differ.
  if (resolve(worktreeIdentity.commonGitDir) !== resolve(expectedIdentity.commonGitDir)) {
    throw new GitFailure(
      'different_clone',
      `Worktree at ${worktreePath} belongs to a different clone (${worktreeIdentity.commonGitDir}). ` +
        'Remove it from that clone or use a different codebase registration.'
    );
  }
}

/**
 * Link the worktree at `worktreePath` to `repo`, when the repository it was linked to is gone
 * and `repo` is that repository at another path: `repo` must have the worktree's entry, and the
 * entry must name this worktree. Returns `linked` for a worktree that already is `repo`'s.
 * Any other worktree is left as it is, and the `GitFailure` says why: one that works with
 * another clone is `different_clone`, and one `repo` has no entry for is `repository_gone`.
 *
 * Only Git's link changes, never a file of the checkout. This is not `git worktree repair`,
 * because that command rewrites every worktree the repository lists, also when it is given one
 * path: run in a copy, it takes the worktrees that still work with the original.
 */
export async function reconnectWorktree(
  worktreePath: WorktreePath,
  repo: RepoPath
): Promise<'linked' | 'reconnected'> {
  // Git writes a relative link from the worktree's real path.
  const worktree = toWorktreePath(await canonicalPath(worktreePath));
  try {
    await verifyWorktreeOwnership(worktree, repo);
    return 'linked';
  } catch (error) {
    if (!(error instanceof GitFailure && error.kind === 'repository_gone')) throw error;
  }
  const link = join(worktree, '.git');
  const goneEntry = linkTarget(worktree, await readFile(link, 'utf-8'));
  const { commonGitDir } = await getGitCheckoutIdentity(repo);
  const entry = `${commonGitDir}/worktrees/${basename(goneEntry)}`;
  const backPointer = join(entry, 'gitdir');
  const recorded = await readBackPointer(backPointer);
  // A relative back pointer still starts at the entry's old place, which it was written from.
  const named = recorded === null ? null : resolve(goneEntry, recorded);
  if (named === null || !isSameWorktreePath(await canonicalPath(named), link))
    throw new GitFailure(
      'repository_gone',
      `The repository of the worktree at ${worktree} is gone (${goneEntry}), and the repository at ${repo} has no record of this worktree`
    );
  // First, so that stopping between the two writes leaves a link this can still mend. Git
  // expects forward slashes, on Windows too.
  if (recorded !== null && !isAbsolute(recorded))
    await writeFile(backPointer, `${named.split(sep).join('/')}\n`);
  await writeLink(link, `gitdir: ${entry}\n`);
  await verifyWorktreeOwnership(worktree, repo);
  return 'reconnected';
}

/** The `.git` file a worktree's entry names, as written there; null when there is no entry. */
async function readBackPointer(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf-8')).trim();
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

/**
 * Replace a worktree's `.git` file in place. Git for Windows marks that file hidden, and Windows
 * refuses to create a file over a hidden one, as a plain `writeFile` does.
 */
async function writeLink(path: string, content: string): Promise<void> {
  const file = await open(path, 'r+');
  try {
    const { bytesWritten } = await file.write(content, 0);
    await file.truncate(bytesWritten);
  } finally {
    await file.close();
  }
}

/**
 * The path of every linked worktree Git lists for `repoPath`, detached ones included, whether or
 * not anything is at the path. Unlike `listWorktrees`, it throws when the repository is missing.
 */
export async function listWorktreePaths(repoPath: RepoPath): Promise<WorktreePath[]> {
  // Git lists the primary checkout first.
  const [, ...linked] = await readWorktreeRecords(repoPath);
  return linked.map(({ path }) => toWorktreePath(toNativeWorktreePath(path)));
}
