import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getArchonHome } from './home-paths';

/**
 * Which install this is: `ARCHON_HOME`'s real path, so `/x`, `/x/` and a link to `/x` are one
 * install. Native schedule ids derive from it. A home that does not exist yet is its nearest
 * existing ancestor's real path joined with the rest, so the identity does not change when an
 * install creates the home; a path no part of which resolves is its resolved absolute path.
 * Either way the result is deterministic, and the fallback is the intended answer, not a
 * swallowed error.
 *
 * The path is resolved as text before the filesystem is asked, so `link/..` is dropped as
 * every `join` under the home drops it: the id, the job's last-pass record, its log and its
 * database all name the same directory.
 *
 * `realpathSync.native` (libuv's realpath) expands Windows 8.3 short names; plain
 * `realpathSync` does not.
 */
export function archonHomeIdentity(home: string = getArchonHome()): string {
  const absolute = resolve(home);
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(archonHomeIdentity(parent), basename(absolute));
  }
}
