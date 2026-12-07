import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, symlink } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { canonicalPath, sameDirectory } from './canonical-path';
import { removeTempTree, trackTempRoots } from './test-utils';

describe('canonicalPath', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `archon-canon-${String(Date.now())}-${String(Math.random())}`);
    await mkdir(root, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(root);
  });

  test('collapses two spellings of one directory to a single string', async () => {
    // `'junction'` is ignored on POSIX and is the Windows link type that needs no elevation.
    const target = join(root, 'project');
    const link = join(root, 'project-link');
    await mkdir(target);
    await symlink(target, link, 'junction');

    expect(await canonicalPath(link)).toBe(await canonicalPath(target));
  });

  test('is idempotent', async () => {
    const once = await canonicalPath(root);
    expect(await canonicalPath(once)).toBe(once);
  });

  test('expands ~ and makes the result absolute', async () => {
    expect(await canonicalPath('~')).toBe(await canonicalPath(homedir()));
  });

  test('a missing path keeps its name under its real existing ancestor', async () => {
    const target = join(root, 'project');
    const link = join(root, 'project-link');
    await mkdir(target);
    await symlink(target, link, 'junction');
    const real = await realpath(target);

    // A removed checkout still reads as recorded, whichever spelling reached it.
    expect(await canonicalPath(join(link, 'gone', 'deeper'))).toBe(join(real, 'gone', 'deeper'));
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable parent fails instead of standing in for a form it cannot know',
    async () => {
      const locked = join(root, 'locked');
      await mkdir(join(locked, 'inner'), { recursive: true });
      await chmod(locked, 0o000);
      try {
        await expect(canonicalPath(join(locked, 'inner'))).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await chmod(locked, 0o755);
      }
    }
  );
});

describe('sameDirectory', () => {
  const trackTempRoot = trackTempRoots();

  test('a link path and the real path Git prints name one worktree; another does not', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-same-directory-')));
    await mkdir(join(root, 'real', 'wt'), { recursive: true });
    await mkdir(join(root, 'other'));
    await symlink(join(root, 'real'), join(root, 'link'), 'junction');
    const listed = join(await realpath(root), 'real', 'wt');

    expect(await sameDirectory(listed, join(root, 'link', 'wt'))).toBe(true);
    // A removed worktree still matches through its existing ancestor.
    expect(await sameDirectory(join(listed, 'gone'), join(root, 'link', 'wt', 'gone'))).toBe(true);
    expect(await sameDirectory(listed, join(root, 'other'))).toBe(false);
  });
});

describe.skipIf(process.platform !== 'win32')('sameDirectory on Windows', () => {
  test('a drive letter in another case names one directory', async () => {
    const root = await realpath(tmpdir());
    const upper = `${root.charAt(0).toUpperCase()}${root.slice(1)}`;
    const lower = `${root.charAt(0).toLowerCase()}${root.slice(1)}`;
    expect(await sameDirectory(upper, lower)).toBe(true);
    expect(await canonicalPath(lower)).toBe(await canonicalPath(upper));
  });
});
