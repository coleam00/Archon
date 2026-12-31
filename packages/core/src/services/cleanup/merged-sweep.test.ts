// @archon-test-isolated
import { describe, test, expect, beforeEach } from 'bun:test';
import { GitFailure } from '@archon/git';
import type * as Isolation from '@archon/isolation';
import { runScheduledCleanup } from '../cleanup-service';
import { cleanupMergedWorktrees } from './merged-sweep';
import type { CleanupOperationResult } from './reports';
import { NO_MERGE_REMOTE_REASON } from './merge-verdict';
import { setOpenPullRequestSource } from '../open-pull-requests';
import {
  mockChooseRemote,
  NO_PR,
  daysAgo,
  sweptWorktreeEnv,
  scheduledSweepFinds,
  mockGetLastCommitDate,
  prAt,
  worktreeEnv,
  makeEnvironmentWithAge,
  mockReadRemovalWork,
  mockWorktreeExists,
  mockGetDefaultBranch,
  mockIsBranchMerged,
  mockIsPatchEquivalent,
  mockLocalBranchExists,
  mockIsRevCoveredBy,
  mockDestroy,
  mockGetPrState,
  mockGetPrsForCommit,
  mockGithubRemote,
  mockCommitOf,
  mockLiveRunOwner,
  mockGetById,
  mockLoadRepoConfig,
  mockInspectRemoteBranch,
  mockIsWorktreeRegistered,
  mockLogger,
  mergedSweepFinds,
  resetCleanupMocks,
  sweepMerged,
  mockCheckoutExists,
} from './test-harness';

beforeEach(resetCleanupMocks);

