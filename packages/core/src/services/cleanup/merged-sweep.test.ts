// @archon-test-isolated
import { describe, test, expect, beforeEach } from 'bun:test';
import { GitFailure, toRepoPath, toWorktreePath } from '@archon/git';
import type { BranchPullRequests } from '@archon/workflows/pull-request-read';
import { runScheduledCleanup } from '../cleanup-service';
import { cleanupMergedWorktrees } from './merged-sweep';
import type { CleanupOperationResult } from './reports';
import { NO_MERGE_REMOTE_REASON } from './merge-verdict';
import { clearBranchPullRequestSource, setBranchPullRequestSource } from '../branch-pull-requests';
import {
  mockChooseRemote,
  endedPrs,
  NO_PR,
  UNANSWERED,
  UNANSWERED_REASON,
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
  mockCommitOf,
  DEV_COMMIT,
  MAIN_COMMIT,
  mockReadContentLanding,
  mockReadBranchPullRequests,
  mockExecFileAsync,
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
      mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
      mockReadBranchPullRequests.mockResolvedValue(evidence === 'closed' ? prAt('closed') : NO_PR);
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

  // A merged pull request says exactly which commits landed, so content may not add to it.
  test.each<{ pr: BranchPullRequests; removed: string[] }>([
    { pr: NO_PR, removed: ['squashed'] },
    { pr: prAt('merged'), removed: [] },
  ])('landed content removes a worktree only when no merged PR exists: $removed', async one => {
    mergedSweepFinds(worktreeEnv('squashed'));
    mockReadContentLanding.mockResolvedValue('landed');
    mockIsRevCoveredBy.mockResolvedValue(false);
    mockReadBranchPullRequests.mockResolvedValue(one.pr);
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual(one.removed);
    expect(mockReadContentLanding).toHaveBeenCalledTimes(one.removed.length);
  });

  test.each([false, true])(
    'an old Git keeps the worktree and says so: unpushed %s',
    async unknown => {
      mergedSweepFinds(worktreeEnv('old-git'));
      mockReadBranchPullRequests.mockResolvedValue({
        state: 'none_open',
        ended: [],
        commits: { kind: 'answered', unknown },
      });
      mockReadContentLanding.mockResolvedValue('unsupported');
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(result.skipped[0]?.reason).toContain('merge-tree');
    }
  );

  test('uses the configured base and remote for Git integration', async () => {
    mergedSweepFinds(worktreeEnv('integrated'));
    mockLoadRepoConfig.mockResolvedValue({ worktree: { baseBranch: 'dev', remote: 'upstream' } });
    mockIsBranchMerged.mockResolvedValue(true);
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual(['integrated']);
    expect(mockIsBranchMerged).toHaveBeenCalledWith('/workspace/repo', 'integrated', DEV_COMMIT);
    expect(mockGetDefaultBranch).not.toHaveBeenCalled();
  });

  test.each([
    { pr: prAt('open'), reason: 'PR is open (active review)' },
    {
      pr: UNANSWERED,
      reason: UNANSWERED_REASON,
    },
  ])(
    'Git integration does not remove a worktree the PR lookup keeps: $reason',
    async ({ pr, reason }) => {
      mergedSweepFinds(worktreeEnv('integrated'));
      mockIsBranchMerged.mockResolvedValue(true);
      mockReadBranchPullRequests.mockResolvedValue(pr);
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
      { branchName: 'unresolved', error: expect.stringContaining('merge check failed') },
    ]);
    expect(JSON.stringify([result, mockLogger.warn.mock.calls])).not.toContain('secret');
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
        error: expect.stringMatching(
          /Archon keeps the directory at \/workspace\/repo\/worktrees\/leftover .*delete it by hand/
        ),
      },
    ]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('advises no deletion when Git cannot say what it tracks', async () => {
    mergedSweepFinds(worktreeEnv('unknown'));
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
    mockDestroy.mockRejectedValue(new Error('removal refused'));
    mockIsWorktreeRegistered.mockRejectedValue(new Error('list failed'));
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.errors).toEqual([{ branchName: 'unknown', error: 'removal refused' }]);
  });

  test('removes merged branches without uncommitted changes', async () => {
    mergedSweepFinds(worktreeEnv('merged-branch'));
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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

  test('asks the forge on worktree.remote about the branch and its tips, as the project', async () => {
    mockLoadRepoConfig.mockResolvedValue({ worktree: { remote: 'upstream' } });
    mockExecFileAsync.mockImplementation(async (_file, args) => ({
      stdout: args.includes('get-url') ? 'https://forge.test/acme/app.git\n' : 'a'.repeat(40),
      stderr: '',
    }));
    mergedSweepFinds(worktreeEnv('feature-branch'));

    await sweepMerged('codebase-1', '/workspace/repo');

    expect(mockGetDefaultBranch).toHaveBeenCalledWith('/workspace/repo', 'upstream');
    expect(mockExecFileAsync).toHaveBeenCalledWith(
      'git',
      ['-C', '/workspace/repo', 'remote', 'get-url', 'upstream'],
      expect.any(Object)
    );
    expect(mockReadBranchPullRequests).toHaveBeenCalledWith({
      remote: 'https://forge.test/acme/app.git',
      branch: 'feature-branch',
      commits: ['a'.repeat(40)],
      codebaseId: expect.any(String),
    });
  });

  test('skips merged branches with uncommitted changes', async () => {
    mergedSweepFinds(worktreeEnv('dirty-branch'));
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(UNANSWERED);

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toHaveLength(0);
    expect(result.skipped).toEqual([{ branchName: 'pr-unavailable', reason: UNANSWERED_REASON }]);
  });

  test('keeps a worktree Git proves merged when no plugin serves the port of its remote', async () => {
    mergedSweepFinds(worktreeEnv('ssh-port'));
    mockIsBranchMerged.mockResolvedValue(true);
    mockReadBranchPullRequests.mockResolvedValue({
      failure: { kind: 'no_plugin_for_host', message: 'the SSH remote names port 2222' },
    });

    const result = await sweepMerged('codebase-1', '/workspace/repo');

    expect(result.removed).toEqual([]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('opens the forge plugin reads once for all the worktrees of a sweep', async () => {
    mergedSweepFinds(worktreeEnv('one'), worktreeEnv('two'));
    let opened = 0;
    setBranchPullRequestSource(() => {
      opened += 1;
      return async ({ branch }) => ({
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

  test('keeps a merged worktree when the host set no way to ask a forge', async () => {
    clearBranchPullRequestSource();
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

  test.each<{
    pr: BranchPullRequests;
    includeClosed: boolean;
    removed: string[];
    skipped: CleanupOperationResult['skipped'];
  }>([
    { pr: prAt('merged'), includeClosed: false, removed: ['pr-branch'], skipped: [] },
    {
      pr: prAt('closed'),
      includeClosed: true,
      removed: ['pr-branch'],
      skipped: [],
    },
    {
      pr: prAt('closed'),
      includeClosed: false,
      removed: [],
      skipped: [{ branchName: 'pr-branch', reason: 'no cleanup evidence covers all local tips' }],
    },
    {
      pr: prAt('open'),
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
      mockReadBranchPullRequests.mockResolvedValue(pr);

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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
      mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.error).not.toContain('secret');
      expect(mockDestroy).not.toHaveBeenCalled();
      expect(mockGetLastCommitDate).not.toHaveBeenCalled();
      expect(mockReadBranchPullRequests).not.toHaveBeenCalled();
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
      expect(mockReadBranchPullRequests).not.toHaveBeenCalled();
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

  test.each(['closed', 'merged'] as const)(
    'a %s PR that covers nothing makes a gone branch unmerged, not unjudgeable',
    async state => {
      mergedSweepFinds(worktreeEnv('ref-gone'));
      mockLocalBranchExists.mockResolvedValue(false);
      mockWorktreeExists.mockResolvedValue(true);
      mockIsRevCoveredBy.mockResolvedValue(false);
      mockReadBranchPullRequests.mockResolvedValue(prAt(state));
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual([]);
      expect(result.skipped).toEqual([
        { branchName: 'ref-gone', reason: 'no cleanup evidence covers all local tips' },
      ]);
    }
  );

  test('reports the worktrees of a gone checkout without checking or removing them', async () => {
    mergedSweepFinds(
      worktreeEnv('probe/x'),
      worktreeEnv('folder', { id: 'env-folder', provider: 'container' }),
      worktreeEnv('probe/y')
    );
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));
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
    mockReadBranchPullRequests.mockResolvedValue(prAt('merged'));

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

describe('merged and closed PRs as proof', () => {
  beforeEach(() => {
    mergedSweepFinds(worktreeEnv('local-feature'));
    mockWorktreeExists.mockResolvedValue(true);
    mockReadBranchPullRequests.mockResolvedValue(
      endedPrs({ state: 'merged', headSha: 'covering-head' })
    );
  });

  test('an open branch PR keeps the worktree a covering merged commit PR would remove', async () => {
    mockReadBranchPullRequests.mockResolvedValue(prAt('open'));
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([
      { branchName: 'local-feature', reason: 'PR is open (active review)' },
    ]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test.each(
    (['manual', 'scheduled'] as const).flatMap(sweep =>
      (['HEAD', 'branch'] as const).map(tip => ({ sweep, tip }))
    )
  )('$sweep cleanup stops after a failed candidate $tip comparison', async ({ sweep, tip }) => {
    scheduledSweepFinds(sweptWorktreeEnv('local-feature', { created_at: daysAgo(30) }));
    mockReadBranchPullRequests.mockResolvedValue(
      endedPrs(
        { state: 'merged', headSha: 'missing-head' },
        { state: 'merged', headSha: 'covering-head' }
      )
    );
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
  });

  test('omits sensitive coverage failures from output and logs', async () => {
    mockLogger.warn.mockClear();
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
  });

  test.each(
    (['coverage_fetch', 'coverage_ancestry'] as const).flatMap(kind =>
      [128, 'secret'].map(code => ({ kind, code }))
    )
  )('reports safe $kind diagnostics with code $code', async ({ kind, code }) => {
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
    mockReadBranchPullRequests.mockResolvedValue(
      endedPrs(
        { state: 'merged', headSha: 'wrong-head' },
        { state: 'merged', headSha: 'covering-head' }
      )
    );
    mockIsRevCoveredBy.mockImplementation(async (_path, _rev, head) => head === 'covering-head');
    const result = await sweepMerged('codebase-1', '/workspace/repo');
    expect(result.removed).toEqual(['local-feature']);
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
    mockReadBranchPullRequests.mockResolvedValue(
      endedPrs(
        { state: 'merged', headSha: 'head-only' },
        { state: 'merged', headSha: 'branch-only' }
      )
    );
    mockIsRevCoveredBy.mockImplementation(
      async (_path, rev, head) => (rev === 'HEAD') === (head === 'head-only')
    );
    expect((await sweepMerged('codebase-1', '/workspace/repo')).removed).toEqual([]);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test.each([true, false])('resolves the existing tip when branch exists=%s', async refExists => {
    mockLocalBranchExists.mockResolvedValue(refExists);
    if (refExists) mockWorktreeExists.mockResolvedValue(false);
    await sweepMerged('codebase-1', '/workspace/repo');
    expect(mockCommitOf.mock.calls.filter(([, rev]) => rev !== MAIN_COMMIT)).toEqual([
      refExists
        ? [toRepoPath('/workspace/repo'), 'refs/heads/local-feature']
        : [toWorktreePath('/workspace/repo/worktrees/local-feature'), 'HEAD'],
    ]);
  });

  test('asks about each distinct tip', async () => {
    mockCommitOf.mockImplementation(async (_path, rev) => (rev === 'HEAD' ? 'a' : 'b').repeat(40));
    await sweepMerged('codebase-1', '/workspace/repo');
    expect(mockReadBranchPullRequests).toHaveBeenCalledWith(
      expect.objectContaining({ commits: ['a'.repeat(40), 'b'.repeat(40)] })
    );
  });

  test('does not invent a commit when both tips are gone', async () => {
    mockLocalBranchExists.mockResolvedValue(false);
    mockWorktreeExists.mockResolvedValue(false);
    await sweepMerged('codebase-1', '/workspace/repo');
    expect(mockReadBranchPullRequests).toHaveBeenCalledWith(
      expect.objectContaining({ commits: [] })
    );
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

  test('includeClosed still requires the closed PR to cover both tips', async () => {
    mockReadBranchPullRequests.mockResolvedValue(
      endedPrs({ state: 'closed', headSha: 'closed-head' })
    );
    mockIsRevCoveredBy.mockImplementation(async (_path, rev) => rev === 'HEAD');
    const result = await sweepMerged('codebase-1', '/workspace/repo', { includeClosed: true });
    expect(result.removed).toEqual([]);
    expect(mockIsRevCoveredBy).toHaveBeenCalledWith(
      '/workspace/repo',
      'refs/heads/local-feature',
      'closed-head',
      'origin'
    );
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    'a tip the forge does not have keeps the worktree unless a merged PR covers it (covered: %s)',
    async covered => {
      mockReadBranchPullRequests.mockResolvedValue({
        state: 'none_open',
        ended: [{ state: 'merged', headSha: 'covering-head' }],
        commits: { kind: 'answered', unknown: true },
      });
      mockIsRevCoveredBy.mockResolvedValue(covered);
      const result = await sweepMerged('codebase-1', '/workspace/repo');
      expect(result.removed).toEqual(covered ? ['local-feature'] : []);
      expect(result.skipped.map(entry => entry.reason)).toEqual(
        covered
          ? []
          : [
              'no pull request covers all local work — a local commit was not found in the configured repository',
            ]
      );
    }
  );

  test.each(['resolution', 'coverage'] as const)(
    'reports failed %s without removal',
    async failure => {
      if (failure === 'resolution')
        mockCommitOf.mockImplementation(async (_path, rev) => {
          if (rev === MAIN_COMMIT) return rev;
          throw new Error('cannot inspect');
        });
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
