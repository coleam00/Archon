import { describe, test, expect, beforeEach } from 'bun:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execFileAsync } from '@archon/git';
import { setLogLevel } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';

import { assertLinkFilesSupported, linkWorktreeFiles } from './worktree-link';

setLogLevel('silent');

const trackTempRoot = trackTempRoots();
let root: string;
let canonical: string;
let worktree: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', cwd, ...args])).stdout;
}

beforeEach(async () => {
  root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-worktree-link-'))));
  canonical = join(root, 'canonical');
  // The link check only needs git to read the worktree's .gitignore.
  worktree = join(root, 'worktree');
  await mkdir(worktree);
  await git(worktree, 'init', '-q');
  await mkdir(canonical);
});

test('linkFiles is refused on Windows only, and an empty list is not', () => {
  expect(() => assertLinkFilesSupported(['.cache'], 'win32')).toThrow(
    'worktree.linkFiles is not supported on Windows'
  );
  expect(() => assertLinkFilesSupported([], 'win32')).not.toThrow();
  expect(() => assertLinkFilesSupported(undefined, 'win32')).not.toThrow();
  expect(() => assertLinkFilesSupported(['.cache'], 'linux')).not.toThrow();
});

// POSIX symlink semantics; Windows never links (assertLinkFilesSupported).
describe.skipIf(process.platform === 'win32')('linkWorktreeFiles', () => {
  test('links an ignored path to the canonical repo, creating a missing source, and is idempotent', async () => {
    await writeFile(join(worktree, '.gitignore'), '..cache\n');

    expect(await linkWorktreeFiles(canonical, worktree, ['..cache/'])).toEqual([]);
    const link = join(worktree, '..cache');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(join(canonical, '..cache'));
    await writeFile(join(link, 'index.db'), 'shared');
    expect(await readFile(join(canonical, '..cache', 'index.db'), 'utf8')).toBe('shared');

    expect(await linkWorktreeFiles(canonical, worktree, ['..cache'])).toEqual([]);
    expect(await realpath(link)).toBe(join(canonical, '..cache'));
    expect(await git(worktree, 'status', '--porcelain')).toBe('?? .gitignore\n');
  });

  test('leaves an existing destination alone', async () => {
    await writeFile(join(worktree, '.gitignore'), 'logs\n');
    await mkdir(join(canonical, 'logs'));
    await mkdir(join(worktree, 'logs'));
    await writeFile(join(worktree, 'logs', 'own.log'), 'mine');

    expect(await linkWorktreeFiles(canonical, worktree, ['logs'])).toEqual([
      { entry: 'logs', kind: 'path_taken' },
    ]);
    expect((await lstat(join(worktree, 'logs'))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(worktree, 'logs', 'own.log'), 'utf8')).toBe('mine');
  });

  test('removes a link git would not ignore', async () => {
    // A directory-only pattern does not match a symlink, which git sees as a file.
    await writeFile(join(worktree, '.gitignore'), 'cache/\n');
    await mkdir(join(canonical, 'cache'));

    // `absent` has no source in the canonical repo, which earns it no exception.
    expect(await linkWorktreeFiles(canonical, worktree, ['cache/', 'absent'])).toEqual([
      { entry: 'cache/', kind: 'not_ignored', linkRemains: false },
      { entry: 'absent', kind: 'not_ignored', linkRemains: false },
    ]);
    expect(await git(worktree, 'status', '--porcelain')).toBe('?? .gitignore\n');
  });

  test('removes a link when git cannot say whether it is ignored', async () => {
    const notARepo = join(root, 'not-a-repo');
    // An invalid `.git` file also stops git from finding a repository above the temp root.
    await mkdir(notARepo);
    await writeFile(join(notARepo, '.git'), 'broken');

    expect(await linkWorktreeFiles(canonical, notARepo, ['cache'])).toEqual([
      { entry: 'cache', kind: 'ignore_check_failed', linkRemains: false },
    ]);
    expect(await readdir(notARepo)).toEqual(['.git']);
  });

  test('refuses an absolute path and one outside either root, creating nothing', async () => {
    expect(await linkWorktreeFiles(canonical, worktree, ['../escape', '/abs/cache'])).toEqual([
      { entry: '../escape', kind: 'outside_root' },
      { entry: '/abs/cache', kind: 'outside_root' },
    ]);
    expect((await readdir(root)).sort()).toEqual(['canonical', 'worktree']);
    expect(await readdir(canonical)).toEqual([]);
  });
});
