import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { getArchonHome } from './home-paths';

/**
 * Which install this is: `ARCHON_HOME`'s real path, so `/x`, `/x/` and a link to `/x` are one
 * install. Native schedule ids and the home their jobs record derive from it. A home that does
 * not exist yet or cannot be resolved is its resolved absolute path, so the result stays
 * deterministic; that fallback is the intended answer, not a swallowed error.
 *
 * `realpathSync.native` (libuv's realpath) expands Windows 8.3 short names; plain
 * `realpathSync` does not.
 */
export function archonHomeIdentity(home: string = getArchonHome()): string {
  try {
    return realpathSync.native(home);
  } catch {
    return resolve(home);
  }
}
