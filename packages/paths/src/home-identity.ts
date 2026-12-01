import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { getArchonHome } from './home-paths';

/**
 * Which install this is: `ARCHON_HOME`'s real path, so `/x`, `/x/` and a link to `/x` are one
 * install. Native schedule ids derive from it. A home that does not exist yet is its nearest
 * existing ancestor's real path joined with the rest, so the identity does not change when an
 * install creates the home; a path no part of which resolves is its resolved absolute path.
 * Each step asks the filesystem before the path is normalized, so `link/../home` is the
 * `home` beside the link's target, as the operating system reads it.
 * Either way the result is deterministic, and the fallback is the intended answer, not a
 * swallowed error.
 *
 * `realpathSync.native` (libuv's realpath) expands Windows 8.3 short names; plain
 * `realpathSync` does not.
 */
export function archonHomeIdentity(home: string = getArchonHome()): string {
  // Not `resolve`: it folds `link/..` lexically, where the filesystem follows `link` first.
  const absolute = isAbsolute(home) ? home : `${process.cwd()}${sep}${home}`;
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute
      ? resolve(absolute)
      : join(archonHomeIdentity(parent), basename(absolute));
  }
}
