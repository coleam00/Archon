import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, realpath, symlink } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { canonicalPath } from './canonical-path';
import { removeTempTree } from './test-utils';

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
