/**
 * The safety scan that decides whether a half-built checkout may be removed.
 *
 * Real Git is needed here: the regression is about how much Git writes to the
 * scan, which a mocked subprocess cannot reproduce.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execFileAsync } from '@archon/git';
import { testTimeout, trackTempRoots } from '@archon/paths/test-utils';

import {
  findUnsafeContent,
  isUnsafeStatusEntry,
  postCheckoutHookExists,
} from './worktree/setup-lock';

const trackTempRoot = trackTempRoots();
let previousGlobalConfig: string | undefined;
let previousSystemConfig: string | undefined;
beforeEach(async () => {
  previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  previousSystemConfig = process.env.GIT_CONFIG_SYSTEM;
  const home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-scan-config-')));
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  process.env.GIT_CONFIG_SYSTEM = join(home, 'gitconfig-system');
});
afterEach(() => {
  if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
  if (previousSystemConfig === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = previousSystemConfig;
});

const git = (cwd: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> =>
  execFileAsync('git', ['-C', cwd, ...args], { timeout: 60_000 });

async function repository(): Promise<string> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-safety-scan-')));
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'config', 'user.email', 'scan@example.com');
  await git(root, 'config', 'user.name', 'scan');
  await writeFile(join(root, 'README.md'), 'base\n');
  await git(root, 'add', 'README.md');
  await git(root, 'commit', '-qm', 'base');
  return root;
}

describe('isUnsafeStatusEntry', () => {
  test('flags a staged deletion', () => {
    expect(isUnsafeStatusEntry('D  README.md')).toBe(true);
  });
});

test('detects Git’s Windows executable hook suffix', async () => {
  const root = await repository();
  await writeFile(join(root, '.git', 'hooks', 'post-checkout.exe'), '');
  expect(await postCheckoutHookExists(root, 'win32')).toBe(true);
  expect(await postCheckoutHookExists(root, 'darwin')).toBe(false);
});

describe('findUnsafeContent', () => {
  test('returns the changes reason for mixed untracked and modified work', async () => {
    const root = await repository();
    await writeFile(join(root, 'notes.txt'), 'draft\n');
    await writeFile(join(root, 'README.md'), 'edited\n');
    expect(await findUnsafeContent(root)).toContain('contains changes');
  });

  test('accepts a checkout whose only difference is a missing tracked file', async () => {
    const root = await repository();
    await rm(join(root, 'README.md'));
    expect(await findUnsafeContent(root)).toBeNull();
  });

  test('does not treat an unreadable index as an absent one', async () => {
    const root = await repository();
    const { stdout: gitDir } = await git(root, 'rev-parse', '--path-format=absolute', '--git-dir');
    const index = join(gitDir.trim(), 'index');
    await rm(index);
    await symlink(index, index);
    await expect(findUnsafeContent(root, true)).rejects.toThrow(/ELOOP|too many/i);
  });

  test(
    "scans clean index output larger than execFile's 1 MiB cap",
    async () => {
      const root = await repository();
      // ~1.16 MB of ls-files output: over the 1 MiB cap execFile used to apply.
      const names = Array.from(
        { length: 9000 },
        (_, index) => `${String(index).padStart(5, '0')}-${'x'.repeat(70)}`
      );
      for (let index = 0; index < names.length; index += 500) {
        await Promise.all(
          names.slice(index, index + 500).map(name => writeFile(join(root, name), ''))
        );
      }
      await git(root, 'add', '-A');
      await git(root, 'commit', '-qm', 'bulk');

      const { stdout: listing } = await execFileAsync(
        'git',
        ['-C', root, 'ls-files', '-v', '--stage', '-z'],
        { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }
      );
      expect(Buffer.byteLength(listing)).toBeGreaterThan(1024 * 1024);
      expect(await findUnsafeContent(root)).toBeNull();
    },
    testTimeout(60_000)
  );

  test(
    'scans tracked-deletion status output larger than the old 1 MiB cap',
    async () => {
      const root = await repository();
      const names = Array.from(
        { length: 16000 },
        (_, index) => `${String(index).padStart(5, '0')}-${'x'.repeat(70)}`
      );
      for (let index = 0; index < names.length; index += 500) {
        await Promise.all(
          names.slice(index, index + 500).map(name => writeFile(join(root, name), ''))
        );
      }
      await git(root, 'add', '-A');
      await git(root, 'commit', '-qm', 'bulk');
      for (let index = 0; index < names.length; index += 500) {
        await Promise.all(names.slice(index, index + 500).map(name => rm(join(root, name))));
      }

      const { stdout: status } = await execFileAsync(
        'git',
        ['-C', root, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored'],
        { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }
      );
      expect(Buffer.byteLength(status)).toBeGreaterThan(1024 * 1024);
      expect(await findUnsafeContent(root)).toBeNull();
    },
    testTimeout(60_000)
  );
});
