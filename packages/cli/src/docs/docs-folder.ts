/** The folder `archon docs` keeps this version's documentation in, so an agent can open and grep it. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { retryWindowsHandles } from '@archon/paths/windows-handles';

/** Paths inside the folder, with forward slashes, to their content. */
export type DocsFiles = ReadonlyMap<string, string | Uint8Array>;

/** A writer that has not finished by then has died, and its staging folder can go. */
const STAGING_LIFETIME_MS = 60 * 60 * 1000;

/**
 * Makes sure `files` are on disk under `root` and returns their folder. Its name holds the
 * version and a digest of the content, so a folder that exists is complete and current. It
 * appears by a rename: of two processes writing it at once, one wins and both return it.
 * Writing one removes the folders of other versions.
 */
export async function writeDocsFolder(
  root: string,
  version: string,
  files: DocsFiles
): Promise<string> {
  const name = `${version}-${digestOf(files)}`;
  const folder = join(root, name);
  if (await isDirectory(folder)) return folder;
  const staging = join(root, `.${name}.${randomUUID()}`);
  try {
    for (const [path, content] of files) {
      const file = join(staging, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await retryWindowsHandles('rename', folder, () => rename(staging, folder));
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (await isDirectory(folder)) return folder;
    throw error;
  }
  await removeOthers(root, name);
  return folder;
}

function digestOf(files: DocsFiles): string {
  const hash = createHash('sha256');
  // Sorted: a binary and a checkout list the same files in another order.
  for (const [path, content] of [...files].sort(([a], [b]) => (a < b ? -1 : 1)))
    hash.update(`${path}\0${Buffer.byteLength(content)}\0`).update(content);
  return hash.digest('hex').slice(0, 12);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The new folder is in place by now, so one that cannot be removed is only reported. */
async function removeOthers(root: string, current: string): Promise<void> {
  for (const name of await readdir(root)) {
    if (name === current) continue;
    const path = join(root, name);
    try {
      const staging = name.startsWith('.');
      if (staging && Date.now() - (await stat(path)).mtimeMs < STAGING_LIFETIME_MS) continue;
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      // Another process finished or removed it since the listing.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      console.error(`Could not remove the older docs in ${path}: ${(error as Error).message}`);
    }
  }
}
