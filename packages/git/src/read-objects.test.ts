import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync, GitFailure } from './index';
import { readObjects } from './read-objects';

const trackTempRoot = trackTempRoots();

const gitIn = async (cwd: string, args: string[], input?: string): Promise<string> =>
  (await execFileAsync('git', args, { cwd, input })).stdout.trim();

const failureOf = async (read: Promise<string>): Promise<GitFailure> => {
  const failure = await read.catch((error: unknown) => error);
  if (!(failure instanceof GitFailure)) throw new Error('expected GitFailure');
  return failure;
};

/**
 * A clone whose objects are all in one pack, and whose pack table looks for HEAD's tree in a
 * second pack that is gone.
 */
async function cloneWithStaleTable(): Promise<{ clone: string; worktree: string; table: string }> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-read-objects-')));
  const clone = join(root, 'clone');
  const worktree = join(root, 'worktree');
  const packs = join(clone, '.git', 'objects', 'pack');
  await gitIn(root, ['init', '-q', clone]);
  await writeFile(join(clone, 'file'), 'content\n');
  await gitIn(clone, ['add', 'file']);
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  await gitIn(clone, [...author, 'commit', '-q', '-m', 'base']);
  await gitIn(clone, ['worktree', 'add', '-q', '--detach', worktree]);
  await gitIn(clone, ['repack', '-q', '-a', '-d']);
  const tree = await gitIn(clone, ['rev-parse', 'HEAD^{tree}']);
  const copy = `pack-${await gitIn(clone, ['pack-objects', '-q', join(packs, 'pack')], `${tree}\n`)}`;
  await gitIn(clone, ['multi-pack-index', 'write', `--preferred-pack=${copy}.idx`]);
  for (const file of await readdir(packs))
    if (file.startsWith(copy)) await rm(join(packs, file), { force: true });
  return { clone, worktree, table: join(packs, 'multi-pack-index') };
}

test('a read that fails on a stale pack table names the table, and works once it is deleted', async () => {
  const { worktree, table } = await cloneWithStaleTable();
  const read = () => readObjects(worktree, ['ls-tree', '--name-only', 'HEAD'], {});

  const failure = await failureOf(read());
  expect(failure.kind).toBe('stale_pack_table');
  expect(failure.message).toContain('/clone/.git/objects/pack/multi-pack-index');

  await rm(table, { force: true });
  expect(await read()).toBe('file\n');
});

test('an object the clone does not have keeps its own failure beside a stale table', async () => {
  const { clone } = await cloneWithStaleTable();
  const absent = '1'.repeat(40);
  const failure = await failureOf(readObjects(clone, ['ls-tree', absent], {}));
  expect(failure.kind).toBe('unclassified');
  expect(failure.message).toContain(absent);
});
