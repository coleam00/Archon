import { trackTempRoots } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, realpath, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as git from './index';

const trackTempRoot = trackTempRoots();
const realExec = git.execFileAsync;

let clone: git.RepoPath;
/** The upstream's newest commit, which the clone does not have. */
let upstreamHead: string;
let otherCommondir: string;
let execSpy: { mockRestore: () => void } | undefined;

const run = async (cwd: string, ...args: string[]): Promise<string> =>
  (await realExec('git', ['-C', cwd, ...args])).stdout.trim();
const commit = (cwd: string): Promise<string> =>
  run(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c');

beforeEach(async () => {
  const root = await realpath(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-fetch-'))));
  const upstream = join(root, 'upstream');
  clone = git.toRepoPath(join(root, 'clone'));
  await realExec('git', ['init', '-q', '-b', 'main', upstream]);
  await commit(upstream);
  await realExec('git', ['clone', '-q', upstream, clone]);
  await run(clone, 'branch', 'behind');
  await run(clone, 'worktree', 'add', '-q', '-b', 'other', join(root, 'other'));
  otherCommondir = join(clone, '.git', 'worktrees', 'other', 'commondir');
  await commit(upstream);
  upstreamHead = await run(upstream, 'rev-parse', 'HEAD');
});

afterEach(() => {
  execSpy?.mockRestore();
  execSpy = undefined;
});

/**
 * Record how each fetch ended (0, or its exit code), and have the first meet a half-written
 * entry when `halfWritten`: `git worktree add` creates an entry's `commondir` before it writes it.
 */
function watchFetches({ halfWritten }: { halfWritten: boolean }): unknown[] {
  const exits: unknown[] = [];
  execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
    if (!args.includes('fetch')) return realExec(cmd, args, options);
    const written = await readFile(otherCommondir, 'utf8');
    if (halfWritten && exits.length === 0) await writeFile(otherCommondir, '');
    try {
      const result = await realExec(cmd, args, options);
      exits.push(0);
      return result;
    } catch (error) {
      exits.push((error as git.GitFailure).code);
      throw error;
    } finally {
      await writeFile(otherCommondir, written);
    }
  });
  return exits;
}

describe('fetchWithRetry', () => {
  test('a fetch from a remote waits out an entry another start is still writing', async () => {
    const exits = watchFetches({ halfWritten: true });

    await git.fetchWithRetry(clone, ['origin']);

    expect(exits).toEqual([1, 0]);
    expect(await run(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(upstreamHead);
  });

  test('a fetch that writes a local branch waits it out on exit 128 as well', async () => {
    await run(clone, 'fetch', '-q', 'origin');
    const exits = watchFetches({ halfWritten: true });

    await git.fetchWithRetry(clone, ['.', 'refs/remotes/origin/main:refs/heads/behind'], {
      writesLocalBranch: true,
    });

    expect(exits).toEqual([128, 0]);
    expect(await run(clone, 'rev-parse', 'refs/heads/behind')).toBe(upstreamHead);
  });

  test('isRevCoveredBy waits it out when the head is only on the remote', async () => {
    const exits = watchFetches({ halfWritten: true });

    expect(await git.isRevCoveredBy(clone, 'refs/heads/main', upstreamHead, 'origin')).toBe(true);

    expect(exits).toEqual([1, 0]);
  });

  test("a missing remote is called once and keeps git's own error", async () => {
    const exits = watchFetches({ halfWritten: false });

    const failure = await git.fetchWithRetry(clone, ['nowhere']).catch((error: unknown) => error);

    expect(exits).toEqual([128]);
    expect(failure).toBeInstanceOf(git.GitFailure);
    expect((failure as Error).message).toContain("'nowhere' does not appear to be a git");
  });

  test("a caller's own runner is repeated on git's exit code, whatever error carries it", async () => {
    const calls: string[][] = [];
    await git.fetchWithRetry(
      {
        path: clone,
        git: async args => {
          calls.push(args);
          if (calls.length === 1) throw Object.assign(new Error('exited 1'), { code: 1 });
          return { stdout: '' };
        },
      },
      ['--quiet', 'origin']
    );

    expect(calls).toEqual([
      ['fetch', '--quiet', 'origin'],
      ['fetch', '--quiet', 'origin'],
    ]);
  });
});
