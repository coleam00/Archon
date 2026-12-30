import { describe, test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';

import { copyWorktreeFile, copyWorktreeFiles, validateWorktreeConfig } from '@archon/isolation';

const trackTempRoot = trackTempRoots();

/** A canonical repo holding `.env` and `data/fixtures/a.json`, beside an empty worktree. */
function makeRoots(): { root: string; repo: string; worktree: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'worktree-copy-')));
  const repo = join(root, 'repo');
  const worktree = join(root, 'worktree');
  mkdirSync(join(repo, 'data', 'fixtures'), { recursive: true });
  mkdirSync(worktree);
  writeFileSync(join(repo, '.env'), 'SECRET=1');
  writeFileSync(join(repo, 'data', 'fixtures', 'a.json'), '{}');
  return { root, repo, worktree };
}

describe('copyWorktreeFile', () => {
  test('copies a file into a nested destination it creates', async () => {
    const { repo, worktree } = makeRoots();
    const outcome = await copyWorktreeFile(repo, worktree, {
      source: '.env',
      destination: 'nested/path/.env',
    });
    expect(outcome).toEqual({ kind: 'copied' });
    expect(readFileSync(join(worktree, 'nested', 'path', '.env'), 'utf8')).toBe('SECRET=1');
  });

  test('copies a directory recursively', async () => {
    const { repo, worktree } = makeRoots();
    const outcome = await copyWorktreeFile(repo, worktree, {
      source: 'data/fixtures',
      destination: 'data/fixtures',
    });
    expect(outcome).toEqual({ kind: 'copied' });
    expect(existsSync(join(worktree, 'data', 'fixtures', 'a.json'))).toBe(true);
  });

  test('a missing source is skipped', async () => {
    const { repo, worktree } = makeRoots();
    expect(
      await copyWorktreeFile(repo, worktree, { source: 'absent', destination: 'absent' })
    ).toEqual({ kind: 'missing' });
  });

  test('a failed copy is an outcome with its error code instead of a throw', async () => {
    const { repo, worktree } = makeRoots();
    // A file where the destination's parent directory must go makes mkdir fail.
    writeFileSync(join(worktree, 'nested'), 'in the way');
    expect(
      await copyWorktreeFile(repo, worktree, { source: '.env', destination: 'nested/.env' })
    ).toMatchObject({ kind: 'copy_failed', code: expect.any(String) });
  });

  test.each([
    { source: '../outside.txt', destination: 'stolen.txt' },
    { source: '.env', destination: '../outside-copy.txt' },
  ])('refuses a traversing entry: $source -> $destination', async entry => {
    const { root, repo, worktree } = makeRoots();
    writeFileSync(join(root, 'outside.txt'), 'not the repo');
    expect(await copyWorktreeFile(repo, worktree, entry)).toEqual({ kind: 'outside_root' });
    expect(existsSync(join(worktree, 'stolen.txt'))).toBe(false);
    expect(existsSync(join(root, 'outside-copy.txt'))).toBe(false);
  });

  test('refuses an absolute entry, whether or not the joined path exists', async () => {
    const { repo, worktree } = makeRoots();
    const entries = ['/.env', join(repo, '.env'), '/etc/hosts'];

    expect(await copyWorktreeFiles(repo, worktree, entries)).toEqual({
      copied: [],
      problems: entries.map(entry => ({ entry, kind: 'outside_root' })),
    });
    expect(existsSync(join(worktree, '.env'))).toBe(false);
  });

  test('copies a file whose name starts with two dots', async () => {
    const { repo, worktree } = makeRoots();
    writeFileSync(join(repo, '..cache'), 'cached');
    expect(
      await copyWorktreeFile(repo, worktree, { source: '..cache', destination: '..cache' })
    ).toEqual({ kind: 'copied' });
    expect(readFileSync(join(worktree, '..cache'), 'utf8')).toBe('cached');
  });

  test.each(['.', './', 'data/..'])('refuses %s, which names the whole repository', async path => {
    const { repo, worktree } = makeRoots();
    expect(await copyWorktreeFile(repo, worktree, { source: path, destination: path })).toEqual({
      kind: 'outside_root',
    });
    expect(existsSync(join(worktree, '.env'))).toBe(false);
  });
});

// Validation and copy must read an entry the same way. On POSIX a backslash is part of a
// file name, so `.\\` is a file, not the repository root.
test.skipIf(process.platform === 'win32')(
  'a POSIX file named .\\ passes validation and is copied',
  async () => {
    const { repo, worktree } = makeRoots();
    writeFileSync(join(repo, '.\\'), 'odd');
    expect(() => validateWorktreeConfig({ copyFiles: ['.\\'] })).not.toThrow();
    expect(() => validateWorktreeConfig({ copyFiles: ['.\\'] }, repo)).not.toThrow();
    expect((await copyWorktreeFiles(repo, worktree, ['.\\'])).copied).toHaveLength(1);
    expect(readFileSync(join(worktree, '.\\'), 'utf8')).toBe('odd');
  }
);

describe('copyWorktreeFiles', () => {
  test('returns what it copied and what failed or was refused; a missing source is neither', async () => {
    const { repo, worktree } = makeRoots();
    writeFileSync(join(repo, 'file'), 'x');
    // A directory where the file must go makes the copy fail.
    mkdirSync(join(worktree, 'file'));
    const result = await copyWorktreeFiles(repo, worktree, [
      '.env',
      'absent',
      '../../../etc/passwd',
      'file',
      'data/fixtures',
    ]);
    expect(result).toEqual({
      copied: [
        { source: '.env', destination: '.env' },
        { source: 'data/fixtures', destination: 'data/fixtures' },
      ],
      problems: [
        { entry: '../../../etc/passwd', kind: 'outside_root' },
        { entry: 'file', kind: 'copy_failed', code: expect.any(String) },
      ],
    });
  });
});
