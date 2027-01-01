import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from './test-utils';
import { removeTree, restoreWrite, withFoldersOpen } from './writable-tree';

const trackTempRoot = trackTempRoots();

describe('restoreWrite', () => {
  test('a sealed tree becomes removable, and a link inside it leaves its target unchanged', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-writable-tree-')));
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'not ours');
    await chmod(outside, 0o444);
    const tree = join(root, 'tree');
    await mkdir(join(tree, 'nested'), { recursive: true });
    await writeFile(join(tree, 'nested', 'file.txt'), 'sealed');
    // A junction needs a directory target; a file link on Windows needs a privilege CI lacks.
    if (process.platform !== 'win32') await symlink(outside, join(tree, 'link'));
    await chmod(join(tree, 'nested', 'file.txt'), 0o444);
    await chmod(join(tree, 'nested'), 0o555);
    await chmod(tree, 0o555);

    await restoreWrite(tree);
    await rm(tree, { recursive: true });

    await expect(stat(tree)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(outside)).mode & 0o222).toBe(0);
  });

  test('a missing path is a no-op', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-writable-tree-')));
    await restoreWrite(join(root, 'absent'));
  });
});

// Windows has no folder modes to lock with, and root passes every one.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a tree with folders the owner locked',
  () => {
    /** `tree/locked` (0600) holds a folder of mode 0000 with a file and a link out of the tree. */
    async function lockedTree() {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-writable-tree-')));
      const outside = join(root, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'object'), 'shared');
      await chmod(join(outside, 'object'), 0o444);
      await chmod(outside, 0o500);
      const tree = join(root, 'tree');
      const locked = join(tree, 'locked');
      const inner = join(locked, 'inner');
      await mkdir(inner, { recursive: true });
      await writeFile(join(inner, 'file.txt'), 'x');
      await symlink(outside, join(inner, 'link'));
      await link(join(outside, 'object'), join(inner, 'object'));
      await chmod(inner, 0o000);
      await chmod(locked, 0o600);
      const mode = async (path: string) => (await stat(path)).mode & 0o777;
      return { outside, tree, locked, inner, mode };
    }

    test('restoreWrite makes it removable', async () => {
      const { tree } = await lockedTree();
      await restoreWrite(tree);
      await rm(tree, { recursive: true });
      expect(existsSync(tree)).toBe(false);
    });

    test('removeTree removes it, and a linked folder and a hard-linked file outside keep their modes', async () => {
      const { tree, outside, mode } = await lockedTree();
      await removeTree(tree);
      expect(existsSync(tree)).toBe(false);
      expect(await mode(outside)).toBe(0o500);
      expect(await mode(join(outside, 'object'))).toBe(0o444);
    });

    test.each([false, true])(
      'withFoldersOpen puts every mode back (use fails once open: %p)',
      async fails => {
        const { tree, locked, inner, mode } = await lockedTree();
        const used = withFoldersOpen(tree, async () => {
          await stat(join(inner, 'file.txt'));
          if (fails) throw new Error('use failed');
          return 'seen';
        });
        if (fails) await expect(used).rejects.toThrow('use failed');
        else expect(await used).toBe('seen');
        expect(await mode(locked)).toBe(0o600);
        await chmod(locked, 0o700);
        expect(await mode(inner)).toBe(0o000);
      }
    );
  }
);
