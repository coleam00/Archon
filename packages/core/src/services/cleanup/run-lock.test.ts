// @archon-test-isolated
import { trackTempRoots } from '@archon/paths/test-utils';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as git from '@archon/git';
import { sweepRemoteTips } from './run-lock';

const trackTempRoot = trackTempRoots();
const realExec = git.execFileAsync;

const run = async (cwd: string, ...args: string[]): Promise<string> =>
  (await realExec('git', ['-C', cwd, ...args])).stdout.trim();
const commit = (cwd: string): Promise<string> =>
  run(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c');

// A failed read keeps every environment of the repository until the next sweep.
test('a sweep reads the remote tips past a worktree entry another start is still writing', async () => {
  const root = await realpath(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-tips-'))));
  const upstream = join(root, 'upstream');
  const clone = git.toRepoPath(join(root, 'clone'));
  await realExec('git', ['init', '-q', '-b', 'main', upstream]);
  await commit(upstream);
  await realExec('git', ['clone', '-q', upstream, clone]);
  await run(clone, 'worktree', 'add', '-q', '-b', 'other', join(root, 'other'));
  await commit(upstream);
  const upstreamHead = await run(upstream, 'rev-parse', 'HEAD');

  // `git worktree add` creates an entry's `commondir` before it writes it.
  const commondir = join(clone, '.git', 'worktrees', 'other', 'commondir');
  const written = await readFile(commondir, 'utf8');
  let fetches = 0;
  const execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
    if (!args.includes('fetch') || ++fetches > 1) return realExec(cmd, args, options);
    await writeFile(commondir, '');
    try {
      return await realExec(cmd, args, options);
    } finally {
      await writeFile(commondir, written);
    }
  });
  try {
    const tips = await sweepRemoteTips()(clone);

    expect(fetches).toBe(2);
    expect(new Set(tips.commits)).toEqual(new Set([upstreamHead]));
    expect(await run(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(upstreamHead);
  } finally {
    execSpy.mockRestore();
  }
});
