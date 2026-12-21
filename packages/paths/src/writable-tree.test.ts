import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from './test-utils';
import { restoreWrite } from './writable-tree';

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
