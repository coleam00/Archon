import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, test } from 'bun:test';
import { mkdtemp, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  execFileAsync,
  fetchBranch,
  lastFetchedAt,
  syncRepository,
  toBranchName,
  toRepoPath,
} from './index';

const trackTempRoot = trackTempRoots();
const main = toBranchName('main');
const git = (cwd: string, ...args: string[]) => execFileAsync('git', ['-C', cwd, ...args]);

test('the time of a fetch that moved nothing is kept for every checkout, and a failed fetch leaves it', async () => {
  const root = await realpath(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-fetch-time-'))));
  const upstream = join(root, 'upstream');
  const clone = toRepoPath(join(root, 'clone'));
  const linked = toRepoPath(join(root, 'linked'));
  await execFileAsync('git', ['init', '-q', '-b', 'main', upstream]);
  await git(
    upstream,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'c'
  );

  const fresh = toRepoPath(join(root, 'fresh'));
  await execFileAsync('git', ['init', '-q', '-b', 'main', fresh]);
  await git(fresh, 'remote', 'add', 'origin', upstream);
  expect(await lastFetchedAt(fresh, 'origin', main)).toBeNull();

  // A clone made an hour ago, which is when git's own trace of the branch ends.
  const cloned = Math.floor(Date.now() / 1000) - 3600;
  await execFileAsync('git', ['clone', '-q', upstream, clone], {
    env: {
      ...process.env,
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_COMMITTER_DATE: `${String(cloned)} +0000`,
    },
  });
  expect(await lastFetchedAt(clone, 'origin', main)).toEqual(new Date(cloned * 1000));
  // Names the default branch again and fetches nothing.
  await git(clone, 'remote', 'set-head', 'origin', 'main');
  expect(await lastFetchedAt(clone, 'origin', main)).toEqual(new Date(cloned * 1000));

  await git(clone, 'worktree', 'add', '-q', '-b', 'side', linked);
  const before = Date.now();
  await fetchBranch(linked, 'origin', main);
  const fetched = await lastFetchedAt(clone, 'origin', main);
  expect(fetched?.getTime()).toBeGreaterThanOrEqual(before);

  // A fetch of the whole remote counts for each of its branches.
  const beforeSync = Date.now();
  expect(await syncRepository(clone, main)).toMatchObject({ ok: true });
  const synced = await lastFetchedAt(clone, 'origin', main);
  expect(synced?.getTime()).toBeGreaterThanOrEqual(beforeSync);

  await rename(upstream, `${upstream}-gone`);
  await expect(fetchBranch(clone, 'origin', main)).rejects.toThrow();
  expect(await lastFetchedAt(clone, 'origin', main)).toEqual(synced);
});
