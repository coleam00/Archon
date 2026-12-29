/**
 * Worktree file linking
 *
 * Symlinks git-ignored paths from a new worktree to the canonical repo, so every
 * worktree shares one copy of a large cache, log or metadata directory.
 *
 * POSIX only. Windows refuses `linkFiles` (see `assertLinkFilesSupported`).
 */

import { lstat, mkdir, readlink, stat, symlink, unlink } from 'fs/promises';
import { dirname, isAbsolute, join } from 'path';

import { execFileAsync, GitFailure } from '@archon/git';
import { createLogger, isPathInside } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('worktree-link');
  return cachedLog;
}

/**
 * Refuse a non-empty `worktree.linkFiles` on Windows. Without elevated rights
 * the only directory link Windows offers is a junction, and Git for Windows
 * treats a junction as a real directory: `git worktree remove`, or an agent's
 * `git clean -fdx` in the worktree, walks into it and deletes the shared
 * content in the canonical repo. Archon cannot guard the second, so it makes
 * no link at all.
 */
export function assertLinkFilesSupported(
  linkFiles: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform !== 'win32' || !linkFiles?.length) return;
  throw new Error(
    'worktree.linkFiles is not supported on Windows: a directory link there is a junction, ' +
      'which git treats as a real directory, so removing or cleaning the worktree would delete ' +
      'the shared content in the canonical repo. Remove worktree.linkFiles (copyFiles still works), ' +
      "or set linkFiles: [] in the project's .archon/config.yaml to turn off a global list."
  );
}

/** Why an entry is not linked. `linkRemains`: the link should be gone, but removing it failed. */
type LinkFailure =
  | { kind: 'outside_root' }
  | { kind: 'path_taken' }
  | { kind: 'link_failed'; code?: string }
  | { kind: 'not_ignored'; linkRemains: boolean }
  | { kind: 'ignore_check_failed'; linkRemains: boolean };

/** `entry` is spelled as configured. */
export type LinkProblem = { entry: string } & LinkFailure;

/**
 * Link each configured entry into the worktree. Each entry fails on its own: a
 * missing link costs speed, never correctness, so worktree creation goes on.
 *
 * @returns The entries that could not be linked, and why. A link an earlier call
 *   already made is no problem.
 */
export async function linkWorktreeFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  entries: string[]
): Promise<LinkProblem[]> {
  const problems: LinkProblem[] = [];
  for (const entry of entries) {
    // `cache/` names the same path as `cache`, and a symlink path cannot end in a separator.
    const path = entry.replace(/[\\/]+$/, '');
    const failure = await linkWorktreeFile(canonicalRepoPath, worktreePath, path);
    if (failure) problems.push({ entry, ...failure });
  }
  return problems;
}

async function linkWorktreeFile(
  canonicalRepoPath: string,
  worktreePath: string,
  entry: string
): Promise<LinkFailure | undefined> {
  const source = join(canonicalRepoPath, entry);
  const destination = join(worktreePath, entry);
  // `join` puts an absolute entry below the root, which is not the path it names.
  if (
    isAbsolute(entry) ||
    !isPathInside(canonicalRepoPath, source) ||
    !isPathInside(worktreePath, destination)
  ) {
    getLog().error(
      { entry, canonicalRepoPath, worktreePath, reason: 'Link path is not inside its root' },
      'path_traversal_blocked'
    );
    return { kind: 'outside_root' };
  }

  try {
    // Never replace what is already there: a checked-out path, an earlier link,
    // or anything a setup step put in place.
    const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink() && (await readlink(destination)) === source) {
        getLog().debug({ entry }, 'worktree_link_already_present');
        return undefined;
      }
      getLog().warn({ entry, destination }, 'worktree_link_skipped_exists');
      return { kind: 'path_taken' };
    }

    // A missing source becomes a directory now. Otherwise the first run's tool
    // would create a real, unshared directory in its worktree, and nothing would
    // ever be shared.
    await stat(source).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(source, { recursive: true });
    });

    await mkdir(dirname(destination), { recursive: true });
    // POSIX needs no link type; Windows never gets here (assertLinkFilesSupported).
    await symlink(source, destination);
  } catch (error) {
    getLog().error({ entry, source, destination, err: error }, 'worktree_link_failed');
    return { kind: 'link_failed', code: (error as NodeJS.ErrnoException).code };
  }

  return removeUnlessIgnored(worktreePath, entry, destination);
}

/**
 * A link git does not ignore shows in `git status`, and an agent that commits
 * everything would commit an absolute symlink into the target repo. Git treats
 * a symlink as a file, so a directory-only pattern such as `cache/` does not
 * match it. Exit status 0 means ignored and 1 means not ignored; any other
 * failure leaves the question open. Only an ignored link stays.
 */
async function removeUnlessIgnored(
  worktreePath: string,
  entry: string,
  destination: string
): Promise<LinkFailure | undefined> {
  try {
    await execFileAsync('git', ['-C', worktreePath, 'check-ignore', '-q', '--', entry], {
      timeout: 10000,
    });
    getLog().debug({ entry }, 'worktree_file_linked');
    return undefined;
  } catch (error) {
    const notIgnored = error instanceof GitFailure && error.code === 1;
    getLog().warn(
      { entry, err: error },
      notIgnored ? 'worktree_link_not_ignored' : 'worktree_link_ignore_check_failed'
    );
    const linkRemains = await unlink(destination).then(
      () => false,
      (unlinkError: unknown) => {
        getLog().error({ entry, destination, err: unlinkError }, 'worktree_link_remove_failed');
        return true;
      }
    );
    return { kind: notIgnored ? 'not_ignored' : 'ignore_check_failed', linkRemains };
  }
}
