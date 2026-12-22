import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMissingPathError } from './missing-path';
import { replaceFile } from './replace-file';

/**
 * Atomically replace an Archon-managed executable script when its contents are
 * outdated. Returns true when the file was written.
 *
 * Windows cannot rename over a file another process holds open, and a running
 * script keeps itself open. Rewriting only outdated copies keeps routine setup
 * from failing while another run executes the current copy.
 */
export function installManagedScript(scriptPath: string, contents: string): boolean {
  if (isCurrent(scriptPath, contents)) return false;
  mkdirSync(dirname(scriptPath), { recursive: true });
  replaceFile(scriptPath, contents, { permissions: 'executable' });
  return true;
}

function isCurrent(scriptPath: string, contents: string): boolean {
  try {
    return readFileSync(scriptPath, 'utf8') === contents;
  } catch (err) {
    if (isMissingPathError(err)) return false;
    throw err;
  }
}
