import { access, readFile, readdir, stat } from 'fs/promises';

/**
 * The reads discovery makes of the folders that hold workflow files: every workflow
 * folder, pack layout and workflow file. Errors keep fs semantics: an `ErrnoException`
 * with its `code`.
 */
export interface WorkflowFiles {
  /**
   * A directory's entry names, sorted with `localeCompare`. The order is part of the
   * contract: it decides which of two same-named files of one scope wins, so every walk
   * and every view must visit entries in the same order.
   */
  readdir(path: string): Promise<string[]>;
  /** Whether `path` is a directory; throws like `fs.stat` when it cannot be read. */
  isDirectory(path: string): Promise<boolean>;
  /** A file's text, read as UTF-8. */
  readFile(path: string): Promise<string>;
  access(path: string): Promise<void>;
}

function sorted(entries: string[]): string[] {
  return entries.sort((a, b) => a.localeCompare(b));
}

/** The real filesystem. */
export const liveFiles: WorkflowFiles = {
  readdir: async path => sorted(await readdir(path)),
  isDirectory: async path => (await stat(path)).isDirectory(),
  readFile: path => readFile(path, 'utf-8'),
  access: path => access(path),
};

/** Whether `path` can be reached; throws like `fs.access` for any failure but an absent one. */
export async function fileExists(files: WorkflowFiles, path: string): Promise<boolean> {
  try {
    await files.access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
