/** Removing a worktree Archon created, then its local branch. */
import {
  errno,
  execSpy,
  getCanonicalRepoPathSpy,
  localBranchExistsSpy,
  lstatOf,
  mockAccess,
  mockLstat,
  mockReadFile,
  mockRm,
  ranGit,
  readWorktreeRegistrationSpy,
  REPO,
  resetWorktreeMocks,
  unlockWorktreeSpy,
} from './worktree-test-fixture';
import { describe, test, expect, beforeEach, spyOn } from 'bun:test';
import * as git from '@archon/git';
import { WorktreeUncommittedChangesError } from '../errors';
import { WorktreeProvider } from './worktree';

const provider = new WorktreeProvider();
const WORKTREE = git.toWorktreePath('/workspace/worktrees/repo/feature-branch');
const BRANCH = git.toBranchName('feature-branch');
const ownedDestroyOptions = { canonicalRepoPath: REPO, creationId: 'test-creation' };
const removeSafeDirectorySpy = spyOn(git, 'removeSafeDirectory');

// A registered checkout that carries this creation's proof and its safe.directory
// marker, and is gone once removed.
beforeEach(() => {
  resetWorktreeMocks();
  removeSafeDirectorySpy.mockReset().mockResolvedValue(undefined);
  mockAccess.mockImplementation(async () => {
    if (ranGit('remove')) throw errno('ENOENT');
  });
  mockReadFile.mockResolvedValue('test-creation');
  readWorktreeRegistrationSpy.mockResolvedValueOnce({ lockReason: null });
});

type Leftover = 'directory' | 'dangling link';
/** Git removal leaves `entry` at the checkout path: `lstat` sees it, `access` follows a link to nothing. */
const leaveAfterRemoval = (entry: Leftover): void => {
  if (entry === 'directory') mockAccess.mockResolvedValue(undefined);
  mockLstat.mockResolvedValue(lstatOf(entry === 'directory' ? entry : 'link'));
};

/** The checkout is already gone from disk and from git. */
const alreadyRemoved = (): void => {
  mockAccess.mockRejectedValueOnce(errno('ENOENT', 'ENOENT: no such file or directory'));
  readWorktreeRegistrationSpy.mockReset().mockResolvedValue(null);
};

/** Make the git command containing `token` fail with `error`. */
const failGit = (
  token: string,
  error: Error,
  extra: (args: string[]) => string = () => ''
): void => {
  execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
    if (args.includes(token)) throw error;
    return { stdout: extra(args), stderr: '' };
  });
};