describe('cleanupMergedWorktrees', () => {
  test('continues merged cleanup when the settled owner query fails for one environment', async () => {
    mergedSweepFinds(...['before', 'broken', 'after'].map(name => worktreeEnv(name)));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    // Only `broken` has an owner: a failed run whose settled read fails.
    mockLiveRunOwner.mockImplementation(async (envId, release) => {
      if (envId !== 'env-broken') return null;
      if (release) throw new Error('settled owner query failed');
      return { id: 'failed-run', status: 'failed' };
    });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toEqual(['before', 'after']);
    expect(result.errors).toEqual([{ branchName: 'broken', error: 'settled owner query failed' }]);
    expect(result.releasedFailedRuns).toEqual([]);
  });

  test.each(['throw', 'worktreeRemoved', 'directoryClean'] as const)(
    'merged cleanup records %s as an error and continues',
    async failure => {
      const envs = ['broken', 'later'].map(branch =>
        makeEnvironmentWithAge({
          ...worktreeEnv(branch),
          created_by_platform: 'slack',
          days_since_activity: 30,
        })
      );
      mergedSweepFinds(...envs);
      mockGetPrState.mockResolvedValue(prAt('MERGED'));
      if (failure === 'throw') mockDestroy.mockRejectedValueOnce(new Error('removal refused'));
      else
        mockDestroy.mockResolvedValueOnce({
          worktreeRemoved: true,
          directoryClean: true,
          branchDeleted: null,
          warnings: [],
          [failure]: false,
        });
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual(['later']);
      expect(result.skipped).toEqual([]);
      expect(result.errors).toEqual([
        {
          branchName: 'broken',
          error:
            failure === 'throw'
              ? 'removal refused'
              : 'filesystem removal incomplete; environment remains active',
        },
      ]);
    }
  );

  test.each(['ancestry', 'patch', 'closed'] as const)(
    '%s evidence authorizes removal when every tip is covered',
    async evidence => {
      mergedSweepFinds(worktreeEnv('unproven'));
      mockWorktreeExists.mockResolvedValue(true);
      mockIsBranchMerged.mockResolvedValue(evidence === 'ancestry');
      mockIsPatchEquivalent.mockResolvedValue(evidence !== 'closed');
      mockGetPrState.mockResolvedValue(evidence === 'closed' ? prAt('CLOSED') : NO_PR);
      const result = await sweepMerged('codebase-1', '/workspace/repo', {
        includeClosed: true,
      });
      expect(result.removed).toEqual(['unproven']);
      expect(result.skipped).toEqual([]);
      expect(mockDestroy).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['ancestry', 'patch'] as const)(
    '%s proof for the branch cannot discard an uncovered worktree HEAD',
    async evidence => {
      mergedSweepFinds(worktreeEnv('split'));
      mockWorktreeExists.mockResolvedValue(true);
      mockIsBranchMerged.mockResolvedValue(evidence === 'ancestry');
      mockIsPatchEquivalent.mockImplementation(async (_path, rev) => rev !== 'HEAD');
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );

  test('uses the configured base and remote for Git integration', async () => {
    mergedSweepFinds(worktreeEnv('integrated'));
    mockLoadRepoConfig.mockResolvedValue({ worktree: { baseBranch: 'dev', remote: 'upstream' } });
    mockIsBranchMerged.mockResolvedValue(true);
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual(['integrated']);
    expect(mockIsBranchMerged).toHaveBeenCalledWith(
      '/workspace/repo',
      'integrated',
      'upstream/dev'
    );
    expect(mockGetDefaultBranch).not.toHaveBeenCalled();
  });

  test.each([
    { pr: prAt('OPEN'), reason: 'PR is open (active review)' },
    {
      pr: { state: 'UNAVAILABLE' } as const,
      reason: 'PR state lookup failed — merge state unverifiable',
    },
  ])(
    'Git integration does not remove a worktree whose PR lookup says $pr.state',
    async ({ pr, reason }) => {
      mergedSweepFinds(worktreeEnv('integrated'));
      mockIsBranchMerged.mockResolvedValue(true);
      mockGetPrState.mockResolvedValue(pr);
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(result.skipped).toEqual([{ branchName: 'integrated', reason }]);
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );

  test('reports an unresolved base inspection failure without leaking diagnostics', async () => {
    mergedSweepFinds(worktreeEnv('unresolved'));
    mockGetDefaultBranch.mockRejectedValue(new Error('https://user:secret@example.com'));
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.errors).toEqual([
      { branchName: 'unresolved', error: 'merge check failed: Git integration check failed' },
    ]);
    expect(result.removed).toEqual([]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  // What a removal that stopped partway leaves: no pass can remove it, so each names the way out.
  test('a failed merge check says what to do about a directory Git no longer tracks', async () => {
    mergedSweepFinds(worktreeEnv('leftover'));
    mockGetDefaultBranch.mockRejectedValue(new Error('not a git repository'));
    mockIsWorktreeRegistered.mockResolvedValue(false);
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.errors).toEqual([
      {
        branchName: 'leftover',
        error:
          'merge check failed: Git integration check failed. Archon keeps the directory at /workspace/repo/worktrees/leftover because it cannot verify it as its worktree: check it, and if nothing in it is needed, delete it by hand and the next cleanup clears the environment.',
      },
    ]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('advises no deletion when Git cannot say what it tracks', async () => {
    mergedSweepFinds(worktreeEnv('unknown'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockDestroy.mockRejectedValue(new Error('removal refused'));
    mockIsWorktreeRegistered.mockRejectedValue(new Error('list failed'));
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.errors).toEqual([{ branchName: 'unknown', error: 'removal refused' }]);
  });

  test('removes merged branches without uncommitted changes', async () => {
    mergedSweepFinds(worktreeEnv('merged-branch'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockWorktreeExists.mockResolvedValue(true);

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toContain('merged-branch');
    expect(result.skipped).toHaveLength(0);
    expect(mockDestroy).toHaveBeenCalledWith(
      '/workspace/repo/worktrees/merged-branch',
      expect.objectContaining({ branchName: 'merged-branch' })
    );
    expect(result.warnings).toEqual([]);
    expect(result.notes).toEqual([]);
  });

  test('notes a removed branch that is still on the remote, without warning', async () => {
    mergedSweepFinds(worktreeEnv('pushed-branch'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockInspectRemoteBranch.mockResolvedValue({ status: 'available', exists: true });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toEqual(['pushed-branch']);
    expect(result.warnings).toEqual([]);
    expect(result.notes).toEqual([
      {
        branchName: 'pushed-branch',
        message: expect.stringContaining("'origin/pushed-branch' kept"),
      },
    ]);
  });

  test('threads worktree.remote from repo config to PR lookup', async () => {
    mockLoadRepoConfig.mockResolvedValue({ worktree: { remote: 'upstream' } });
    mergedSweepFinds(worktreeEnv('feature-branch'));

    await sweepMerged('codebase-1', '/workspace/repo');

    expect(mockGetDefaultBranch).toHaveBeenCalledWith('/workspace/repo', 'upstream');
    expect(mockGetPrState).toHaveBeenCalledWith(
      'feature-branch',
      '/workspace/repo',
      expect.any(Map),
      'upstream'
    );
    expect(mockGetPrsForCommit).toHaveBeenCalledWith('a'.repeat(40), '/workspace/repo', 'upstream');
  });

  test('skips merged branches with uncommitted changes', async () => {
    mergedSweepFinds(worktreeEnv('dirty-branch'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockWorktreeExists.mockResolvedValue(true);
    mockReadRemovalWork.mockResolvedValue('status');

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.skipped).toContainEqual({
      branchName: 'dirty-branch',
      reason: 'has uncommitted changes',
    });
  });

  test('skips merged branches with a live owning run', async () => {
    mergedSweepFinds(worktreeEnv('live-run-branch'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockLiveRunOwner.mockResolvedValue({ id: 'run-abc12345-6789', status: 'running' });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.skipped).toContainEqual({
      branchName: 'live-run-branch',
      reason: 'run run-abc1 is running',
    });
  });

  test('keeps a branch with commits past its merged PR head', async () => {
    mergedSweepFinds(worktreeEnv('reused-name'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockIsRevCoveredBy.mockResolvedValue(false);

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    // removeEnvironment's first step: the sweep never tried to remove it.
    expect(mockGetById).not.toHaveBeenCalled();
  });

  // The PR head could not be fetched from the remote; git then cannot compare,
  // and an unanswered comparison must not read as merged.
  test('reports a merged PR whose head commit cannot be fetched as a failed check', async () => {
    mergedSweepFinds(worktreeEnv('head-missing'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockIsRevCoveredBy.mockRejectedValue(
      new Error('Failed to fetch PR head pr-head-sha from origin: not our ref')
    );

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.errors).toEqual([
      {
        branchName: 'head-missing',
        error: 'merge check failed: PR coverage check failed',
      },
    ]);
    expect(mockGetById).not.toHaveBeenCalled();
  });

  test('reports an environment whose PR lookup failed as unverifiable', async () => {
    mergedSweepFinds(worktreeEnv('pr-unavailable'));
    mockGetPrState.mockResolvedValue({ state: 'UNAVAILABLE' });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.skipped).toEqual([
      { branchName: 'pr-unavailable', reason: 'PR state lookup failed — merge state unverifiable' },
    ]);
  });

  test('opens the forge plugin reads once for all the worktrees of a sweep', async () => {
    mockGithubRemote.mockReturnValue({ kind: 'none' });
    mergedSweepFinds(worktreeEnv('one'), worktreeEnv('two'));
    let opened = 0;
    setOpenPullRequestSource(() => {
      opened += 1;
      return async (_remote, branch) => ({
        failure: { kind: 'timeout', message: `no answer about ${branch}` },
      });
    });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.skipped).toEqual(
      ['one', 'two'].map(branchName => ({
        branchName,
        reason: `PR state lookup failed (no answer about ${branchName}) — merge state unverifiable`,
      }))
    );
    expect(opened).toBe(1);
  });

  test('keeps a merged worktree on another forge when the host set no way to ask it', async () => {
    mockGithubRemote.mockReturnValue({ kind: 'none' });
    mockIsBranchMerged.mockResolvedValue(true);
    mergedSweepFinds(worktreeEnv('unasked'));

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        branchName: 'unasked',
        reason:
          'PR state lookup failed (this host cannot ask forge plugins) — merge state unverifiable',
      },
    ]);
  });

  test.each<ReturnType<typeof Isolation.githubRemote>>([
    { kind: 'repo', hostname: 'github.com', selector: 'github.com/test/repo' },
    { kind: 'unaskable' },
  ])('asks no plugin about a GitHub remote ($kind)', async remote => {
    mockGithubRemote.mockReturnValue(remote);
    mergedSweepFinds(worktreeEnv('on-github'));
    let asked = 0;
    setOpenPullRequestSource(() => async () => {
      asked += 1;
      return { state: 'none' };
    });

    await sweepMerged('codebase-1', '/workspace/repo');

    expect(asked).toBe(0);
    expect(mockGetPrState).toHaveBeenCalledTimes(1);
  });

  test.each<{
    pr: Isolation.PrLookup;
    includeClosed: boolean;
    removed: string[];
    skipped: CleanupOperationResult['skipped'];
  }>([
    { pr: prAt('MERGED'), includeClosed: false, removed: ['pr-branch'], skipped: [] },
    {
      pr: prAt('CLOSED'),
      includeClosed: true,
      removed: ['pr-branch'],
      skipped: [],
    },
    {
      pr: prAt('CLOSED'),
      includeClosed: false,
      removed: [],
      skipped: [{ branchName: 'pr-branch', reason: 'no cleanup evidence covers all local tips' }],
    },
    {
      pr: prAt('OPEN'),
      includeClosed: false,
      removed: [],
      skipped: [{ branchName: 'pr-branch', reason: 'PR is open (active review)' }],
    },
    {
      pr: NO_PR,
      includeClosed: false,
      removed: [],
      skipped: [{ branchName: 'pr-branch', reason: 'no cleanup evidence covers all local tips' }],
    },
  ])(
    'judges a branch git calls unmerged by its $pr.state PR (includeClosed: $includeClosed)',
    async ({ pr, includeClosed, removed, skipped }) => {
      mergedSweepFinds(worktreeEnv('pr-branch'));
      mockWorktreeExists.mockResolvedValue(true);
      mockGetPrState.mockResolvedValue(pr);

      const result = await sweepMerged('codebase-1', '/workspace/repo', {
        includeClosed,
      });

      expect(result.removed).toEqual(removed);
      expect(result.skipped).toEqual(skipped);
    }
  );

  // Before #3471 this was the "merge check failed: unknown commit <branch>" skip that
  // never resolved: `git cherry` cannot take a ref that no longer exists.
  test('removes an environment whose branch ref is gone but whose PR is merged', async () => {
    mergedSweepFinds(worktreeEnv('ref-gone-branch'));
    mockLocalBranchExists.mockResolvedValue(false);
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockWorktreeExists.mockResolvedValue(true);

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toContain('ref-gone-branch');
    expect(result.skipped).toHaveLength(0);
    expect(mockIsBranchMerged).not.toHaveBeenCalled();
    expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
  });

  test('reports an environment whose branch ref is gone and has no PR as unverifiable', async () => {
    mergedSweepFinds(worktreeEnv('ref-gone-no-pr'));
    mockLocalBranchExists.mockResolvedValue(false);

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.skipped).toEqual([
      {
        branchName: 'ref-gone-no-pr',
        reason: 'branch ref is gone and no PR was found — merge state unverifiable',
      },
    ]);
  });

  test.each(
    (['manual', 'scheduled'] as const).flatMap(sweep =>
      (['base', 'ancestry', 'branch-patch', 'head-patch'] as const).map(stage => ({ sweep, stage }))
    )
  )(
    '$sweep cleanup keeps and reports a $stage failure despite a covering PR',
    async ({ sweep, stage }) => {
      mergedSweepFinds(worktreeEnv('covered'));
      scheduledSweepFinds(sweptWorktreeEnv('covered', { created_at: daysAgo(30) }));
      mockWorktreeExists.mockResolvedValue(true);
      mockGetPrState.mockResolvedValue(prAt('MERGED'));
      const error = new Error('https://user:secret@example.com');
      if (stage === 'base') mockGetDefaultBranch.mockRejectedValue(error);
      else if (stage === 'ancestry') mockIsBranchMerged.mockRejectedValue(error);
      else {
        mockIsBranchMerged.mockResolvedValue(stage === 'head-patch');
        mockIsPatchEquivalent.mockRejectedValue(error);
      }
      const result =
        sweep === 'manual'
          ? await sweepMerged('codebase-1', '/workspace/repo')
          : await runScheduledCleanup();
      expect(result.removed).toEqual([]);
      expect(result.errors.map(entry => entry.error)).toEqual([
        sweep === 'manual'
          ? 'merge check failed: Git integration check failed'
          : 'Git integration check failed',
      ]);
      expect(mockDestroy).not.toHaveBeenCalled();
      expect(mockGetLastCommitDate).not.toHaveBeenCalled();
      expect(mockGetPrState).not.toHaveBeenCalled();
    }
  );

  test.each(
    (['manual', 'scheduled'] as const).flatMap(sweep =>
      ([{ kind: 'none' }, { kind: 'remote', name: 'upstream' }] as const).map(detected => ({
        sweep,
        detected,
      }))
    )
  )(
    '$sweep cleanup keeps a worktree without judging it when no origin or worktree.remote exists (detected: $detected.kind)',
    async ({ sweep, detected }) => {
      mergedSweepFinds(
        worktreeEnv('local-only'),
        worktreeEnv('folder', { id: 'env-folder', provider: 'container' })
      );
      scheduledSweepFinds(sweptWorktreeEnv('local-only', { created_at: daysAgo(30) }));
      mockWorktreeExists.mockResolvedValue(true);
      mockIsBranchMerged.mockResolvedValue(true);
      mockChooseRemote.mockResolvedValue(detected);
      const result =
        sweep === 'manual'
          ? await sweepMerged('codebase-1', '/workspace/repo')
          : await runScheduledCleanup();
      expect(result.skipped.map(entry => entry.reason)).toEqual([NO_MERGE_REMOTE_REASON]);
      expect(result.errors).toEqual([]);
      expect(result.removed).toEqual([]);
      expect(mockIsBranchMerged).not.toHaveBeenCalled();
      expect(mockGetPrState).not.toHaveBeenCalled();
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );

  test('a project with only containers sweeps nothing and asks Git nothing', async () => {
    mergedSweepFinds(worktreeEnv('folder', { id: 'env-folder', provider: 'container' }));
    mockChooseRemote.mockRejectedValue(new Error('not a git repository'));
    expect(await sweepMerged('codebase-1', '/workspace/folder')).toEqual({
      errors: [],
      removed: [],
      warnings: [],
      notes: [],
      skipped: [],
      releasedFailedRuns: [],
    });
  });

  test.each(['CLOSED', 'MERGED'] as const)(
    'preserves associated %s evidence when the branch ref is gone',
    async state => {
      mergedSweepFinds(worktreeEnv('ref-gone'));
      mockLocalBranchExists.mockResolvedValue(false);
      mockWorktreeExists.mockResolvedValue(true);
      mockIsRevCoveredBy.mockResolvedValue(false);
      mockGetPrsForCommit.mockResolvedValue({
        state: 'FOUND',
        prs: [{ state, headSha: 'candidate-head' }],
      });
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(result.skipped).toEqual([
        {
          branchName: 'ref-gone',
          reason:
            state === 'CLOSED'
              ? 'no cleanup evidence covers all local tips'
              : 'branch ref is gone and no PR was found — merge state unverifiable',
        },
      ]);
    }
  );

  test('reports the worktrees of a gone checkout without checking or removing them', async () => {
    mergedSweepFinds(
      worktreeEnv('probe/x'),
      worktreeEnv('folder', { id: 'env-folder', provider: 'container' }),
      worktreeEnv('probe/y')
    );
    mockGetPrState.mockResolvedValue(prAt('MERGED'));
    mockCheckoutExists.mockResolvedValue(false);

    const outcome = await cleanupMergedWorktrees('codebase-1', '/workspace/gone');

    expect(mockCheckoutExists).toHaveBeenCalledWith('/workspace/gone');
    expect(outcome).toEqual({
      kind: 'repository-gone',
      released: false,
      reason: '/workspace/gone does not exist; its environments were not checked',
      release: { operation: 'isolationCleanupMerged', input: { releaseGone: true } },
      environments: [
        { branchName: 'probe/x', workingPath: '/workspace/repo/worktrees/probe/x' },
        { branchName: 'probe/y', workingPath: '/workspace/repo/worktrees/probe/y' },
      ],
    });
    expect(mockLoadRepoConfig).not.toHaveBeenCalled();
    expect(mockGetDefaultBranch).not.toHaveBeenCalled();
    expect(mockLiveRunOwner).not.toHaveBeenCalled();
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('releaseGone leaves a checkout that exists to the merged sweep', async () => {
    mergedSweepFinds(worktreeEnv('merged-branch'));
    mockGetPrState.mockResolvedValue(prAt('MERGED'));

    const outcome = await cleanupMergedWorktrees('codebase-1', '/workspace/repo', {
      releaseGone: true,
    });

    expect(outcome.kind).toBe('swept');
    if (outcome.kind !== 'swept') return;
    expect(outcome.result.removed).toEqual(['merged-branch']);
  });

  test('an unreadable checkout fails the sweep', async () => {
    mergedSweepFinds(worktreeEnv('merged-branch'));
    mockCheckoutExists.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));

    await expect(cleanupMergedWorktrees('codebase-1', '/workspace/locked')).rejects.toThrow(
      'denied'
    );
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  // An unhonourable `assistants.*` value stops the sweep before any worktree
  // is inspected or removed.
  test('surfaces an invalid assistants config instead of sweeping worktrees', async () => {
    mergedSweepFinds(worktreeEnv('merged-branch'));
    mockLoadRepoConfig.mockRejectedValue(
      new Error(
        "Invalid assistants config in '/workspace/repo/.archon/config.yaml': " +
          "'assistants.claude.settingSources.0': expected 'project' or 'user'."
      )
    );

    await expect(sweepMerged('codebase-1', '/workspace/repo')).rejects.toThrow(
      /assistants\.claude\.settingSources\.0/
    );
    expect(mockIsBranchMerged).not.toHaveBeenCalled();
  });
});

describe('commit-associated PR cleanup', () => {
  beforeEach(() => {
    mergedSweepFinds(worktreeEnv('local-feature'));
    mockWorktreeExists.mockResolvedValue(true);
    mockGetPrsForCommit.mockResolvedValue({
      state: 'FOUND',
      prs: [{ state: 'MERGED', headSha: 'covering-head' }],
    });
  });

  test('an open branch PR keeps the worktree a covering merged commit PR would remove', async () => {
    mockGetPrState.mockResolvedValue(prAt('OPEN'));
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([
      { branchName: 'local-feature', reason: 'PR is open (active review)' },
    ]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test.each(['NONE', 'uncovered'] as const)(
    'tries the other distinct tip after %s evidence',
    async first => {
      // The worktree HEAD and the branch tip resolve to two distinct commits.
      mockCommitOf.mockImplementation(async (_path, rev) =>
        (rev === 'HEAD' ? 'a' : 'b').repeat(40)
      );
      mockGetPrsForCommit
        .mockResolvedValueOnce(
          first === 'NONE'
            ? { state: 'NONE' }
            : {
                state: 'FOUND',
                prs: [{ state: 'MERGED', headSha: 'wrong-head' }],
              }
        )
        .mockResolvedValueOnce({
          state: 'FOUND',
          prs: [{ state: 'MERGED', headSha: 'covering-head' }],
        });
      mockIsRevCoveredBy.mockImplementation(async (_path, _rev, head) => head === 'covering-head');
      expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual([
        'local-feature',
      ]);
      expect(mockGetPrsForCommit.mock.calls.map(call => call[0])).toEqual([
        'a'.repeat(40),
        'b'.repeat(40),
      ]);
    }
  );

  test.each(
    (['manual', 'scheduled'] as const).flatMap(sweep =>
      (['branch', 'commit'] as const).flatMap(source =>
        (['HEAD', 'branch'] as const).map(tip => ({ sweep, source, tip }))
      )
    )
  )(
    '$sweep cleanup stops after a failed $source candidate $tip comparison',
    async ({ sweep, source, tip }) => {
      scheduledSweepFinds(sweptWorktreeEnv('local-feature', { created_at: daysAgo(30) }));
      if (source === 'branch')
        mockGetPrState.mockResolvedValue({ state: 'MERGED', headSha: 'missing-head' });
      else
        mockGetPrsForCommit.mockResolvedValue({
          state: 'FOUND',
          prs: [
            { state: 'MERGED', headSha: 'missing-head' },
            { state: 'MERGED', headSha: 'covering-head' },
          ],
        });
      mockIsRevCoveredBy.mockImplementation(async (_path, rev, head) => {
        if (head === 'missing-head' && (tip === 'HEAD' ? rev === 'HEAD' : rev !== 'HEAD'))
          throw new Error('cannot fetch missing head');
        return true;
      });
      const result =
        sweep === 'manual'
          ? await sweepMerged('codebase-1', '/workspace/repo')
          : await runScheduledCleanup();
      expect(result.removed).toEqual([]);
      expect(result.errors.map(entry => entry.error)).toEqual([
        sweep === 'manual'
          ? 'merge check failed: PR coverage check failed'
          : 'PR coverage check failed',
      ]);
      expect(mockDestroy).not.toHaveBeenCalled();
      expect(mockGetLastCommitDate).not.toHaveBeenCalled();
      expect(mockIsRevCoveredBy.mock.calls.every(call => call[2] === 'missing-head')).toBe(true);
    }
  );

  test.each(['branch', 'commit'] as const)(
    'omits sensitive %s coverage failures from output and logs',
    async source => {
      mockLogger.warn.mockClear();
      if (source === 'branch') mockGetPrState.mockResolvedValue(prAt('MERGED'));
      mockIsRevCoveredBy.mockRejectedValue(
        new Error('fetch https://user:secret@github.com/owner/repo failed', {
          cause: new Error('secret'),
        })
      );
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(result.errors).toEqual([
        { branchName: 'local-feature', error: 'merge check failed: PR coverage check failed' },
      ]);
      const logs = JSON.stringify(mockLogger.warn.mock.calls, (_key, value: unknown) =>
        value instanceof Error ? { message: value.message, cause: value.cause } : value
      );
      expect(logs).not.toContain('secret');
    }
  );

  test.each(
    (['branch', 'commit'] as const).flatMap(source =>
      (['coverage_fetch', 'coverage_ancestry'] as const).flatMap(kind =>
        [128, 'secret'].map(code => ({ source, kind, code }))
      )
    )
  )('reports safe $source $kind diagnostics with code $code', async ({ source, kind, code }) => {
    if (source === 'branch') mockGetPrState.mockResolvedValue(prAt('MERGED'));
    const cause = Object.assign(new Error('https://user:secret@github.com/repo'), { code });
    mockIsRevCoveredBy.mockRejectedValue(new GitFailure(kind, 'secret', cause));
    mockLogger.warn.mockClear();
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    const stage = kind === 'coverage_fetch' ? 'fetch' : 'ancestry inspection';
    expect(result.errors).toEqual([
      {
        branchName: 'local-feature',
        error: `merge check failed: PR coverage check failed during ${stage}${typeof code === 'number' ? ' (exit code 128)' : ''}`,
      },
    ]);
    expect(result.removed).toEqual([]);
    const logs = JSON.stringify(mockLogger.warn.mock.calls, (_key, value: unknown) =>
      value instanceof Error ? { message: value.message, cause: value.cause } : value
    );
    expect(logs).toContain(stage);
    expect(logs).not.toContain('secret');
  });

  test('tries later candidates, requiring both tips against the same merged head', async () => {
    mockGetPrsForCommit.mockResolvedValue({
      state: 'FOUND',
      prs: [
        { state: 'MERGED', headSha: 'wrong-head' },
        { state: 'MERGED', headSha: 'covering-head' },
      ],
    });
    mockIsRevCoveredBy.mockImplementation(async (_path, _rev, head) => head === 'covering-head');
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.removed).toEqual(['local-feature']);
    expect(mockGetPrsForCommit).toHaveBeenCalledWith('a'.repeat(40), '/workspace/repo', 'origin');
    expect(mockIsRevCoveredBy).toHaveBeenCalledWith(
      '/workspace/repo/worktrees/local-feature',
      'HEAD',
      'covering-head',
      'origin'
    );
    expect(mockIsRevCoveredBy).toHaveBeenCalledWith(
      '/workspace/repo',
      'refs/heads/local-feature',
      'covering-head',
      'origin'
    );
  });

  test('never combines coverage from different candidates', async () => {
    mockGetPrsForCommit.mockResolvedValue({
      state: 'FOUND',
      prs: [
        { state: 'MERGED', headSha: 'head-only' },
        { state: 'MERGED', headSha: 'branch-only' },
      ],
    });
    mockIsRevCoveredBy.mockImplementation(
      async (_path, rev, head) => (rev === 'HEAD') === (head === 'head-only')
    );
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual([]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('branch UNAVAILABLE retains precedence', async () => {
    mockGetPrState.mockResolvedValue({ state: 'UNAVAILABLE' });
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual([]);
    expect(mockGetPrsForCommit).not.toHaveBeenCalled();
  });

  test.each(['NONE', 'MERGED', 'CLOSED'] as const)(
    'falls back after an unsettled branch lookup: %s',
    async state => {
      mockGetPrState.mockResolvedValue(state === 'NONE' ? NO_PR : prAt(state));
      mockIsRevCoveredBy.mockImplementation(async (_path, _rev, head) => head === 'covering-head');
      expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual([
        'local-feature',
      ]);
    }
  );

  test.each([true, false])('resolves the existing tip when branch exists=%s', async refExists => {
    mockLocalBranchExists.mockResolvedValue(refExists);
    if (refExists) mockWorktreeExists.mockResolvedValue(false);
    await sweepMerged('codebase-1', '/workspace/repo');
    expect(mockCommitOf).toHaveBeenCalledTimes(1);
    expect(mockCommitOf).toHaveBeenCalledWith(
      refExists ? '/workspace/repo' : '/workspace/repo/worktrees/local-feature',
      refExists ? 'refs/heads/local-feature' : 'HEAD'
    );
  });

  test('queries equal tips only once when no candidate covers them', async () => {
    mockIsRevCoveredBy.mockResolvedValue(false);
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.removed).toEqual([]);
    expect(mockGetPrsForCommit).toHaveBeenCalledTimes(1);
  });

  test('does not invent a commit when both tips are gone', async () => {
    mockLocalBranchExists.mockResolvedValue(false);
    mockWorktreeExists.mockResolvedValue(false);
    await sweepMerged('codebase-1', '/workspace/repo');
    expect(mockGetPrsForCommit).not.toHaveBeenCalled();
  });

  test.each(['OPEN', 'CLOSED'] as const)('associated %s obeys includeClosed', async state => {
    mockGetPrsForCommit.mockResolvedValue({
      state: 'FOUND',
      prs: [{ state, headSha: 'covering-head' }],
    });
    const result = await sweepMerged('codebase-1', '/workspace/repo', {
      includeClosed: true,
    });
    expect(result.removed).toEqual(state === 'CLOSED' ? ['local-feature'] : []);
    expect(result.skipped).toEqual(
      state === 'OPEN'
        ? [{ branchName: 'local-feature', reason: 'PR is open (active review)' }]
        : []
    );
  });

  test.each(['branch', 'commit'] as const)(
    'includeClosed still requires the %s PR to cover both tips',
    async source => {
      if (source === 'branch') {
        mockGetPrState.mockResolvedValue({ state: 'CLOSED', headSha: 'closed-head' });
        mockGetPrsForCommit.mockResolvedValue({ state: 'NONE' });
      } else
        mockGetPrsForCommit.mockResolvedValue({
          state: 'FOUND',
          prs: [{ state: 'CLOSED', headSha: 'closed-head' }],
        });
      mockIsRevCoveredBy.mockImplementation(async (_path, rev) => rev === 'HEAD');
      const result = await sweepMerged('codebase-1', '/workspace/repo', {
        includeClosed: true,
      });
      expect(result.removed).toEqual([]);
      expect(mockIsRevCoveredBy).toHaveBeenCalledWith(
        '/workspace/repo',
        'refs/heads/local-feature',
        'closed-head',
        'origin'
      );
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );

  test.each(
    (['head', 'branch'] as const).flatMap(unknownTip =>
      (['NONE', 'OPEN', 'MERGED', 'UNAVAILABLE'] as const).map(other => ({ unknownTip, other }))
    )
  )(
    'unknown $unknownTip with other tip $other preserves evidence and retention',
    async ({ unknownTip, other }) => {
      const head = 'a'.repeat(40);
      const branch = 'b'.repeat(40);
      mockCommitOf.mockImplementation(async (_path, rev) => (rev === 'HEAD' ? head : branch));
      mockGetPrsForCommit.mockImplementation(async sha => {
        if (sha === (unknownTip === 'head' ? head : branch)) return { state: 'UNKNOWN_COMMIT' };
        if (other === 'NONE' || other === 'UNAVAILABLE') return { state: other };
        return { state: 'FOUND', prs: [{ state: other, headSha: 'covering-head' }] };
      });
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.errors).toEqual([]);
      expect(result.removed).toEqual(other === 'MERGED' ? ['local-feature'] : []);
      if (other !== 'MERGED') {
        expect(result.skipped).toEqual([
          {
            branchName: 'local-feature',
            reason:
              other === 'UNAVAILABLE'
                ? 'PR state lookup failed — merge state unverifiable'
                : other === 'OPEN'
                  ? 'PR is open (active review)'
                  : 'no pull request covers all local work — a local commit was not found in the configured repository',
          },
        ]);
        expect(mockDestroy).not.toHaveBeenCalled();
      }
      if (unknownTip === 'head' && other !== 'UNAVAILABLE')
        expect(mockGetPrsForCommit).toHaveBeenCalledWith(branch, '/workspace/repo', 'origin');
    }
  );

  test('reports unavailable commit lookup', async () => {
    mockGetPrsForCommit.mockResolvedValue({ state: 'UNAVAILABLE' });
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.skipped).toEqual([
      { branchName: 'local-feature', reason: 'PR state lookup failed — merge state unverifiable' },
    ]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  // A pull request that covers the other tip must not let the worktree go.
  test.each(['HEAD', 'refs/heads/local-feature'])(
    'a tip that names no commit is an error, never skipped: %s',
    async missing => {
      mockCommitOf.mockImplementation(async (_path, rev) =>
        rev === missing ? undefined : 'a'.repeat(40)
      );
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.errors).toEqual([
        { branchName: 'local-feature', error: expect.stringContaining(missing) },
      ]);
      expect(result.removed).toEqual([]);
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );

  test.each(['resolution', 'coverage'] as const)(
    'reports failed %s without removal',
    async failure => {
      if (failure === 'resolution') mockCommitOf.mockRejectedValue(new Error('cannot inspect'));
      else mockIsRevCoveredBy.mockRejectedValue(new Error('cannot inspect'));
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.errors).toEqual([
        {
          branchName: 'local-feature',
          error: `merge check failed: ${failure === 'coverage' ? 'PR coverage check failed' : 'cannot inspect'}`,
        },
      ]);
      expect(mockDestroy).not.toHaveBeenCalled();
    }
  );
});
