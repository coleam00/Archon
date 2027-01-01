import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import { GIT_TIMEOUT_MS } from './git-timeouts';
import { readContentLanding } from './content-landing';
import { clearLogger, output, branch, git, mockLogger, repo } from './test-fixtures/git-harness';

describe('git utilities', () => {
  beforeEach(clearLogger);
  let execSpy: Mock<typeof git.execFileAsync>;
  beforeEach(() => {
    execSpy = spyOn(git, 'execFileAsync');
  });
  afterEach(() => {
    execSpy.mockRestore();
  });

  describe('getUniqueCommitCount', () => {
    test('returns zero when all tip commits are reachable from surviving refs', async () => {
      execSpy
        .mockResolvedValueOnce(
          output(
            'refs/heads/feature/auth\nrefs/heads/dev\nrefs/remotes/origin/feature/auth\nrefs/remotes/origin/dev\nrefs/tags/v1.0.0\n'
          )
        )
        .mockResolvedValueOnce(output());

      expect(
        await git.getUniqueCommitCount(
          repo('/workspace/repo'),
          branch('feature/auth'),
          'origin',
          null
        )
      ).toBe(0);
      expect(execSpy).toHaveBeenNthCalledWith(
        1,
        'git',
        [
          '-C',
          '/workspace/repo',
          'for-each-ref',
          '--format=%(refname)',
          'refs/heads',
          'refs/remotes',
          'refs/tags',
        ],
        expect.any(Object)
      );
      expect(execSpy).toHaveBeenNthCalledWith(
        2,
        'git',
        [
          '-C',
          '/workspace/repo',
          'rev-list',
          'feature/auth',
          '--not',
          'refs/heads/dev',
          'refs/remotes/origin/dev',
          'refs/tags/v1.0.0',
        ],
        expect.any(Object)
      );
    });

    test('counts commits reachable only from the candidate branch', async () => {
      execSpy
        .mockResolvedValueOnce(output('refs/heads/feature/auth\nrefs/heads/dev\n'))
        .mockResolvedValueOnce(output('abc123\ndef456\n\n'));

      expect(
        await git.getUniqueCommitCount(
          repo('/workspace/repo'),
          branch('feature/auth'),
          'origin',
          null
        )
      ).toBe(2);
    });

    test('excludes the configured remote counterpart but retains other remotes and tags', async () => {
      execSpy
        .mockResolvedValueOnce(
          output(
            'refs/heads/feature/auth\nrefs/remotes/upstream/feature/auth\nrefs/remotes/origin/feature/auth\nrefs/tags/reviewed\n'
          )
        )
        .mockResolvedValueOnce(output('abc123\n'));

      await git.getUniqueCommitCount(
        repo('/workspace/repo'),
        branch('feature/auth'),
        'upstream',
        null
      );

      expect(execSpy).toHaveBeenNthCalledWith(
        2,
        'git',
        [
          '-C',
          '/workspace/repo',
          'rev-list',
          'feature/auth',
          '--not',
          'refs/remotes/origin/feature/auth',
          'refs/tags/reviewed',
        ],
        expect.any(Object)
      );
    });

    test('discounts only the local branch when there is no remote', async () => {
      execSpy
        .mockResolvedValueOnce(
          output('refs/heads/feature/auth\nrefs/heads/dev\nrefs/remotes/fork/feature/auth\n')
        )
        .mockResolvedValueOnce(output());

      await git.getUniqueCommitCount(repo('/workspace/repo'), branch('feature/auth'), null, null);

      expect(execSpy).toHaveBeenNthCalledWith(
        2,
        'git',
        [
          '-C',
          '/workspace/repo',
          'rev-list',
          'feature/auth',
          '--not',
          'refs/heads/dev',
          'refs/remotes/fork/feature/auth',
        ],
        expect.any(Object)
      );
    });

    test("counts the worktree's HEAD with the branch, since a detached one can be ahead", async () => {
      execSpy
        .mockResolvedValueOnce(output('refs/heads/feature/auth\nrefs/heads/dev\n'))
        .mockResolvedValueOnce(output('abc123\n'));

      expect(
        await git.getUniqueCommitCount(
          repo('/workspace/repo'),
          branch('feature/auth'),
          null,
          git.toWorktreePath('/workspace/worktree')
        )
      ).toBe(1);
      expect(execSpy).toHaveBeenNthCalledWith(
        2,
        'git',
        [
          '-C',
          '/workspace/worktree',
          'rev-list',
          'feature/auth',
          'HEAD',
          '--not',
          'refs/heads/dev',
        ],
        expect.any(Object)
      );
    });

    test('checks the full candidate history when no refs survive deletion', async () => {
      execSpy
        .mockResolvedValueOnce(
          output('refs/heads/feature/auth\nrefs/remotes/origin/feature/auth\n')
        )
        .mockResolvedValueOnce(output('abc123\ndef456\n'));

      expect(
        await git.getUniqueCommitCount(
          repo('/workspace/repo'),
          branch('feature/auth'),
          'origin',
          null
        )
      ).toBe(2);
      expect(execSpy).toHaveBeenNthCalledWith(
        2,
        'git',
        ['-C', '/workspace/repo', 'rev-list', 'feature/auth', '--not'],
        expect.any(Object)
      );
    });

    test('rejects when Git cannot enumerate refs', async () => {
      execSpy.mockRejectedValueOnce(new Error('fatal: not a git repository'));

      await expect(
        git.getUniqueCommitCount(repo('/workspace/repo'), branch('feature/auth'), 'origin', null)
      ).rejects.toThrow(
        'Failed to count unique commits for feature/auth: fatal: not a git repository'
      );
    });
  });

  describe('isBranchMerged', () => {
    test('returns true when branch is merged', async () => {
      execSpy.mockResolvedValue(output('  feature-branch\n* main\n  other-branch\n'));

      expect(
        await git.isBranchMerged(repo('/workspace/repo'), branch('feature-branch'), branch('main'))
      ).toBe(true);
    });

    test('returns false when branch is not merged', async () => {
      execSpy.mockResolvedValue(output('* main\n  other-branch\n'));

      expect(
        await git.isBranchMerged(repo('/workspace/repo'), branch('feature-branch'), branch('main'))
      ).toBe(false);
    });

    test('returns false on expected errors (not a git repo)', async () => {
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));

      expect(
        await git.isBranchMerged(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).toBe(false);
    });

    test('throws and logs on unexpected errors', async () => {
      execSpy.mockRejectedValue(new Error('fatal: permission denied'));

      await expect(
        git.isBranchMerged(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).rejects.toThrow('Failed to check if feature is merged into main');
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          repoPath: '/workspace/repo',
          branchName: 'feature',
          mainBranch: 'main',
        }),
        'branch_merge_check_failed'
      );
    });

    test('uses provided mainBranch parameter', async () => {
      execSpy.mockResolvedValue(output('* develop\n  feature\n'));

      const result = await git.isBranchMerged(
        repo('/workspace/repo'),
        branch('feature'),
        branch('develop')
      );

      expect(execSpy).toHaveBeenCalledWith(
        'git',
        ['-C', '/workspace/repo', 'branch', '--merged', 'develop'],
        { timeout: GIT_TIMEOUT_MS }
      );
      expect(result).toBe(true);
    });

    test('strips current-branch marker (*) from output', async () => {
      execSpy.mockResolvedValue(output('* main\n  feature\n'));

      expect(
        await git.isBranchMerged(repo('/workspace/repo'), branch('main'), branch('main'))
      ).toBe(true);
    });
  });

  describe('isPatchEquivalent', () => {
    test.each([
      ['returns true when all cherry lines start with -', '- abc123\n- def456\n', true],
      ['returns false when any cherry line starts with +', '- abc123\n+ def456\n', false],
      ['returns true for empty cherry output', '', true],
    ] as const)('%s', async (_name, stdout, expected) => {
      execSpy.mockResolvedValueOnce(output(stdout)).mockResolvedValue(output(''));
      expect(
        await git.isPatchEquivalent(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).toBe(expected);
    });

    test('propagates failure to inspect merge commits after cherry reports equivalence', async () => {
      execSpy.mockResolvedValueOnce(output('- abc123\n'));
      execSpy.mockRejectedValueOnce(new Error('merge history unavailable'));
      await expect(
        git.isPatchEquivalent(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).rejects.toThrow('merge history unavailable');
    });

    test('returns false on expected errors (not a git repo)', async () => {
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));
      expect(
        await git.isPatchEquivalent(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).toBe(false);
    });

    test('throws expected errors when the caller needs proof of the comparison', async () => {
      execSpy.mockRejectedValue(new Error('fatal: unknown revision origin/main'));

      await expect(
        git.isPatchEquivalent(repo('/workspace/repo'), branch('feature'), 'origin/main', {
          throwOnExpectedError: true,
        })
      ).rejects.toThrow('Failed to check if feature is patch-equivalent to origin/main');
    });

    test('throws on unexpected errors', async () => {
      execSpy.mockRejectedValue(new Error('fatal: permission denied'));
      await expect(
        git.isPatchEquivalent(repo('/workspace/repo'), branch('feature'), branch('main'))
      ).rejects.toThrow('Failed to check if feature is patch-equivalent to main');
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ branchName: 'feature', baseRef: 'main' }),
        'branch.patch_equivalent_check_failed'
      );
    });
  });

  describe('getLastCommitDate', () => {
    test('returns valid date from git log output', async () => {
      execSpy.mockResolvedValue(output('2024-01-15 10:30:00 +0000\n'));

      const result = await git.getLastCommitDate(repo('/workspace/repo'));
      expect(result).toBeInstanceOf(Date);
      expect(result!.getFullYear()).toBe(2024);
    });

    test('returns null on expected errors (not a git repo)', async () => {
      execSpy.mockRejectedValue(new git.GitFailure('not_repository', 'arbitrary wording'));

      expect(await git.getLastCommitDate(repo('/workspace/repo'))).toBeNull();
    });

    test('returns null on expected errors (no commits)', async () => {
      execSpy.mockRejectedValueOnce(new git.GitFailure('unclassified', 'log failed'));
      execSpy.mockRejectedValueOnce(
        new git.GitFailure(
          'unclassified',
          'unborn HEAD',
          Object.assign(new Error('no HEAD'), { code: 1 })
        )
      );

      expect(await git.getLastCommitDate(repo('/workspace/repo'))).toBeNull();
    });

    test('throws and logs on unexpected errors', async () => {
      execSpy.mockRejectedValue(new Error('fatal: permission denied'));

      await expect(git.getLastCommitDate(repo('/workspace/repo'))).rejects.toThrow(
        'Failed to get last commit date for /workspace/repo'
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ workingPath: '/workspace/repo' }),
        'last_commit_date_check_failed'
      );
    });

    test('returns null for empty git log output', async () => {
      execSpy.mockResolvedValue(output());

      expect(await git.getLastCommitDate(repo('/workspace/repo'))).toBeNull();
    });

    test('returns null and warns for invalid date format', async () => {
      execSpy.mockResolvedValue(output('not-a-date\n'));

      expect(await git.getLastCommitDate(repo('/workspace/repo'))).toBeNull();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workingPath: '/workspace/repo', rawDate: 'not-a-date' }),
        'invalid_commit_date_format'
      );
    });
  });

  describe('isAncestor', () => {
    const answer = () => git.isAncestor(repo('/repo'), 'origin/dev', 'HEAD');

    test('is true when git exits 0', async () => {
      execSpy.mockResolvedValue(output());
      expect(await answer()).toBe(true);
    });

    test('is false only when git exits 1', async () => {
      execSpy.mockRejectedValue(
        new git.GitFailure('unclassified', 'no', Object.assign(new Error(''), { code: 1 }))
      );
      expect(await answer()).toBe(false);
    });

    test.each([
      new git.GitFailure('not_repository', 'arbitrary wording'),
      new git.GitFailure('timeout', 'slow', Object.assign(new Error(''), { code: 1 })),
      new git.GitFailure('unclassified', 'bad', Object.assign(new Error(''), { code: 128 })),
    ])('throws what git failed with: $kind', async failure => {
      execSpy.mockRejectedValue(failure);
      expect(await answer().catch((error: unknown) => error)).toBe(failure);
    });
  });

  // Real exit codes of `merge-tree --write-tree --no-messages`: 129 before Git 2.38.
  test.each([
    { code: 129, landing: 'unsupported' },
    { code: 1, landing: 'conflict' },
  ] as const)('readContentLanding reads merge-tree exit $code as $landing', async expected => {
    execSpy.mockImplementation(async (_cmd, args) => {
      const mergeTree = args.indexOf('merge-tree');
      if (mergeTree >= 0) {
        // Git before 2.38 reads three arguments as its older form, where `--write-tree` is a
        // bad revision (128). Only a flag it does not know makes it say so (129).
        const olderForm = expected.code === 129 && args.length - mergeTree - 1 === 3;
        throw Object.assign(new Error('merge-tree'), { code: olderForm ? 128 : expected.code });
      }
      return output(args.includes('merge-base') ? 'fork\n' : `${args.at(-1)}\n`);
    });
    expect(await readContentLanding(repo('/repo'), 'feature', 'origin/dev')).toBe(expected.landing);
  });
});
