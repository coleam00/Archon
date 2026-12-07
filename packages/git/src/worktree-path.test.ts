import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { isSameWorktreePath, sameWorktreeOnDisk, toNativeWorktreePath } from './worktree';

describe('isSameWorktreePath', () => {
  test('on Windows, matches git forward-slash output against a native path of another case', () => {
    expect(
      isSameWorktreePath(
        'D:/a/Archon/worktrees/task-x',
        'd:\\a\\archon\\worktrees\\task-x\\',
        win32
      )
    ).toBe(true);
    expect(isSameWorktreePath('D:/a/Archon/worktrees/task-x', 'D:\\a\\Archon\\task-y', win32)).toBe(
      false
    );
  });

  test('on POSIX, case is significant and only lexical normalization applies', () => {
    expect(isSameWorktreePath('/tmp/a/../wt/', '/tmp/wt', posix)).toBe(true);
    expect(isSameWorktreePath('/tmp/WT', '/tmp/wt', posix)).toBe(false);
  });
});

describe('toNativeWorktreePath', () => {
  test('on Windows, turns git forward-slash output into the id create persists', () => {
    const created = win32.join('D:\\a\\Archon', 'worktrees', 'task-x');
    expect(toNativeWorktreePath('D:/a/Archon/worktrees/task-x', win32)).toBe(created);
  });

  test('on POSIX, returns git output byte-identical', () => {
    expect(toNativeWorktreePath('/tmp/archon/worktrees/task-x', posix)).toBe(
      '/tmp/archon/worktrees/task-x'
    );
  });
});

describe('sameWorktreeOnDisk', () => {
  const trackTempRoot = trackTempRoots();

  test('a link path and the real path Git prints name one worktree; another does not', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-same-worktree-')));
    await mkdir(join(root, 'real', 'wt'), { recursive: true });
    await mkdir(join(root, 'other'));
    await symlink(join(root, 'real'), join(root, 'link'), 'junction');
    const listed = join(await realpath(root), 'real', 'wt');

    expect(await sameWorktreeOnDisk(listed, join(root, 'link', 'wt'))).toBe(true);
    // A removed worktree still matches through its existing ancestor.
    expect(await sameWorktreeOnDisk(join(listed, 'gone'), join(root, 'link', 'wt', 'gone'))).toBe(
      true
    );
    expect(await sameWorktreeOnDisk(listed, join(root, 'other'))).toBe(false);
  });
});