describe('ownership and removal', () => {
  test('dirty status refuses removal and branch cleanup', async () => {
    execSpy.mockResolvedValueOnce({ stdout: ' M tracked\0', stderr: '' });
    await expect(
      provider.destroy('/workspace/wt', { ...ownedDestroyOptions, branchName: BRANCH })
    ).rejects.toBeInstanceOf(WorktreeUncommittedChangesError);
    expect(ranGit('remove')).toBe(false);
    expect(ranGit('branch')).toBe(false);
    expect(mockRm).not.toHaveBeenCalled();
  });

  test('status errors propagate unchanged without removal', async () => {
    const failure = new Error('status could not be modified');
    execSpy.mockRejectedValueOnce(failure);
    await expect(provider.destroy('/workspace/wt', ownedDestroyOptions)).rejects.toBe(failure);
    expect(ranGit('remove')).toBe(false);
    expect(mockRm).not.toHaveBeenCalled();
  });

  test.each([{ force: true }, { removeLocked: true }])(
    'explicit destructive options skip status: %j',
    async flags => {
      await provider.destroy('/workspace/wt', { ...ownedDestroyOptions, ...flags });
      expect(ranGit('status')).toBe(false);
    }
  );

  test('removes only the checkout when no branch is named', async () => {
    getCanonicalRepoPathSpy.mockResolvedValue(REPO);

    const result = await provider.destroy(WORKTREE, ownedDestroyOptions);

    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['-C', '/workspace/repo', 'worktree', 'remove', WORKTREE]),
      expect.any(Object)
    );
    expect(ranGit('-D')).toBe(false);
    expect(result).toEqual({
      worktreeRemoved: true,
      branchDeleted: null,
      directoryClean: true,
      warnings: [],
    });
  });

  test('force removal deletes the local branch too', async () => {
    getCanonicalRepoPathSpy.mockResolvedValue(REPO);

    const result = await provider.destroy(WORKTREE, {
      ...ownedDestroyOptions,
      force: true,
      branchName: BRANCH,
    });

    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['-C', '/workspace/repo', 'worktree', 'remove', '--force', WORKTREE]),
      expect.any(Object)
    );
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      ['-C', '/workspace/repo', 'branch', '-D', 'feature-branch'],
      expect.any(Object)
    );
    expect(result).toEqual({
      worktreeRemoved: true,
      branchDeleted: true,
      directoryClean: true,
      warnings: [],
    });
  });

  test('keeps a durable external Git directory anchor when the linked checkout is supplied', async () => {
    const worktreePath = git.toWorktreePath('/workspace/external-linked');
    const branchName = git.toBranchName('external-linked');
    getCanonicalRepoPathSpy.mockRejectedValue(
      new git.CanonicalRepoPathUnavailableError(worktreePath, '/metadata/repository')
    );

    const result = await provider.destroy(worktreePath, {
      ...ownedDestroyOptions,
      branchName,
      canonicalRepoPath: git.toRepoPath(worktreePath),
    });

    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['-C', '/metadata/repository', 'worktree', 'remove', worktreePath]),
      expect.any(Object)
    );
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      ['-C', '/metadata/repository', 'branch', '-D', branchName],
      expect.any(Object)
    );
    expect(result.branchDeleted).toBe(true);
  });

  test('refuses an unregistered checkout without issuing removal or branch deletion', async () => {
    readWorktreeRegistrationSpy.mockReset().mockResolvedValue(null);
    await expect(
      provider.destroy('/workspace/wt', { ...ownedDestroyOptions, force: true, branchName: BRANCH })
    ).rejects.toThrow('not registered');
    expect(execSpy).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
  });

  test('does not mistake a dangling symlink for an absent checkout', async () => {
    mockLstat.mockResolvedValue(lstatOf('link'));
    await expect(provider.destroy('/workspace/wt')).rejects.toThrow('creation proof');
    expect(execSpy).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
  });

  test('re-throws non-ENOENT errors from access check', async () => {
    mockAccess.mockRejectedValueOnce(errno('EACCES', 'EACCES: permission denied'));

    await expect(provider.destroy(WORKTREE, ownedDestroyOptions)).rejects.toThrow(
      'EACCES: permission denied'
    );
    expect(execSpy).not.toHaveBeenCalled();
  });

  test.each(['is not a working tree', 'fatal: cannot remove: You have local modifications'])(
    'propagates a Git removal error mentioning %s without deleting files or branches',
    async message => {
      const failure = new Error(message);
      execSpy.mockResolvedValueOnce({ stdout: '', stderr: '' }).mockRejectedValueOnce(failure);
      await expect(
        provider.destroy('/workspace/wt', { ...ownedDestroyOptions, branchName: BRANCH })
      ).rejects.toBe(failure);
      expect(mockRm).not.toHaveBeenCalled();
      expect(ranGit('branch')).toBe(false);
    }
  );

  test.each<Leftover>(['directory', 'dangling link'])(
    'retains a %s left after removal, keeps its safe.directory entry and skips branch cleanup',
    async entry => {
      leaveAfterRemoval(entry);
      const result = await provider.destroy('/workspace/wt', {
        ...ownedDestroyOptions,
        branchName: BRANCH,
      });
      expect(result.worktreeRemoved).toBe(true);
      expect(result.directoryClean).toBe(false);
      expect(result.warnings.join(' ')).toContain('Retained directory at /workspace/wt');
      expect(mockRm).not.toHaveBeenCalled();
      expect(removeSafeDirectorySpy).not.toHaveBeenCalled();
      expect(ranGit('branch')).toBe(false);
    }
  );
});

const release = () =>
  provider.destroy(WORKTREE, {
    ...ownedDestroyOptions,
    guardedRemoval: { creationId: 'test-creation', beforeRemove: async () => {} },
  });

