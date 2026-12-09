import { access, readdir, readFile, stat } from 'fs/promises';
import { basename, dirname, resolve } from 'path';
import { isPathInside } from '@archon/paths';

/**
 * One workflow file a writer proposes. Discovery reads `content` at `path` as though the
 * file held it, whether or not the file exists, so a save is judged by discovery itself
 * before anything is written. Only the reads of scope workflow files consult it.
 */
export interface ProposedFile {
  /** Absolute path of the file the writer would write. */
  readonly path: string;
  readonly content: string;
}

function isProposed(proposed: ProposedFile | undefined, path: string): proposed is ProposedFile {
  return proposed !== undefined && resolve(proposed.path) === resolve(path);
}

/** A workflow file's text: the proposed content at its path, else the file on disk. */
export function readWorkflowFile(
  proposed: ProposedFile | undefined,
  path: string
): Promise<string> {
  return isProposed(proposed, path) ? Promise.resolve(proposed.content) : readFile(path, 'utf-8');
}

/** A workflow folder's entries, with the proposed file's name when it would sit there. */
export async function readWorkflowDir(
  proposed: ProposedFile | undefined,
  dirPath: string
): Promise<string[]> {
  const name =
    proposed !== undefined && resolve(dirname(proposed.path)) === resolve(dirPath)
      ? basename(proposed.path)
      : undefined;
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (error) {
    if (name === undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    entries = [];
  }
  return name === undefined || entries.includes(name) ? entries : [...entries, name];
}

/** Whether a folder entry is a directory; the proposed file is a file. */
export async function isDirectoryEntry(
  proposed: ProposedFile | undefined,
  path: string
): Promise<boolean> {
  if (isProposed(proposed, path)) return false;
  return (await stat(path)).isDirectory();
}

/**
 * Check a scope's workflow folder exists, as `access` does. A folder that would hold the
 * proposed file counts as present: the writer creates it.
 */
export async function accessWorkflowFolder(
  proposed: ProposedFile | undefined,
  folder: string
): Promise<void> {
  if (proposed !== undefined && isPathInside(folder, proposed.path)) return;
  await access(folder);
}
