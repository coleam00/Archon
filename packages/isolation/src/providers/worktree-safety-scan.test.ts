/**
 * The safety scan that decides whether a half-built checkout may be removed.
 *
 * Real Git is needed here: the regression is about how much Git writes to the
 * scan, which a mocked subprocess cannot reproduce.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execFileAsync } from '@archon/git';
import { testTimeout, trackTempRoots } from '@archon/paths/test-utils';

import {
  findUnsafeContent,
  indexEntryScanner,
  isUnsafeIndexEntry,
  isUnsafeStatusEntry,
  statusScanner,
} from './worktree/setup-lock';

const trackTempRoot = trackTempRoots();
let previousGlobalConfig: string | undefined;
beforeEach(async () => {
  previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-scan-config-')));
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
});
afterEach(() => {
  if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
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

/** One `ls-files -v --stage -z` record. */
const entry = (flag: string, mode: string, path: string): string =>
  `${flag} ${mode} ${'0'.repeat(40)} 0\t${path}`;

describe('isUnsafeIndexEntry', () => {
  test('flags a submodule record behind an ordinary flag', () => {
    expect(isUnsafeIndexEntry(entry('H', '160000', 'sub'))).toBe(true);
  });

  test('flags skip-worktree', () => {
    expect(isUnsafeIndexEntry(entry('S', '100644', 'README.md'))).toBe(true);
  });

  test('flags an assume-unchanged lowercase flag', () => {
    expect(isUnsafeIndexEntry(entry('h', '100644', 'README.md'))).toBe(true);
  });

  test('accepts an ordinary tracked record', () => {
    expect(isUnsafeIndexEntry(entry('H', '100644', 'README.md'))).toBe(false);
  });
});

describe('indexEntryScanner', () => {
  test('judges a record split across chunks once it is complete', () => {
    const scan = indexEntryScanner();
    const safe = `${entry('H', '100644', 'README.md')}\0`;
    const unsafe = `${entry('H', '160000', 'sub')}\0`;
    expect(scan(Buffer.from(safe + unsafe.slice(0, 20)))).toBeNull();
    expect(scan(Buffer.from(unsafe.slice(20)))).toContain('submodules or index flags');
  });

  test('cleans to null when no record is unsafe', () => {
    const scan = indexEntryScanner();
    expect(scan(Buffer.from(`${entry('H', '100644', 'a')}\0`))).toBeNull();
  });
});

describe('statusScanner', () => {
  test('keeps a checkout with a modification, an addition or an ignored file', () => {
    expect(isUnsafeStatusEntry(' M README.md')).toBe(true);
    expect(isUnsafeStatusEntry('?? notes.txt')).toBe(true);
    expect(isUnsafeStatusEntry('!! build/')).toBe(true);
    expect(isUnsafeStatusEntry('D  README.md')).toBe(true);
  });

  test('accepts a tracked file missing from the working tree', () => {
    expect(isUnsafeStatusEntry(' D README.md')).toBe(false);
  });

  test('judges a record split across chunks once it is complete', () => {
    const scan = statusScanner();
    expect(scan(Buffer.from(' D README.md\0 M pack'))).toBeNull();
    expect(scan(Buffer.from('age.json\0'))).toContain('contains changes');
  });

  test('cleans to null for a checkout that only lost tracked files', () => {
    const scan = statusScanner();
    expect(scan(Buffer.from(' D README.md\0 D src/a.ts\0'))).toBeNull();
  });
});

describe('findUnsafeContent', () => {
  test('returns null for a clean checkout', async () => {
    expect(await findUnsafeContent(await repository())).toBeNull();
  });

  test('returns the changes reason for an untracked file', async () => {
    const root = await repository();
    await writeFile(join(root, 'notes.txt'), 'draft\n');
    expect(await findUnsafeContent(root)).toContain('contains changes');
  });

  test('returns the changes reason for a modified tracked file', async () => {
    const root = await repository();
    await writeFile(join(root, 'README.md'), 'edited\n');
    expect(await findUnsafeContent(root)).toContain('contains changes');
  });

  test('accepts a checkout whose only difference is a missing tracked file', async () => {
    const root = await repository();
    await rm(join(root, 'README.md'));
    expect(await findUnsafeContent(root)).toBeNull();
  });

  test('accepts a first checkout that has not written its index yet', async () => {
    const root = await repository();
    const worktree = join(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-half-'))), 'wt');
    await git(root, 'worktree', 'add', '--detach', '-q', worktree);
    const { stdout: gitDir } = await git(
      worktree,
      'rev-parse',
      '--path-format=absolute',
      '--git-dir'
    );
    await rm(join(gitDir.trim(), 'index'));
    // A killed add leaves written files beside unwritten ones, and no index to read them by.
    expect(await findUnsafeContent(worktree)).toBeNull();
  });

  test.each(['--skip-worktree', '--assume-unchanged'])(
    'returns the index reason for %s',
    async flag => {
      const root = await repository();
      await git(root, 'update-index', flag, 'README.md');
      expect(await findUnsafeContent(root)).toContain('submodules or index flags');
    }
  );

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
});
