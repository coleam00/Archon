import { trackTempRoots } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as git from './index';
import {
  removalStoppedPartway,
  runWorktreeCommand,
  type WorktreeCommand,
} from './worktree-command';

const trackTempRoot = trackTempRoots();
const realExec = git.execFileAsync;

let repo: string;
/** The worktree the commands act on; `other` is the one another start is writing. */
let target: string;
let otherCommondir: string;
let execSpy: { mockRestore: () => void } | undefined;

const run = async (...args: string[]): Promise<string> =>
  (await realExec('git', ['-C', repo, ...args])).stdout;
const lockReason = (): Promise<string> =>
  readFile(join(repo, '.git', 'worktrees', 'target', 'locked'), 'utf8').then(
    text => text.trim(),
    () => 'not locked'
  );

beforeEach(async () => {
  const root = await realpath(
    trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-worktree-command-')))
  );
  repo = join(root, 'repo');
  target = join(root, 'target');
  await realExec('git', ['init', '-q', '-b', 'main', repo]);
  await run('config', 'user.name', 't');
  await run('config', 'user.email', 't@t');
  await mkdir(join(repo, 'sub'));
  await writeFile(join(repo, 'sub', 'file'), 'content\n');
  await run('add', '.');
  await run('commit', '-qm', 'init');
  await run('branch', 'spare');
  await run('worktree', 'add', '-q', '-b', 'topic', target);
  await run('worktree', 'add', '-q', '-b', 'other', join(root, 'other'));
  otherCommondir = join(repo, '.git', 'worktrees', 'other', 'commondir');
});

afterEach(() => {
  execSpy?.mockRestore();
  execSpy = undefined;
});

/**
 * Count the git processes that start, and have the first meet a half-written entry: `git
 * worktree add` creates an entry's `commondir` before it writes it.
 */
function halfWriteDuringFirstRun(): { count: number } {
  const runs = { count: 0 };
  execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
    if (++runs.count > 1) return realExec(cmd, args, options);
    const written = await readFile(otherCommondir, 'utf8');
    await writeFile(otherCommondir, '');
    try {
      return await realExec(cmd, args, options);
    } finally {
      await writeFile(otherCommondir, written);
    }
  });
  return runs;
}

interface Case {
  prepare?: () => Promise<unknown>;
  command: () => WorktreeCommand;
  took: (stdout: string) => Promise<void>;
}

const added = (): string => `${target}-added`;
const cases = {
  list: {
    command: () => ({ run: 'list' }),
    took: async stdout => expect(stdout.split('\0')).toContain('branch refs/heads/other'),
  },
  add: {
    command: () => ({ run: 'add', path: added(), checkout: 'spare', lockReason: 'mine' }),
    took: async () => {
      expect(existsSync(join(added(), 'sub', 'file'))).toBe(true);
      expect(await run('worktree', 'list', '--porcelain')).toContain('locked mine');
    },
  },
  lock: {
    command: () => ({ run: 'lock', path: target, reason: 'mine' }),
    took: async () => expect(await lockReason()).toBe('mine'),
  },
  unlock: {
    prepare: () => run('worktree', 'lock', '--reason', 'mine', target),
    command: () => ({ run: 'unlock', path: target }),
    took: async () => expect(await lockReason()).toBe('not locked'),
  },
  remove: {
    prepare: () => run('worktree', 'lock', '--reason', 'mine', target),
    command: () => ({ run: 'remove', path: target, force: 'locked' }),
    took: async () => {
      expect(existsSync(target)).toBe(false);
      expect(await run('worktree', 'list')).not.toContain('[topic]');
    },
  },
  'force-delete-branch': {
    command: () => ({ run: 'force-delete-branch', branch: 'spare' }),
    took: async () => expect(await run('branch', '--list', 'spare')).toBe(''),
  },
  'list-merged-branches': {
    command: () => ({ run: 'list-merged-branches', into: 'main' }),
    took: async stdout => expect(stdout).toContain('spare'),
  },
} satisfies Record<WorktreeCommand['run'], Case>;

describe('runWorktreeCommand', () => {
  test.each(Object.entries<Case>(cases))(
    '%s waits out an entry another start is still writing',
    async (_name, { prepare, command, took }) => {
      await prepare?.();
      const runs = halfWriteDuringFirstRun();

      const stdout = await runWorktreeCommand(repo, command());

      expect(runs.count).toBe(2);
      await took(stdout);
    }
  );

  test('a removal decides its force again before a repeat', async () => {
    const refusal = new Error('new work');
    const answers = [async () => 'locked' as const, () => Promise.reject(refusal)];
    const runs = halfWriteDuringFirstRun();

    const removal = runWorktreeCommand(repo, {
      run: 'remove',
      path: target,
      force: () => answers.shift()?.() ?? Promise.reject(new Error('asked too often')),
    });

    // Unwrapped, so the caller still knows its own refusal by type.
    await expect(removal).rejects.toBe(refusal);
    expect(runs.count).toBe(1);
    expect(existsSync(target)).toBe(true);
  });

  // Windows has no mode that keeps a directory's files, and root ignores the mode.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a removal that got partway runs once and keeps its own error',
    async () => {
      const readOnly = join(target, 'sub');
      await chmod(readOnly, 0o500);
      let runs = 0;
      execSpy = spyOn(git, 'execFileAsync').mockImplementation((...args) => {
        runs++;
        return realExec(...args);
      });
      try {
        const failure = await runWorktreeCommand(repo, {
          run: 'remove',
          path: target,
          force: 'none',
        }).catch((error: unknown) => error);

        expect(runs).toBe(1);
        expect(failure).toBeInstanceOf(git.GitFailure);
        expect((failure as Error).message).toContain('failed to delete');
        expect(removalStoppedPartway(failure)).toBe(true);
      } finally {
        await chmod(readOnly, 0o700);
      }
    }
  );

  test('a refused removal did not stop partway', async () => {
    await writeFile(join(target, 'untracked'), 'work');

    const failure = await runWorktreeCommand(repo, {
      run: 'remove',
      path: target,
      force: 'none',
    }).catch((error: unknown) => error);

    expect(removalStoppedPartway(failure)).toBe(false);
    // Git's own exit, before the repeats wrapped it.
    const refusal = (failure as Error).cause;
    expect(refusal).toBeInstanceOf(git.GitFailure);
    expect(removalStoppedPartway(refusal)).toBe(false);
    expect(existsSync(join(target, 'untracked'))).toBe(true);
  });

  test("a caller's own runner is repeated on git's exit code, whatever error carries it", async () => {
    const calls: string[][] = [];
    const stdout = await runWorktreeCommand(
      {
        path: repo,
        git: async args => {
          calls.push(args);
          if (calls.length === 1) throw Object.assign(new Error('docker exec'), { code: 128 });
          return { stdout: 'listing' };
        },
      },
      { run: 'list' }
    );

    expect(stdout).toBe('listing');
    expect(calls).toEqual([
      ['worktree', 'list', '--porcelain', '-z'],
      ['worktree', 'list', '--porcelain', '-z'],
    ]);
  });
});
