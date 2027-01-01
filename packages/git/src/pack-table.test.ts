import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from './index';
import { hideBehindStalePackTable } from './test-utils';
import { runWorktreeCommand } from './worktree-command';

const trackTempRoot = trackTempRoots();
const TABLE = '/clone/.git/objects/pack/multi-pack-index';

test('git that cannot find an object names the stale pack table, and works once it is deleted', async () => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-pack-table-')));
  const clone = join(root, 'clone');
  const git = (...args: string[]) =>
    execFileAsync('git', [
      '-C',
      clone,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e.invalid',
      ...args,
    ]);
  await mkdir(join(clone, 'src'), { recursive: true });
  await git('init', '-q');
  await writeFile(join(clone, 'src', 'file'), 'content\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  const table = await hideBehindStalePackTable(clone, ['HEAD:src']);
  const add = () =>
    runWorktreeCommand(clone, {
      run: 'add',
      path: join(root, 'run'),
      checkout: 'HEAD',
      detach: true,
    });

  await expect(git('ls-tree', '-r', 'HEAD')).rejects.toThrow(TABLE);
  await expect(add()).rejects.toThrow(TABLE);
  // An answer in the same clone stays one.
  await expect(git('config', '--get', 'archon.unset')).rejects.not.toThrow(TABLE);

  await rm(table, { force: true });
  await add();
});
