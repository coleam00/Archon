/**
 * The one canonical form of a directory path: the form every stored path is written in and
 * every comparison of two paths reads, whether the path names a project, a run's checkout, a
 * worktree record or an entry Git lists. Two spellings of one directory, through a symbolic
 * link (a junction on Windows) or by its real path, canonicalize alike, so text equality of
 * canonical paths is directory equality. Git records a worktree by this form too.
 */
import { realpath } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import { expandTilde } from './home-paths';

/**
 * `path` with `~` expanded, made absolute and resolved by the operating system. A path that
 * does not exist resolves through its nearest existing ancestor and keeps the rest as written,
 * so a removed checkout still has the form it was recorded in; that is not a guess, because
 * no link can lie below a missing directory.
 *
 * `fs/promises.realpath` is the one variant whose Windows behaviour has been observed here: it
 * expands an 8.3 short component (`C:\Users\RUNNER~1\` to `C:\Users\runneradmin\`), which
 * `fs.realpathSync` does not (#2927). Any failure other than a missing component (a link loop,
 * an unreadable parent) throws, so a path whose form cannot be known is never stored or
 * compared as if it had one.
 */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(expandTilde(path));
  try {
    return await realpath(absolute);
  } catch (error) {
    const parent = dirname(absolute);
    const { code } = error as NodeJS.ErrnoException;
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === absolute) throw error;
    return join(await canonicalPath(parent), basename(absolute));
  }
}
