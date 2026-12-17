/**
 * Publish a file once: the first writer wins, and every later writer sees its content. For
 * an identity a home keeps for its life (`store-id`, `trigger-host.json`), which two
 * processes starting on one home must agree on.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Writable only by the home's owner; `writeFileSync`'s mode is diluted by the umask. */
export function restrictToOwner(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows and filesystems without POSIX permissions keep their defaults.
  }
}

/**
 * Write `content` to `path` unless the file exists. Returns 'exists' when another writer
 * published first; the caller then reads the file it published.
 */
export function publishOnce(path: string, content: string): 'published' | 'exists' {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { mode: 0o600 });
    restrictToOwner(tempPath);
    // A hard link publishes the complete file and fails when it exists, so a reader never
    // sees a partial file and two writers agree on the first one.
    linkSync(tempPath, path);
    return 'published';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return 'exists';
  } finally {
    rmSync(tempPath, { force: true });
  }
}
