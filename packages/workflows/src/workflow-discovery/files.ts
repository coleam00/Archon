import { access, readFile, readdir, stat } from 'fs/promises';
import { dirname, resolve, sep } from 'path';

/**
 * The reads discovery makes of the folders that hold workflow files. Discovery reads every
 * workflow folder, pack layout and workflow file through one of these, so a save can be
 * judged by discovery itself over a view of the disk with the proposed file in it
 * (`withFile`). Errors keep fs semantics: an `ErrnoException` with its `code`.
 *
 * Readers of commands, scripts, manifests, pack declarations and installed packs stay on
 * the real filesystem: a workflow save writes none of those.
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

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function notADirectory(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOTDIR: not a directory, scandir '${path}'`), {
    code: 'ENOTDIR',
    path,
  });
}

/**
 * `base` with exactly one file at `path` holding `content`, added or replaced. Every
 * ancestor folder of `path` exists and lists the next one, as it would once the file is
 * written with its folders created. Every other path reads as `base` does.
 *
 * This models what writing one file does to a filesystem, never how discovery lays
 * workflows out: discovery walks the view exactly as it walks the disk.
 */
export function withFile(base: WorkflowFiles, path: string, content: string): WorkflowFiles {
  const file = resolve(path);
  // Each ancestor folder of the file, mapped to the entry it gains: the next path segment.
  const childOf = new Map<string, string>();
  for (let child = file, dir = dirname(file); dir !== child; child = dir, dir = dirname(dir)) {
    childOf.set(dir, child.slice(dir.endsWith(sep) ? dir.length : dir.length + 1));
  }
  return {
    async readdir(path) {
      const at = resolve(path);
      if (at === file) throw notADirectory(at);
      const added = childOf.get(at);
      if (added === undefined) return base.readdir(path);
      const entries = await base.readdir(path).catch((error: unknown): string[] => {
        if (isMissing(error)) return [];
        throw error;
      });
      return entries.includes(added) ? entries : sorted([...entries, added]);
    },
    async isDirectory(path) {
      const at = resolve(path);
      if (at === file) return false;
      if (!childOf.has(at)) return base.isDirectory(path);
      return base.isDirectory(path).catch((error: unknown) => {
        if (isMissing(error)) return true;
        throw error;
      });
    },
    async readFile(path) {
      return resolve(path) === file ? content : base.readFile(path);
    },
    async access(path) {
      const at = resolve(path);
      if (at === file || childOf.has(at)) return;
      return base.access(path);
    },
  };
}
