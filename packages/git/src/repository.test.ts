import { trackTempRoots } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import { mkdtemp, mkdir as realMkdir, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { output, branch, clearLogger, git, mockLogger, repo } from './test-fixtures/git-harness';

const trackTempRoot = trackTempRoots();

describe('git utilities', () => {
  let execSpy: Mock<typeof git.execFileAsync>;
  beforeEach(() => {
    execSpy = spyOn(git, 'execFileAsync');
  });
  afterEach(() => {
    execSpy.mockRestore();
  });

  describe('chooseRemote', () => {
    test('returns origin when it exists among multiple remotes', async () => {
      execSpy.mockResolvedValue(output('upstream\norigin\n'));

      expect(await git.chooseRemote(repo('/workspace/repo'))).toEqual({
        kind: 'remote',
        name: 'origin',
      });
    });

    test('returns sole remote when only one is configured', async () => {
      execSpy.mockResolvedValue(output('mar\n'));

      expect(await git.chooseRemote(repo('/workspace/repo'))).toEqual({
        kind: 'remote',
        name: 'mar',
      });
    });

    test('reports an ambiguous choice when multiple non-origin remotes exist', async () => {
      execSpy.mockResolvedValue(output('jan\nfeb\nmar\n'));

      expect(await git.chooseRemote(repo('/workspace/repo'))).toEqual({
        kind: 'ambiguous',
        remotes: ['jan', 'feb', 'mar'],
      });
      expect(await git.getDefaultRemote(repo('/workspace/repo'))).toBeNull();
    });

    test('reports none when no remotes are configured', async () => {
      execSpy.mockResolvedValue(output());

      expect(await git.chooseRemote(repo('/workspace/repo'))).toEqual({ kind: 'none' });
      expect(await git.getDefaultRemote(repo('/workspace/repo'))).toBeNull();
    });

    test('propagates git errors instead of swallowing them', async () => {
      execSpy.mockRejectedValue(new Error('not a git repository'));

      await expect(git.chooseRemote(repo('/workspace/repo'))).rejects.toThrow(
        'not a git repository'
      );
    });

    test('handles CRLF line endings from git output', async () => {
      execSpy.mockResolvedValue(output('origin\r\nupstream\r\n'));

      expect(await git.chooseRemote(repo('/workspace/repo'))).toEqual({
        kind: 'remote',
        name: 'origin',
      });
    });
  });

  describe('syncRepository', () => {
    /** A clean checkout of `main` that is behind `<remote>/main`. */
    const behindCheckout =
      (remote: string): typeof git.execFileAsync =>
      async (_cmd, args) => {
        if (args.includes('symbolic-ref')) return output('refs/heads/main\n');
        if (args.includes('rev-parse'))
          return output(args.includes(`${remote}/main`) ? 'def67890\n' : 'abc12345\n');
        return output();
      };

    test('fetches and fast-forwards', async () => {
      execSpy.mockImplementation(behindCheckout('origin'));

      expect(await git.syncRepository(repo('/workspace/repo'), branch('main'))).toEqual({
        ok: true,
        value: undefined,
      });
      expect(execSpy).toHaveBeenCalledWith('git', ['-C', '/workspace/repo', 'fetch', 'origin'], {
        timeout: 60000,
      });
      expect(execSpy).toHaveBeenCalledWith(
        'git',
        ['-C', '/workspace/repo', 'merge', '--ff-only', 'origin/main'],
        { timeout: 30000 }
      );
    });

    test('keeps an unpushed commit and a tracked edit', async () => {
      execSpy.mockRestore();
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-sync-repository-')));
      const remote = join(root, 'remote');
      const clone = join(root, 'clone');
      const run = async (cwd: string, ...args: string[]): Promise<string> =>
        (await git.execFileAsync('git', ['-C', cwd, ...args])).stdout.trim();
      const identify = async (cwd: string): Promise<void> => {
        await run(cwd, 'config', 'user.name', 'Archon Test');
        await run(cwd, 'config', 'user.email', 'test@example.com');
        await run(cwd, 'config', 'commit.gpgsign', 'false');
      };
      await run(root, 'init', '-q', '-b', 'main', remote);
      await identify(remote);
      await writeFile(join(remote, 'tracked'), 'base');
      await run(remote, 'add', 'tracked');
      await run(remote, 'commit', '-qm', 'base');
      await run(root, 'clone', '-q', remote, clone);
      await identify(clone);
      await run(clone, 'commit', '--allow-empty', '-qm', 'unpushed');
      const unpushed = await run(clone, 'rev-parse', 'HEAD');
      await writeFile(join(clone, 'tracked'), 'edited');
      await run(remote, 'commit', '--allow-empty', '-qm', 'remote advance');

      expect(await git.syncRepository(repo(clone), branch('main'))).toEqual({
        ok: true,
        value: undefined,
      });

      expect(await run(clone, 'rev-parse', 'main')).toBe(unpushed);
      expect(await readFile(join(clone, 'tracked'), 'utf8')).toBe('edited');
    });

    test('reports contention without retrying or moving the checkout', async () => {
      const raceError = Object.assign(
        new Error(
          "error: cannot lock ref 'refs/remotes/origin/main'\n (unable to update local ref)"
        ),
        { stderr: 'unable to update local ref' }
      );
      execSpy.mockRejectedValue(raceError);

      const result = await git.syncRepository(repo('/workspace/repo'), branch('main'));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unknown');
        expect(JSON.stringify(result.error)).toContain('cannot lock ref');
      }
      const fetches = execSpy.mock.calls.filter(([, args]) => args[2] === 'fetch');
      expect(fetches).toHaveLength(1);
      const merges = execSpy.mock.calls.filter(([, args]) => args.includes('merge'));
      expect(merges).toHaveLength(0);
    });

    test('attempts an unclassified fetch failure once', async () => {
      const authError = Object.assign(new Error('fatal: Authentication failed for repo'), {
        stderr: 'authentication failed',
      });
      execSpy.mockRejectedValue(authError);

      const result = await git.syncRepository(repo('/workspace/repo'), branch('main'));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unknown');
      }
      const fetches = execSpy.mock.calls.filter(([, args]) => args[2] === 'fetch');
      expect(fetches).toHaveLength(1);
    });

    test('fetches and fast-forwards using a custom remote', async () => {
      execSpy.mockImplementation(behindCheckout('upstream'));

      expect(await git.syncRepository(repo('/workspace/repo'), branch('main'), 'upstream')).toEqual(
        { ok: true, value: undefined }
      );
      expect(execSpy).toHaveBeenCalledWith('git', ['-C', '/workspace/repo', 'fetch', 'upstream'], {
        timeout: 60000,
      });
      expect(execSpy).toHaveBeenCalledWith(
        'git',
        ['-C', '/workspace/repo', 'merge', '--ff-only', 'upstream/main'],
        { timeout: 30000 }
      );
    });

    test('returns not_a_repo for a structured non-repository failure', async () => {
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));
      expect(await git.syncRepository(repo('/workspace/repo'), branch('main'))).toEqual({
        ok: false,
        error: { code: 'not_a_repo', path: '/workspace/repo' },
      });
    });

    test.each([
      [
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
        { code: 'permission_denied', path: '/workspace/repo' },
      ],
      [
        'fatal: write error: No space left on device\n',
        { code: 'no_space', path: '/workspace/repo' },
      ],
    ] as const)('maps fetch stderr %j to its guidance', async (stderr, error) => {
      execSpy.mockRejectedValue(
        Object.assign(new Error('git fetch failed'), { code: 128, stderr })
      );

      expect(await git.syncRepository(repo('/workspace/repo'), branch('main'))).toEqual({
        ok: false,
        error,
      });
    });

    test('returns git text when a fetch reports a missing repository over SSH', async () => {
      const stderr =
        'ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
      execSpy.mockRejectedValue(
        new git.GitFailure(
          'unclassified',
          'git fetch failed',
          Object.assign(new Error('git exited'), { code: 128, stderr })
        )
      );

      expect(await git.syncRepository(repo('/workspace/repo'), branch('main'))).toEqual({
        ok: false,
        error: {
          code: 'unknown',
          message: `Fetch failed: git fetch failed (exit code 128)\n${stderr}`,
          publicReason: 'repository not found',
        },
      });
    });

    test('returns branch_not_found when the remote branch is missing after the fetch', async () => {
      execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('origin/nonexistent')) {
          throw Object.assign(new Error('git rev-parse failed'), {
            code: 128,
            stderr:
              "fatal: ambiguous argument 'origin/nonexistent': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n",
          });
        }
        return output();
      });

      expect(await git.syncRepository(repo('/workspace/repo'), branch('nonexistent'))).toEqual({
        ok: false,
        error: { code: 'branch_not_found', branch: 'nonexistent' },
      });
    });

    test('keeps text-only fetch auth failures unclassified', async () => {
      // Only stderr classifies; the same line in the message alone must not.
      execSpy.mockRejectedValue(
        new Error("fatal: Authentication failed for 'https://github.com/owner/repo.git/'")
      );

      const result = await git.syncRepository(repo('/workspace/repo'), branch('main'));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unknown');
      }
    });

    test('keeps text-only fetch disk failures unclassified', async () => {
      execSpy.mockRejectedValue(new Error('error: no space left on device'));

      const result = await git.syncRepository(repo('/workspace/repo'), branch('main'));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unknown');
      }
    });

    test('keeps text-only checkout failures unclassified', async () => {
      execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('fetch')) {
          return output();
        }
        if (args.includes('origin/nonexistent')) {
          throw new Error("fatal: ambiguous argument 'origin/nonexistent': unknown revision");
        }
        return output();
      });

      const result = await git.syncRepository(repo('/workspace/repo'), branch('nonexistent'));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unknown');
      }
    });
  });

  describe('findRepoRoot', () => {
    test('returns repo root path', async () => {
      execSpy.mockResolvedValue(output('/workspace/repo\n'));

      expect(await git.findRepoRoot('/workspace/repo/src')).toBe(repo('/workspace/repo'));
    });

    test('returns null for a structured non-repository failure', async () => {
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));
      expect(await git.findRepoRoot(tmpdir())).toBeNull();
    });

    for (const stderr of [
      'fatal: bad config line 1',
      'fatal: not a git repository: /missing/gitdir',
    ]) {
      test(`preserves ${stderr} even when the path mentions non-repository detection`, async () => {
        const failure = Object.assign(new Error('git -C /not a git repository rev-parse failed'), {
          stderr,
        });
        execSpy.mockRejectedValue(failure);
        const error = await git.findRepoRoot('/not a git repository').catch(error => error);
        expect(error).toBeInstanceOf(Error);
        expect(error.cause).toBe(failure);
      });
    }

    test('throws and logs an unexpected failure on an existing path', async () => {
      clearLogger();
      execSpy.mockRejectedValue(new Error('fatal: permission denied'));

      await expect(git.findRepoRoot(tmpdir())).rejects.toThrow('Failed to find repo root');
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ startPath: tmpdir() }),
        'find_repo_root_failed'
      );
    });

    test('refuses a missing path without an error-level log', async () => {
      clearLogger();
      const missing = join(tmpdir(), 'archon-find-repo-root-missing', 'nope');
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));

      await expect(git.findRepoRoot(missing)).rejects.toThrow('Failed to find repo root');
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('listChildRepos', () => {
    let root: string;
    beforeEach(async () => {
      root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-childrepos-test-')));
    });

    test('lists immediate child directories that contain .git, sorted', async () => {
      await realMkdir(join(root, 'svc-a', '.git'), { recursive: true });
      await realMkdir(join(root, 'svc-b', '.git'), { recursive: true });
      await realMkdir(join(root, 'docs'), { recursive: true });
      await realMkdir(join(root, 'svc-c'), { recursive: true });
      await writeFile(join(root, 'svc-c', '.git'), 'gitdir: /elsewhere\n');

      expect(await git.listChildRepos(root)).toEqual(['svc-a', 'svc-b', 'svc-c']);
    });

    test('returns empty array when no child repos exist', async () => {
      await realMkdir(join(root, 'plain-a'), { recursive: true });
      await realMkdir(join(root, 'plain-b'), { recursive: true });

      expect(await git.listChildRepos(root)).toEqual([]);
    });

    test('does not recurse into nested repos', async () => {
      await realMkdir(join(root, 'svc-a', '.git'), { recursive: true });
      await realMkdir(join(root, 'svc-a', 'inner', '.git'), { recursive: true });

      expect(await git.listChildRepos(root)).toEqual(['svc-a']);
    });

    test('returns empty array for an unreadable/nonexistent root (never throws)', async () => {
      expect(await git.listChildRepos(join(root, 'does-not-exist'))).toEqual([]);
    });
  });
});
