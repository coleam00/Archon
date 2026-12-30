// @archon-test-isolated
import { describe, test, expect, beforeEach } from 'bun:test';
import { removeEnvironment, type RemoveEnvironmentResult } from './remove-environment';
import {
  makeEnvironment,
  mockReadRemovalWork,
  mockWorktreeExists,
  mockDestroy,
  mockMarkDestroyed,
  mockGetById,
  mockLiveRunOwner,
  mockLogger,
  selectedEnvironment,
  resetCleanupMocks,
} from './test-harness';

beforeEach(resetCleanupMocks);

describe('removeEnvironment', () => {
  test('refuses container removal even with force', async () => {
    mockGetById.mockResolvedValue(makeEnvironment({ provider: 'container' }));
    const result = await removeEnvironment(await selectedEnvironment(), {
      discardUncommittedWork: true,
      overrideHolders: true,
    });
    expect(result.outcome).toMatchObject({
      kind: 'refused',
      reason: expect.stringContaining('not a worktree'),
    });
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });

  test('calls destroy with canonicalRepoPath even when directory is missing', async () => {
    mockGetById.mockResolvedValue(
      makeEnvironment({
        working_path: '/path/that/does/not/exist',
        branch_name: 'issue-187',
        metadata: { worktree_branch_created: true },
      })
    );

    const result = await removeEnvironment(await selectedEnvironment());

    expect(mockDestroy).toHaveBeenCalledWith('/path/that/does/not/exist', {
      force: false,
      branchName: 'issue-187',
      canonicalRepoPath: '/workspace/repo',
    });
    expect(mockMarkDestroyed).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-1' }));
    expect(result.worktreeRemoved).toBe(true);
    expect(result.outcome).toEqual({ kind: 'removed' });
  });

  test('retains the active record when provider failure merely claims a missing path', async () => {
    mockGetById.mockResolvedValue(makeEnvironment({ working_path: '/path/exists/but/git/fails' }));
    mockWorktreeExists.mockResolvedValue(true);
    mockDestroy.mockRejectedValueOnce(
      new Error("fatal: cannot change to '/path/exists/but/git/fails': No such file or directory")
    );

    await expect(removeEnvironment(await selectedEnvironment())).rejects.toThrow(
      'No such file or directory'
    );
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });

  test('returns warnings from partial destroy and still marks the record destroyed', async () => {
    mockGetById.mockResolvedValue(makeEnvironment());
    const warning = "Cannot delete branch 'task-1': branch is checked out elsewhere";
    mockDestroy.mockResolvedValueOnce({
      worktreeRemoved: true,
      branchDeleted: false,
      directoryClean: true,
      warnings: [warning],
    });

    const result = await removeEnvironment(await selectedEnvironment());

    expect(result).toEqual({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: false,
      warnings: [warning],
    });
    expect(mockMarkDestroyed).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-1' }));
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { envId: 'env-1', warnings: [warning] },
      'env_partial_cleanup'
    );
  });

  test.each([false, true])(
    'deleteLocalBranch deletes an adopted local branch and a clean removal warns nothing (force=%s)',
    async force => {
      mockGetById.mockResolvedValue(
        makeEnvironment({ branch_name: 'adopted', metadata: { worktree_branch_created: false } })
      );
      const result = await removeEnvironment(await selectedEnvironment(), {
        discardUncommittedWork: force,
        overrideHolders: force,
        deleteLocalBranch: true,
      });
      expect(result.outcome).toEqual({ kind: 'removed' });
      expect(result.warnings).toEqual([]);
      expect(mockDestroy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ branchName: 'adopted' })
      );
      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.anything(), 'env_partial_cleanup');
      expect(mockMarkDestroyed).toHaveBeenCalled();
    }
  );

  test.each([
    {
      label: 'says the environment did not create it',
      metadata: { worktree_branch_created: false },
    },
    { label: 'predates the branch-created key', metadata: {} },
  ])('keeps the branch when the record $label', async ({ metadata }) => {
    mockGetById.mockResolvedValue(
      makeEnvironment({
        working_path: '/workspace/worktrees/operator-branch',
        branch_name: 'operator-branch',
        metadata,
      })
    );

    await removeEnvironment(await selectedEnvironment());

    expect(mockDestroy).toHaveBeenCalledWith('/workspace/worktrees/operator-branch', {
      force: false,
      canonicalRepoPath: '/workspace/repo',
    });
    expect(mockMarkDestroyed).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-1' }));
  });

  test('refuses when the worktree has uncommitted changes without force', async () => {
    mockGetById.mockResolvedValue(makeEnvironment());
    mockWorktreeExists.mockResolvedValue(true);
    mockReadRemovalWork.mockResolvedValue('status');

    const result = await removeEnvironment(await selectedEnvironment());

    expect(mockDestroy).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: { kind: 'refused', work: 'status', reason: 'has uncommitted changes' },
      worktreeRemoved: false,
      branchDeleted: false,
      warnings: [],
    });
  });

  test('a failed removal status query propagates without destroying or marking dirty', async () => {
    mockGetById.mockResolvedValue(makeEnvironment());
    mockWorktreeExists.mockResolvedValue(true);
    const failure = new Error('status unavailable');
    mockReadRemovalWork.mockRejectedValueOnce(failure);

    await expect(removeEnvironment(await selectedEnvironment())).rejects.toBe(failure);
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });

  test('a refusal reason is a closed vocabulary callers can branch on', () => {
    // Callers compare the reasons of a refusal not for work (kept work they tell apart by
    // `work`), so an unlisted one must fail type-check instead of silently missing those branches.
    type RefusalReason = Exclude<
      Extract<RemoveEnvironmentResult['outcome'], { kind: 'refused' }>,
      { work: unknown }
    >['reason'];
    // @ts-expect-error -- not a reason removeEnvironment produces
    const unknown: RefusalReason = 'already removed';
    expect(unknown).toBeDefined();
  });

  test('keeps a checkout something holds when the claim reads it', async () => {
    mockGetById.mockResolvedValue(makeEnvironment());
    mockLiveRunOwner.mockResolvedValue({ id: 'run-late-holder', status: 'running' });

    const result = await removeEnvironment(await selectedEnvironment());

    expect(result.outcome).toEqual({
      kind: 'held',
      reason: 'run run-late is running; checkout kept',
    });
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });

  test.each(['worktreeRemoved', 'directoryClean'] as const)(
    'incomplete %s retains the active isolation record',
    async field => {
      mockGetById.mockResolvedValue(makeEnvironment());
      mockDestroy.mockResolvedValueOnce({
        worktreeRemoved: true,
        directoryClean: true,
        branchDeleted: null,
        warnings: [],
        [field]: false,
      });
      const result = await removeEnvironment(await selectedEnvironment());
      expect(result.outcome.kind).toBe('incomplete');
      expect(mockMarkDestroyed).not.toHaveBeenCalled();
    }
  );
});
