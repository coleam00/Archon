// @archon-test-isolated
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { withBranchLaunchSource } from './branch-launch-source';

let root: string;
const previousHome = process.env.ARCHON_HOME;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-branch-source-'));
  process.env.ARCHON_HOME = join(root, 'home');
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  await writeFile(join(root, 'model.txt'), 'provider-a');
  await git(['add', 'model.txt']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
  await git(['checkout', '-qb', 'adopted']);
  await writeFile(join(root, 'model.txt'), 'provider-b');
  await git(['add', 'model.txt']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'branch']);
  await git(['checkout', '-q', 'main']);
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
  await removeTempTree(root);
});
async function git(args: string[]) {
  return (await execFileAsync('git', args, { cwd: root })).stdout;
}

async function addDefinitions(config = 'worktree:\n  baseBranch: main\n') {
  await git(['checkout', '-q', 'adopted']);
  await mkdir(join(root, '.archon'));
  await writeFile(join(root, '.archon/config.yaml'), config);
}

async function prepareBranch(check: (snapshot: string) => Promise<void>) {
  await git(['add', '.']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'definitions']);
  await git(['checkout', '-q', 'main']);
  await withBranchLaunchSource(root, 'adopted', check);
}

test('standard branch admission omits unrelated tracked files', async () => {
  await addDefinitions();
  await mkdir(join(root, '.archon/commands'));
  await writeFile(join(root, '.archon/commands/test.md'), 'command');
  await prepareBranch(async snapshot => {
    expect(await readdir(snapshot)).toEqual(['.archon']);
    expect(await readFile(join(snapshot, '.archon/commands/test.md'), 'utf8')).toBe('command');
  });
});

test('a regular file named .archon retains the full snapshot', async () => {
  await git(['checkout', '-q', 'adopted']);
  await writeFile(join(root, '.archon'), 'plain file');
  await prepareBranch(async snapshot => {
    expect(await readFile(join(snapshot, '.archon'), 'utf8')).toBe('plain file');
    expect(await readFile(join(snapshot, 'model.txt'), 'utf8')).toBe('provider-b');
  });
});

test('a gitlink named .archon retains the full snapshot', async () => {
  await git(['checkout', '-q', 'adopted']);
  await mkdir(join(root, '.archon'));
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  await git(['update-index', '--add', '--cacheinfo', '160000', commit, '.archon']);
  await prepareBranch(async snapshot => {
    expect(await readFile(join(snapshot, 'model.txt'), 'utf8')).toBe('provider-b');
  });
});

test('the adopted config can name a command folder outside .archon', async () => {
  await addDefinitions('commands:\n  folder: custom\n');
  await mkdir(join(root, 'custom'));
  await writeFile(join(root, 'custom/test.md'), 'command');
  await prepareBranch(async snapshot => {
    expect(await readFile(join(snapshot, 'custom/test.md'), 'utf8')).toBe('command');
  });
});

test('a root pack retains its whole source tree', async () => {
  await addDefinitions();
  await writeFile(join(root, 'archon-plugin.json'), '{}');
  await prepareBranch(async snapshot => {
    expect(await readFile(join(snapshot, 'model.txt'), 'utf8')).toBe('provider-b');
  });
});

test.skipIf(process.platform === 'win32')('links under .archon retain their targets', async () => {
  await addDefinitions();
  await symlink('../model.txt', join(root, '.archon/link'));
  await prepareBranch(async snapshot => {
    expect(await readFile(join(snapshot, '.archon/link'), 'utf8')).toBe('provider-b');
  });
});

test.each([false, true])(
  'exports the adopted graph without changing refs or worktrees and cleans up (failure=%s)',
  async failure => {
    const refs = await git(['show-ref']);
    const worktrees = await git(['worktree', 'list', '--porcelain']);
    let snapshotPath = '';
    const prepare = withBranchLaunchSource(root, 'adopted', async snapshot => {
      snapshotPath = snapshot;
      expect(await readFile(join(snapshot, 'model.txt'), 'utf8')).toBe('provider-b');
      expect(await readFile(join(root, 'model.txt'), 'utf8')).toBe('provider-a');
      if (failure) throw new Error('credential refusal');
      return 'prepared-b';
    });
    if (failure) await expect(prepare).rejects.toThrow('credential refusal');
    else expect(await prepare).toBe('prepared-b');
    await expect(readFile(join(snapshotPath, 'model.txt'))).rejects.toThrow();
    expect(await readdir(join(root, 'home', 'temp'))).toEqual([]);
    expect(await git(['show-ref'])).toBe(refs);
    expect(await git(['worktree', 'list', '--porcelain'])).toBe(worktrees);
    expect(await git(['status', '--porcelain', '--untracked-files=no'])).toBe('');
  }
);
