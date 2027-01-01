import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitOf, execFileAsync, toRepoPath } from './index';

const trackTempRoot = trackTempRoots();
const TABLE = '/clone/.git/objects/pack/multi-pack-index';

// Git 2.56 finds objects past a stale table, so the call that fails here fails on every version.
test('a git call that fails in a clone with a stale pack table names the table', async () => {
  const clone = join(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-pack-table-'))), 'clone');
  const packs = join(clone, '.git', 'objects', 'pack');
  await execFileAsync('git', ['init', '-q', clone]);
  const git = async (args: string[], input?: string): Promise<string> =>
    (
      await execFileAsync(
        'git',
        ['-C', clone, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', ...args],
        { input }
      )
    ).stdout.trim();
  await git(['commit', '-q', '--allow-empty', '-m', 'base']);
  await git(['repack', '-q', '-a', '-d']);
  const head = await git(['rev-parse', 'HEAD']);
  const gone = await git(['pack-objects', '-q', join(packs, 'pack')], `${head}\n`);
  await git(['multi-pack-index', 'write']);
  const unreadable = () => git(['ls-tree', 'no-such-name']);
  await expect(unreadable()).rejects.not.toThrow(TABLE);

  for (const file of await readdir(packs))
    if (file.includes(gone)) await rm(join(packs, file), { force: true });
  await expect(unreadable()).rejects.toThrow(TABLE);
  // What git answers in the same clone stays an answer.
  await expect(git(['config', '--get', 'archon.unset'])).rejects.not.toThrow(TABLE);
  expect(await commitOf(toRepoPath(clone), 'no-such-name')).toBeUndefined();
});
