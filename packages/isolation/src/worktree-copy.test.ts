import { describe, test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';

import { copyWorktreeFile, copyWorktreeFiles, isPathWithinRoot } from '@archon/isolation';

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

describe('isPathWithinRoot', () => {
  test.each([
    ['.env', true],
    ['src/config/.env', true],
    ['src/../config/.env', true],
    ['', true],
    // An absolute file path is joined under the root, not read as absolute.
    ['/etc/passwd', true],
    ['../other/.env', false],
    ['src/../../../etc/passwd', false],
    // Windows-style separators: normalize handles them on every platform.
    ['src\\config\\.env', true],
    ['..\\other\\.env', false],
  ])('%s stays within the root: %s', (filePath, expected) => {
    expect(isPathWithinRoot('/repo', filePath)).toBe(expected);
  });
});

describe('copyWorktreeFile', () => {
  test('copies a file into a nested destination it creates', async () => {
    const { repo, worktree } = makeRoots();
    const copied = await copyWorktreeFile(repo, worktree, {
      source: '.env',
      destination: 'nested/path/.env',
    });
    expect(copied).toBe(true);
    expect(readFileSync(join(worktree, 'nested', 'path', '.env'), 'utf8')).toBe('SECRET=1');
  });

  test('copies a directory recursively', async () => {
    const { repo, worktree } = makeRoots();
    const copied = await copyWorktreeFile(repo, worktree, {
      source: 'data/fixtures',
      destination: 'data/fixtures',
    });
    expect(copied).toBe(true);
    expect(existsSync(join(worktree, 'data', 'fixtures', 'a.json'))).toBe(true);
  });

  test('a missing source is skipped', async () => {
    const { repo, worktree } = makeRoots();
    expect(
      await copyWorktreeFile(repo, worktree, { source: 'absent', destination: 'absent' })
    ).toBe(false);
  });

  test('a failed copy returns false instead of throwing', async () => {
    const { repo, worktree } = makeRoots();
    // A file where the destination's parent directory must go makes mkdir fail.
    writeFileSync(join(worktree, 'nested'), 'in the way');
    expect(
      await copyWorktreeFile(repo, worktree, { source: '.env', destination: 'nested/.env' })
    ).toBe(false);
  });

  test.each([
    { source: '../outside.txt', destination: 'stolen.txt' },
    { source: '.env', destination: '../outside-copy.txt' },
  ])('refuses a traversing entry: $source -> $destination', async entry => {
    const { root, repo, worktree } = makeRoots();
    writeFileSync(join(root, 'outside.txt'), 'not the repo');
    expect(await copyWorktreeFile(repo, worktree, entry)).toBe(false);
    expect(existsSync(join(worktree, 'stolen.txt'))).toBe(false);
    expect(existsSync(join(root, 'outside-copy.txt'))).toBe(false);
  });
});

describe('copyWorktreeFiles', () => {
  test('returns only the entries it copied, skipping missing and traversing ones', async () => {
    const { repo, worktree } = makeRoots();
    const copied = await copyWorktreeFiles(repo, worktree, [
      '.env',
      'absent',
      '../../../etc/passwd',
      'data/fixtures',
    ]);
    expect(copied).toEqual([
      { source: '.env', destination: '.env' },
      { source: 'data/fixtures', destination: 'data/fixtures' },
    ]);
  });
});
