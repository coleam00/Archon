import { trackTempRoots } from '@archon/paths/test-utils';
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir as realMkdir, realpath, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { saveEnvironment } from './test-fixtures/environment';
import { branch, git, repo, worktree } from './test-fixtures/git-harness';

const trackTempRoot = trackTempRoots();

describe('git utilities', () => {
  describe('Git failure evidence at the process boundary', () => {
    test('a directory without repository markers has a typed cause regardless of its name', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-timeout-not-repository-')));
      const failure = await git
        .execFileAsync('git', ['-C', root, 'status'])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('not_repository');
      expect(failure.code).toBe(128);
      expect(failure.stderr).toContain('not a git repository');
    });

    test.each([
      ['ls-remote', 'https://user:synthetic-secret@127.0.0.1:1/o/r', '127.0.0.1:1/o/r'],
      ['ls-remote', 'up', '@git.invalid'],
      ['fetch', 'login', '@git.invalid'],
      ['push', 'up', '@git.invalid'],
    ])('a failed %s from %s carries no credential', async (command, remote, shown) => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-credential-')));
      await git.execFileAsync('git', ['init', '-q', root]);

      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'remote.up.url',
        GIT_CONFIG_VALUE_0: 'ssh://user:synthetic-secret@git.invalid/o/r',
        GIT_CONFIG_KEY_1: 'remote.login.url',
        GIT_CONFIG_VALUE_1: 'ssh://synthetic-secret@git.invalid/o/r',
        // Like ssh, repeats the login and host it was given.
        GIT_SSH_VARIANT: 'ssh',
        GIT_SSH_COMMAND:
          'refuse() { for arg; do case $arg in *@*) echo "$arg: Permission denied" >&2;; esac; done; exit 255; }; refuse',
      };
      const failure = await git
        .execFileAsync(
          'git',
          ['-C', root, command, remote, ...(command === 'push' ? [':refs/heads/x'] : [])],
          { env }
        )
        .catch((error: unknown) => error);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(Bun.inspect(failure, { depth: 10 })).not.toContain('synthetic-secret');
      expect(failure.stack).not.toContain('synthetic-secret');
      expect(failure.stderr).toContain(shown);
    });

    test('a path that no longer exists reads as absent to repository consumers', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-vanished-')));
      const missing = join(root, 'vanished-worktree');
      for (const args of [['-C', missing, 'status'], ['status']]) {
        const failure = await git
          .execFileAsync('git', args, args[0] === '-C' ? {} : { cwd: missing })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(git.GitFailure);
        if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
        expect(failure.kind).toBe('not_repository');
      }
      expect(await git.getLastCommitDate(worktree(missing))).toBeNull();
      expect(await git.isBranchMerged(repo(missing), branch('topic'), branch('main'))).toBe(false);
      for (const question of [
        () => git.commitOf(worktree(missing), 'main'),
        () => git.isAncestor(worktree(missing), 'main', 'HEAD'),
      ])
        await expect(question()).rejects.toMatchObject({ kind: 'not_repository' });
      expect(await git.isPatchEquivalent(worktree(missing), branch('topic'), 'main')).toBe(false);
      expect(await git.listWorktrees(repo(missing))).toEqual([]);
      expect(await git.hasUncommittedChanges(worktree(missing))).toBe(false);
    });

    test('a bare repository is not reported as absent', async () => {
      const bare = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-bare-')));
      await git.execFileAsync('git', ['init', '-q', '--bare', bare]);
      const failure = await git
        .execFileAsync('git', ['-C', bare, 'status'])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('unclassified');
      expect(failure.code).toBe(128);
    });

    test('an explicit GIT_DIR that Git cannot open is not reported as absent', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-dir-')));
      const failure = await git
        .execFileAsync('git', ['-C', root, 'status'], {
          env: { ...process.env, GIT_DIR: join(root, 'missing-git-dir') },
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('unclassified');
      expect(failure.code).toBe(128);
    });

    test('a repository above GIT_CEILING_DIRECTORIES does not hide absence', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-ceiling-')));
      const ceiling = join(root, 'inner');
      const start = join(ceiling, 'sub');
      await git.execFileAsync('git', ['init', '-q', root]);
      await realMkdir(start, { recursive: true });
      const restoreEnvironment = saveEnvironment('GIT_CEILING_DIRECTORIES');
      process.env.GIT_CEILING_DIRECTORIES = ceiling;
      try {
        expect(await git.findRepoRoot(start)).toBeNull();
      } finally {
        restoreEnvironment();
      }
    });

    test('findRepoRoot refuses a path that does not exist instead of reporting no repository', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-root-')));
      await expect(git.findRepoRoot(join(root, 'missing'))).rejects.toThrow(
        'Failed to find repo root'
      );
    });

    test('invalid global config stays unclassified across repository absence consumers', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-config-')));
      const config = join(root, 'global-config');
      await writeFile(config, '[invalid');
      const restoreEnvironment = saveEnvironment('GIT_CONFIG_GLOBAL');
      process.env.GIT_CONFIG_GLOBAL = config;
      try {
        const failure = await git
          .execFileAsync('git', ['-C', root, 'status'])
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(git.GitFailure);
        if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
        expect(failure.kind).toBe('unclassified');
        expect(failure.code).toBe(128);
        expect(failure.stderr).toContain(config);
        if (failure.stderr === undefined) throw new Error('expected Git stderr');
        for (const inspect of [
          () => git.findRepoRoot(root),
          () => git.listWorktrees(repo(root)),
          () => git.isBranchMerged(repo(root), branch('topic'), branch('main')),
          () => git.isPatchEquivalent(repo(root), branch('topic'), 'main'),
          () =>
            git.isPatchEquivalent(repo(root), branch('topic'), 'main', {
              throwOnExpectedError: true,
            }),
          () => git.commitOf(repo(root), 'main'),
          () => git.isAncestor(repo(root), 'main', 'HEAD'),
          () => git.getLastCommitDate(repo(root)),
        ]) {
          await expect(inspect()).rejects.toThrow(failure.stderr);
        }
        expect(await git.hasUncommittedChanges(repo(root))).toBe(true);
        const sync = await git.syncRepository(repo(root), branch('main'));
        expect(sync.ok).toBe(false);
        if (sync.ok || sync.error.code !== 'unknown')
          throw new Error('expected unknown sync failure');
        expect(sync.error.message).toContain(failure.stderr);
      } finally {
        restoreEnvironment();
      }
    });

    test('symlinked subdirectories preserve repository failures across absence consumers', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-symlink-')));
      const source = join(root, 'source');
      const subdir = join(source, 'nested');
      const link = join(root, 'linked');
      await git.execFileAsync('git', ['init', '-q', source]);
      await realMkdir(subdir);
      await symlink(subdir, link, process.platform === 'win32' ? 'junction' : 'dir');
      await writeFile(join(source, '.git', 'config'), '[invalid');
      const failure = await git
        .execFileAsync('git', ['-C', link, 'status'])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('unclassified');
      expect(failure.code).toBe(128);
      expect(failure.stderr).toContain('config');
      if (failure.stderr === undefined) throw new Error('expected Git stderr');
      for (const inspect of [
        () => git.findRepoRoot(link),
        () => git.listWorktrees(repo(link)),
        () => git.isBranchMerged(repo(link), branch('topic'), branch('main')),
        () => git.isPatchEquivalent(repo(link), branch('topic'), 'main'),
        () => git.commitOf(repo(link), 'main'),
        () => git.isAncestor(repo(link), 'main', 'HEAD'),
        () => git.getLastCommitDate(repo(link)),
      ]) {
        await expect(inspect()).rejects.toThrow(failure.stderr);
      }
      expect(await git.hasUncommittedChanges(repo(link))).toBe(true);
      const sync = await git.syncRepository(repo(link), branch('main'));
      expect(sync.ok).toBe(false);
      if (sync.ok) throw new Error('expected sync failure');
      expect(sync.error.code).toBe('unknown');
      if (sync.error.code !== 'unknown') throw new Error('expected unclassified sync failure');
      expect(sync.error.message).toContain(failure.stderr);
    });

    test('a vendor failure retains stderr and exit code without interpreting colliding text', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-failure-')));
      await git.execFileAsync('git', ['init', '-q', root]);
      const failure = await git
        .execFileAsync('git', [
          '-C',
          root,
          '-c',
          'alias.failure=!printf "permission denied\\nsecond line: timeout\\n" >&2; exit 7',
          'failure',
        ])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('unclassified');
      expect(failure.code).toBe(7);
      expect(failure.stderr).toBe('permission denied\nsecond line: timeout\n');
      expect(failure.message).toContain('exit code 7');
      expect(failure.cause).toBeInstanceOf(Error);
    });

    test('a timed out git invocation uses the process termination signal', async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-git-timeout-')));
      await git.execFileAsync('git', ['init', '-q', root]);
      const failure = await git
        .execFileAsync('git', ['-C', root, '-c', 'alias.wait=!sleep 1', 'wait'], { timeout: 30 })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(git.GitFailure);
      if (!(failure instanceof git.GitFailure)) throw new Error('expected GitFailure');
      expect(failure.kind).toBe('timeout');
      expect(failure.killed).toBe(true);
    });
  });

  test('the branch label reads an unborn branch by name and marks a tag-shadowed one', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-branch-label-')));
    const run = (...args: string[]) => git.execFileAsync('git', ['-C', root, ...args]);
    await git.execFileAsync('git', ['init', '-q', '--initial-branch=main', root]);
    expect(await git.getCurrentBranch(repo(root))).toBe(branch('main'));

    await run(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x'
    );
    await run('tag', 'main');
    expect(await git.getCurrentBranch(repo(root))).toBe(branch('heads/main'));
  });

  test('a worktree list waits out an entry another add is still writing', async () => {
    const root = await realpath(
      trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-half-written-')))
    );
    await git.execFileAsync('git', ['init', '-q', '-b', 'main', root]);
    await git.execFileAsync('git', [
      '-C',
      root,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const checkout = join(root, 'wt');
    await git.execFileAsync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'topic', checkout]);
    // `git worktree add` creates an admin entry's `commondir` before writing it, and a list
    // that reads the empty file exits 128. Emptying it reproduces that state without a race.
    const commondir = join(root, '.git', 'worktrees', 'wt', 'commondir');
    const sibling = join(root, 'sibling');
    await git.execFileAsync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', sibling]);

    // Each reader on its own: the writer finishes only after that reader's first read has
    // met the half-written entry, so only that reader's retry can read the whole list.
    const realExec = git.execFileAsync;
    const exec = spyOn(git, 'execFileAsync');
    async function readAcrossCompletedWrite(read: () => Promise<unknown>): Promise<unknown> {
      await writeFile(commondir, '');
      let failedReads = 0;
      let firstReadFailed = (): void => undefined;
      const firstFailure = new Promise<void>(resolve => {
        firstReadFailed = resolve;
      });
      exec.mockImplementation(async (...args) => {
        try {
          return await realExec(...args);
        } catch (error) {
          if (++failedReads === 1) firstReadFailed();
          throw error;
        }
      });
      const result = read().catch((error: unknown) => error);
      await Promise.race([firstFailure, result]);
      expect(failedReads).toBe(1);
      await writeFile(commondir, '../..\n');
      return result;
    }
    try {
      expect(await readAcrossCompletedWrite(() => git.listWorktrees(repo(root)))).toContainEqual({
        path: worktree(checkout),
        branch: branch('topic'),
      });
      expect(
        await readAcrossCompletedWrite(() => git.readWorktreeRegistration(repo(root), checkout))
      ).toEqual({ lockReason: null });
      const canonical = await readAcrossCompletedWrite(() => git.getCanonicalRepoPath(sibling));
      // Git prints forward slashes on Windows.
      expect(git.toNativeWorktreePath(String(canonical))).toBe(root);
    } finally {
      exec.mockRestore();
    }
  });

  describe('unclassified Git failures', () => {
    test('clone and sync preserve unclassified evidence when paths resemble error labels', async () => {
      const failure = new git.GitFailure(
        'unclassified',
        'git -C /no space/404-target failed',
        Object.assign(new Error('config failure'), {
          code: 128,
          stderr: 'fatal: bad config line 1\noriginal stderr',
        })
      );
      const exec = spyOn(git, 'execFileAsync').mockRejectedValue(failure);
      try {
        const results = [
          await git.cloneRepository('https://example.com/repo.git', repo('/404-target')),
          await git.syncRepository(repo('/no space'), branch('main')),
        ];
        for (const result of results) {
          expect(result.ok).toBe(false);
          if (result.ok || result.error.code !== 'unknown')
            throw new Error('expected unclassified GitResult');
          expect(result.error.message).toContain('bad config line 1\noriginal stderr');
          expect(result.error.message).toContain('exit code 128');
        }
      } finally {
        exec.mockRestore();
      }
    });

    test('vendor prose cannot suppress failed operations', async () => {
      const failure = new git.GitFailure(
        'unclassified',
        'not a git repository; unknown revision; no such file; nothing to commit; No such remote; pathspec',
        Object.assign(new Error('hook failed'), { code: 128, stderr: 'original evidence' })
      );
      const exec = spyOn(git, 'execFileAsync').mockRejectedValue(failure);
      try {
        const calls = [
          () => git.findRepoRoot('/repo'),
          () => git.isBranchMerged(repo('/repo'), branch('feature'), branch('main')),
          () => git.isPatchEquivalent(repo('/repo'), branch('feature'), 'main'),
          () => git.getLastCommitDate(repo('/repo')),
        ];
        for (const call of calls) {
          const error = await call().catch((error: unknown) => error);
          expect(error).toBeInstanceOf(Error);
          // A command that was repeated reports its attempts around git's own failure.
          let cause = (error as Error).cause;
          while (cause instanceof Error && !(cause instanceof git.GitFailure)) cause = cause.cause;
          expect(cause).toBe(failure);
        }
      } finally {
        exec.mockRestore();
      }
    });
  });
});
