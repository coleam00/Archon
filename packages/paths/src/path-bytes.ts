/**
 * The one way Archon measures what a path holds on disk. Run-file removal, the orphan scan,
 * the home report and the file store all measure with it, so a size one of them reports
 * is the size another removes.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Filesystem calls in flight at once. A worktree holds hundreds of thousands of files, and
 * one call at a time takes tens of seconds over a home of a few gigabytes.
 */
const FS_CALLS = 32;

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Runs at most `limit` calls at once. Only the filesystem calls queue, never the recursion. */
function callLimit(limit: number): <T>(call: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async call => {
    // A finished call hands its slot straight to the next waiter.
    if (running >= limit) await new Promise<void>(resolve => waiting.push(resolve));
    else running++;
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/**
 * Bytes under `path`: every entry's own size, directories included, without following
 * symlinks (a link counts as the link itself). A missing path is 0, and so is an entry
 * removed while it is walked. Paths in `skip`, measured elsewhere, count as 0. Each symlink
 * passed is added to `links`, for a caller that must say where they lead.
 */
export async function pathBytes(
  path: string,
  { skip, links }: { skip?: ReadonlySet<string>; links?: string[] } = {}
): Promise<number> {
  const limited = callLimit(FS_CALLS);
  const measure = async (at: string): Promise<number> => {
    if (skip?.has(at)) return 0;
    let info;
    try {
      info = await limited(() => lstat(at));
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
    if (info.isSymbolicLink()) links?.push(at);
    if (!info.isDirectory()) return info.size;
    let entries: string[];
    try {
      entries = await limited(() => readdir(at));
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
    const sizes = await Promise.all(entries.map(entry => measure(join(at, entry))));
    return sizes.reduce((sum, size) => sum + size, info.size);
  };
  return measure(path);
}
