import { describe, expect, it } from 'bun:test';
import { join, resolve } from 'path';
import { withFile, type WorkflowFiles } from './files';

const root = resolve('/scratch/project');

function missing(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

/** An in-memory base: `dirs` maps each directory to its entries; `files` holds file text. */
function memory(dirs: Record<string, string[]>, files: Record<string, string>): WorkflowFiles {
  return {
    readdir: async path => {
      const entries = dirs[resolve(path)];
      if (entries === undefined) throw missing(path);
      return [...entries].sort((a, b) => a.localeCompare(b));
    },
    isDirectory: async path => {
      if (dirs[resolve(path)] !== undefined) return true;
      if (files[resolve(path)] !== undefined) return false;
      throw missing(path);
    },
    readFile: async path => {
      const content = files[resolve(path)];
      if (content === undefined) throw missing(path);
      return content;
    },
    access: async path => {
      if (dirs[resolve(path)] === undefined && files[resolve(path)] === undefined) {
        throw missing(path);
      }
    },
  };
}

describe('withFile', () => {
  const workflows = join(root, 'wf');
  const existing = join(workflows, 'b.yaml');
  const base = memory(
    { [root]: ['wf'], [workflows]: ['c.yaml', 'b.yaml'] },
    { [existing]: 'old', [join(workflows, 'c.yaml')]: 'c' }
  );

  it('replaces the content of an existing file and keeps its listing', async () => {
    const view = withFile(base, existing, 'new');
    expect(await view.readFile(existing)).toBe('new');
    expect(await view.readdir(workflows)).toEqual(['b.yaml', 'c.yaml']);
  });

  it('adds a file under two missing folders, each existing and listed in its parent', async () => {
    const file = join(workflows, 'team', 'sub', 'a.yaml');
    const view = withFile(base, file, 'text');
    expect(await view.readdir(workflows)).toEqual(['b.yaml', 'c.yaml', 'team']);
    for (const [dir, entry] of [
      [join(workflows, 'team'), 'sub'],
      [join(workflows, 'team', 'sub'), 'a.yaml'],
    ]) {
      expect(await view.readdir(dir)).toEqual([entry]);
      expect(await view.isDirectory(dir)).toBe(true);
      await view.access(dir);
    }
    expect(await view.isDirectory(file)).toBe(false);
    await view.access(file);
    expect(await view.readFile(file)).toBe('text');
  });

  it('lists an added file among the base entries in sorted order', async () => {
    const view = withFile(base, join(workflows, 'a.yaml'), 'a');
    expect(await view.readdir(workflows)).toEqual(['a.yaml', 'b.yaml', 'c.yaml']);
  });

  it('reads every other path as the base does, errors and their codes included', async () => {
    const view = withFile(base, join(workflows, 'a.yaml'), 'a');
    expect(await view.readFile(join(workflows, 'c.yaml'))).toBe('c');
    const elsewhere = join(root, 'other');
    for (const read of [
      () => view.readdir(elsewhere),
      () => view.isDirectory(elsewhere),
      () => view.readFile(elsewhere),
      () => view.access(elsewhere),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
});