describe('a removal that Git fails', () => {
  /** Git fails the removal with `code`; what is at the path stays until `rm` deletes it. */
  const failRemoval = (code: number): Error => {
    const failure = Object.assign(new Error('failed to delete'), { code });
    failGit('remove', failure);
    mockAccess.mockImplementation(async () => {
      if (mockRm.mock.calls.length > 0) throw errno('ENOENT');
    });
    return failure;
  };
  const destroy = () => provider.destroy(WORKTREE, { ...ownedDestroyOptions, branchName: BRANCH });

  test('is finished when Git stopped partway and unregistered the worktree', async () => {
    failRemoval(255);

    expect(await destroy()).toEqual({
      worktreeRemoved: true,
      branchDeleted: true,
      directoryClean: true,
      warnings: [],
    });
    expect(mockRm).toHaveBeenCalledWith(WORKTREE, { recursive: true, force: true });
  });

  test('deletes nothing while Git still registers the worktree', async () => {
    const failure = failRemoval(255);
    readWorktreeRegistrationSpy.mockResolvedValue({ lockReason: null });

    await expect(destroy()).rejects.toBe(failure);
    expect(mockRm).not.toHaveBeenCalled();
    expect(ranGit('branch')).toBe(false);
  });

  test('deletes nothing when the registration cannot be read', async () => {
    failRemoval(255);
    readWorktreeRegistrationSpy.mockRejectedValue(new Error('list failed'));

    await expect(destroy()).rejects.toThrow('Could not check whether Git still tracks');
    expect(mockRm).not.toHaveBeenCalled();
    expect(ranGit('branch')).toBe(false);
  });

  // Someone else unregistered the worktree after our proof: what is there now is not proven ours.
  test('deletes nothing when Git refused, even with the worktree unregistered', async () => {
    failRemoval(128);

    await expect(destroy()).rejects.toThrow('failed to delete');
    expect(mockRm).not.toHaveBeenCalled();
    expect(ranGit('branch')).toBe(false);
  });

  test('reports a rest it could not delete and keeps the branch', async () => {
    failRemoval(255);
    mockAccess.mockResolvedValue(undefined);
    mockRm.mockRejectedValue(errno('EPERM'));

    const result = await destroy();

    expect(result).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: null,
      directoryClean: false,
      warnings: [expect.stringContaining(`delete ${WORKTREE} by hand`)],
    });
    expect(ranGit('branch')).toBe(false);
    expect(removeSafeDirectorySpy).not.toHaveBeenCalled();
  });

  test('is finished under the release lock too', async () => {
    failRemoval(255);
    readWorktreeRegistrationSpy.mockReset().mockResolvedValue(null);

    expect(await release()).toMatchObject({ directoryClean: true, warnings: [] });
    expect(mockRm).toHaveBeenCalledTimes(1);
    expect(unlockWorktreeSpy).not.toHaveBeenCalled();
  });

  test('drops the release lock while Git still registers the worktree', async () => {
    const failure = failRemoval(255);

    await expect(release()).rejects.toBe(failure);
    expect(mockRm).not.toHaveBeenCalled();
    expect(unlockWorktreeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('guarded release', () => {
  test('drops the safe.directory entry once the checkout is gone', async () => {
    const result = await release();

    expect(ranGit('remove')).toBe(true);
    expect(result.directoryClean).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(removeSafeDirectorySpy).toHaveBeenCalledTimes(1);
  });

  test('retains a dangling link left at the path and keeps its safe.directory entry', async () => {
    leaveAfterRemoval('dangling link');

    const result = await release();

    expect(result.worktreeRemoved).toBe(true);
    expect(result.directoryClean).toBe(false);
    expect(result.warnings.join(' ')).toContain(`Retained directory at ${WORKTREE}`);
    expect(mockRm).not.toHaveBeenCalled();
    expect(removeSafeDirectorySpy).not.toHaveBeenCalled();
  });
});

describe('a checkout that is already gone', () => {
  test('skips branch cleanup with a warning when no canonicalRepoPath is given', async () => {
    alreadyRemoved();

    const result = await provider.destroy(WORKTREE, {
      creationId: 'test-creation',
      branchName: BRANCH,
    });

    expect(execSpy).not.toHaveBeenCalled();
    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBeNull();
    expect(result.warnings).toHaveLength(1);
  });

  test('still deletes the local branch through canonicalRepoPath', async () => {
    alreadyRemoved();

    const result = await provider.destroy(WORKTREE, {
      ...ownedDestroyOptions,
      branchName: BRANCH,
    });

    expect(ranGit('remove')).toBe(false);
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      ['-C', '/workspace/repo', 'branch', '-D', 'feature-branch'],
      expect.any(Object)
    );
    expect(result.worktreeRemoved).toBe(true); // Already gone counts as removed
    expect(result.branchDeleted).toBe(true);
  });
});

describe('branch cleanup', () => {
  beforeEach(() => {
    getCanonicalRepoPathSpy.mockResolvedValue(REPO);
  });

  const destroyBranch = () =>
    provider.destroy(WORKTREE, { ...ownedDestroyOptions, branchName: BRANCH });

  test('a local branch that is already gone counts as deleted', async () => {
    // Git's wording is ignored; the branch's absence afterwards decides.
    failGit('-D', new Error('error: branch not found'));

    const result = await destroyBranch();

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(true);
    expect(result.warnings).toHaveLength(0);
  });

  test('failed local deletion cannot hide a surviving ref behind not-found prose', async () => {
    failGit(
      '-D',
      Object.assign(new Error('branch not found; remote ref does not exist'), {
        stderr: "couldn't find remote ref; did not match any branch",
      })
    );
    localBranchExistsSpy.mockResolvedValue(true);

    const result = await destroyBranch();

    expect(result.branchDeleted).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('feature-branch');
  });
});
