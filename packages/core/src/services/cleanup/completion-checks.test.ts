// @archon-test-isolated
/** The completion checks: what each one refuses, and that a check that cannot run refuses. */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type * as Git from '@archon/git';
import type { CheckoutHolder } from '@archon/isolation/types';
import type * as ConfigLoader from '../../config/config-loader';
import type * as EnvUsers from '../../db/isolation-env-users';
import type * as MergeVerdict from './merge-verdict';
import { createMockLogger } from '../../test/mocks/logger';

const git = await import('@archon/git');
const { GitFailure } = git;
const mockExecFileAsync = mock<typeof Git.execFileAsync>();
const mockReadRemovalWork = mock<typeof Git.readRemovalWork>();
const mockChooseRemote = mock<typeof Git.chooseRemote>();
const mockWorktreeExists = mock<typeof Git.worktreeExists>();
const mockGetUniqueCommitCount = mock<typeof Git.getUniqueCommitCount>();
const mockGetDefaultBranch = mock<typeof Git.getDefaultBranch>();
const mockIsPatchEquivalent = mock<typeof Git.isPatchEquivalent>();
mock.module('@archon/git', () => ({
  ...git,
  // `./run-lock` is not mocked: these tests read the remote through the owner cleanup uses.
  chooseRemote: mockChooseRemote,
  execFileAsync: mockExecFileAsync,
  readRemovalWork: mockReadRemovalWork,
  worktreeExists: mockWorktreeExists,
  getUniqueCommitCount: mockGetUniqueCommitCount,
  getDefaultBranch: mockGetDefaultBranch,
  isPatchEquivalent: mockIsPatchEquivalent,
}));

const mockReadCheckoutHolders = mock<typeof EnvUsers.readCheckoutHolders>();
const envUsers = await import('../../db/isolation-env-users');
mock.module('../../db/isolation-env-users', () => ({
  ...envUsers,
  readCheckoutHolders: mockReadCheckoutHolders,
}));

const NO_OPEN_PR: MergeVerdict.BranchPrEvidence = {
  state: 'NO_OPEN',
  branchPr: { state: 'NONE' },
  candidates: [],
  hasUnknownCommit: false,
};
const mockReadLocalTips = mock<typeof MergeVerdict.readLocalTips>();
const mockReadBranchPrEvidence = mock<typeof MergeVerdict.readBranchPrEvidence>();
const mergeVerdict = await import('./merge-verdict');
mock.module('./merge-verdict', () => ({
  ...mergeVerdict,
  readLocalTips: mockReadLocalTips,
  readBranchPrEvidence: mockReadBranchPrEvidence,
}));

const mockLoadRepoConfig = mock<typeof ConfigLoader.loadRepoConfig>();
const configLoader = await import('../../config/config-loader');
mock.module('../../config/config-loader', () => ({
  ...configLoader,
  loadRepoConfig: mockLoadRepoConfig,
}));

const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({ ...paths, createLogger: () => createMockLogger() }));

const { readCompletionBlockers } = await import('./completion-checks');
type CompletionEnvironment = import('./completion-checks').CompletionEnvironment;

const env: CompletionEnvironment = {
  id: 'env-123',
  codebase_id: 'cb-123',
  codebase_default_cwd: '/test/repo',
  workflow_type: 'task',
  workflow_id: 'wf-123',
  provider: 'worktree',
  working_path: '/test/worktree',
  branch_name: 'feature-branch',
  status: 'active',
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  created_by_platform: 'cli',
  created_by_user_id: null,
  metadata: {},
};

const missingRef = (): Error => Object.assign(new Error('missing ref'), { code: 1 });

/** The remote branch is gone: show-ref says so, and the unpushed log ignores the missing ref. */
function remoteBranchGone(): void {
  mockExecFileAsync.mockImplementation(async (_cmd, args) => {
    if (args.includes('show-ref')) throw missingRef();
    return { stdout: '', stderr: '' };
  });
}

async function reasons(): Promise<string[]> {
  return (await readCompletionBlockers(env)).blockers.map(blocker => blocker.reason);
}

async function messages(): Promise<string[]> {
  return (await readCompletionBlockers(env)).blockers.map(blocker => blocker.message);
}

beforeEach(() => {
  mockExecFileAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
  mockChooseRemote.mockReset().mockResolvedValue({ kind: 'remote', name: 'origin' });
  mockReadRemovalWork.mockReset().mockResolvedValue('none');
  mockWorktreeExists.mockReset().mockResolvedValue(true);
  mockGetUniqueCommitCount.mockReset().mockResolvedValue(0);
  mockGetDefaultBranch.mockReset().mockResolvedValue(git.toBranchName('dev'));
  mockIsPatchEquivalent.mockReset().mockResolvedValue(false);
  mockReadCheckoutHolders.mockReset().mockResolvedValue({ holder: null, releasedRun: null });
  mockReadLocalTips.mockReset().mockResolvedValue({ refExists: true, hasWorktree: true });
  mockReadBranchPrEvidence.mockReset().mockResolvedValue(NO_OPEN_PR);
  mockLoadRepoConfig.mockReset().mockResolvedValue({});
});

describe('readCompletionBlockers', () => {
  it('finds nothing for a clean, pushed branch, asking the PR evidence about its checkout', async () => {
    expect(await readCompletionBlockers(env)).toEqual({ blockers: [], notes: [] });
    expect(mockReadBranchPrEvidence).toHaveBeenCalledWith(
      {
        repoPath: '/test/repo',
        branchName: 'feature-branch',
        remote: 'origin',
        worktreePath: '/test/worktree',
        codebaseId: 'cb-123',
        readOpenPullRequest: expect.any(Function),
      },
      { refExists: true, hasWorktree: true }
    );
  });

  it('does not query status for an absent checkout', async () => {
    mockWorktreeExists.mockResolvedValueOnce(false);
    expect(await reasons()).toEqual([]);
    expect(mockReadRemovalWork).not.toHaveBeenCalled();
  });

  it('refuses uncommitted work, and a status query that fails without calling it work', async () => {
    mockReadRemovalWork.mockResolvedValueOnce('status');
    expect(await messages()).toEqual(['worktree has uncommitted changes']);
    mockReadRemovalWork.mockRejectedValueOnce(new Error('status unavailable'));
    expect(await reasons()).toEqual(['uncommitted_unverified']);
  });

  it('refuses a holder by its display, and a holder read that fails', async () => {
    const holder: CheckoutHolder = {
      reason: 'live_run',
      display: 'run run-live is failed',
      runId: 'run-live-1',
      runStatus: 'failed',
    };
    mockReadCheckoutHolders.mockResolvedValueOnce({ holder, releasedRun: null });
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      { reason: 'held', message: 'run run-live is failed' },
    ]);
    expect(mockReadCheckoutHolders).toHaveBeenCalledWith('env-123');

    mockReadCheckoutHolders.mockRejectedValueOnce(new Error('database is locked'));
    expect(await messages()).toEqual([
      'could not check for a run that owns this environment (database is locked)',
    ]);
  });

  it('refuses an open PR on the configured remote', async () => {
    mockLoadRepoConfig.mockResolvedValueOnce({ worktree: { remote: 'upstream' } });
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'OPEN' });
    mockExecFileAsync.mockImplementation(async (_cmd, args) => {
      if (args.includes('upstream/feature-branch..feature-branch'))
        return { stdout: '', stderr: '' };
      // Any other probe fails, so checking against origin would add a blocker.
      throw new Error('fatal: unknown revision origin/feature-branch');
    });
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      {
        reason: 'open_pull_request',
        message: 'open PR on upstream for feature-branch or containing its commits',
      },
    ]);
    expect(mockGetUniqueCommitCount).toHaveBeenCalledWith(
      '/test/repo',
      'feature-branch',
      'upstream',
      '/test/worktree'
    );
  });

  it('refuses PR evidence it could not read', async () => {
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'UNAVAILABLE', reason: null });
    expect(await messages()).toEqual([
      'could not check for open PRs on origin — refusing to delete unverified',
    ]);
    const reason = 'forge plugin timed out';
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'UNAVAILABLE', reason });
    expect(await messages()).toEqual([
      'could not check for open PRs on origin (forge plugin timed out) — refusing to delete unverified',
    ]);
    mockReadBranchPrEvidence.mockRejectedValueOnce(new Error('rev-parse failed'));
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      {
        reason: 'pull_request_unverified',
        message:
          'could not check for open PRs on origin (rev-parse failed) — refusing to delete unverified',
      },
    ]);
  });

  it('refuses unpushed commits and commits unique to the branch', async () => {
    mockExecFileAsync.mockResolvedValueOnce({ stdout: 'abc1234 wip\n', stderr: '' });
    expect(await messages()).toEqual(['1 commit(s) not pushed to origin']);
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      { reason: 'unique_commits', message: '2 commit(s) unique to this branch or its worktree' },
    ]);
  });

  it('lets a branch with no remote branch through, with a note, when the remote base has its patches', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockImplementation(
      async (_repo, _branch, baseRef) => baseRef === 'origin/dev'
    );
    remoteBranchGone();
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [],
      notes: [
        'no origin/feature-branch on the remote; content is already on origin/dev (squash-merged, or merged locally and never pushed).',
      ],
    });
  });

  it('refuses a branch with no remote branch whose patches are only on the local base', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockImplementation(async (_repo, _branch, baseRef) => baseRef === 'dev');
    remoteBranchGone();
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      {
        reason: 'remote_branch_missing',
        message:
          'no origin/feature-branch on the remote (deleted or never pushed) and content not found on origin/dev',
      },
    ]);
  });

  it("refuses a branch on the remote base whose worktree's HEAD is not, unless the worktree is gone", async () => {
    mockGetUniqueCommitCount.mockResolvedValue(1);
    mockIsPatchEquivalent.mockImplementation(async (_path, rev) => rev !== 'HEAD');
    remoteBranchGone();
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [
        {
          reason: 'remote_branch_missing',
          message:
            'no origin/feature-branch on the remote (deleted or never pushed) and content not found on origin/dev',
        },
      ],
      notes: [],
    });
    expect(mockIsPatchEquivalent).toHaveBeenCalledWith('/test/worktree', 'HEAD', 'origin/dev', {
      throwOnExpectedError: true,
    });
    mockWorktreeExists.mockResolvedValue(false);
    expect(await reasons()).toEqual([]);
  });

  it('refuses a branch with no remote branch when the remote base cannot be read', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockRejectedValueOnce(new Error('unknown revision origin/dev'));
    remoteBranchGone();
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      {
        reason: 'remote_branch_unverified',
        message:
          "could not verify whether feature-branch's content is already on the base branch of origin " +
          '(unknown revision origin/dev)',
      },
    ]);
  });

  it('lets a never-pushed branch with no unique commits through', async () => {
    remoteBranchGone();
    expect(await reasons()).toEqual([]);
  });

  it.each([0, 128, null])(
    'keeps unique commits when the remote ref is present or unverifiable (code=%s)',
    async code => {
      mockGetUniqueCommitCount.mockResolvedValueOnce(1);
      mockIsPatchEquivalent.mockResolvedValue(true);
      mockExecFileAsync.mockImplementation(async (_cmd, args) => {
        if (args.includes('show-ref') && code !== 0)
          throw Object.assign(new Error('ref probe failed'), { code });
        return { stdout: '', stderr: '' };
      });
      expect(await reasons()).toEqual(['unique_commits']);
      expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
    }
  );

  // A log that failed for an unknown reason is not evidence of a squash merge.
  it.each([
    new Error('fatal: could not read Username for https://github.com'),
    new GitFailure('timeout', 'timeout at /repo/unknown revision'),
    new GitFailure('not_repository', 'repository missing'),
  ])('refuses commits it could not verify when the unpushed log fails: %s', async logError => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    mockIsPatchEquivalent.mockResolvedValue(true);
    mockExecFileAsync.mockImplementation(async (_cmd, args) => {
      if (args.includes('log')) throw logError;
      throw missingRef();
    });
    expect(await reasons()).toEqual(['unique_commits', 'commits_unverified']);
    expect(await messages()).toContain(
      `could not verify commits not pushed to origin (${logError.message}) — refusing to delete unverified`
    );
    expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
  });

  it('refuses when the unique commits cannot be counted', async () => {
    mockGetUniqueCommitCount.mockRejectedValueOnce(new Error('git rev-list failed'));
    expect(await reasons()).toEqual(['commits_unverified']);
  });

  it('checks the only remote when it is not origin', async () => {
    mockChooseRemote.mockResolvedValueOnce({ kind: 'remote', name: 'upstream' });
    mockExecFileAsync.mockImplementation(async (_cmd, args) => {
      if (args.includes('upstream/feature-branch..feature-branch'))
        return { stdout: '', stderr: '' };
      throw new Error('fatal: unknown revision origin/feature-branch');
    });
    expect(await readCompletionBlockers(env)).toEqual({ blockers: [], notes: [] });
    expect(mockReadBranchPrEvidence.mock.calls[0]?.[0].remote).toBe('upstream');
    expect(mockGetUniqueCommitCount).toHaveBeenCalledWith(
      '/test/repo',
      'feature-branch',
      'upstream',
      '/test/worktree'
    );
  });

  it('judges a repository with no remote by its unique commits, and says there is no remote', async () => {
    mockChooseRemote.mockResolvedValue({ kind: 'none' });
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [
        {
          reason: 'unique_commits',
          message:
            '2 commit(s) unique to this branch or its worktree, and the repository has no remote',
        },
      ],
      notes: [],
    });
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [],
      notes: [
        'the repository has no remote, so no pull request or push check ran; every commit on feature-branch and in its worktree is on another branch or tag.',
      ],
    });
    expect(mockGetUniqueCommitCount).toHaveBeenCalledWith(
      '/test/repo',
      'feature-branch',
      null,
      '/test/worktree'
    );
    expect(mockReadBranchPrEvidence).not.toHaveBeenCalled();
  });

  it('refuses several remotes with none chosen, listing them and the setting that chooses', async () => {
    mockChooseRemote.mockResolvedValue({ kind: 'ambiguous', remotes: ['upstream', 'fork'] });
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      {
        reason: 'remote_ambiguous',
        message:
          'several remotes (upstream, fork) and none chosen; set worktree.remote in .archon/config.yaml to the remote this branch is pushed to',
      },
    ]);
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    expect(await reasons()).toEqual(['remote_ambiguous', 'unique_commits']);
    expect(mockReadBranchPrEvidence).not.toHaveBeenCalled();
  });

  it('refuses when the remotes or the repo config cannot be read', async () => {
    mockChooseRemote.mockRejectedValueOnce(new Error('git remote failed'));
    expect(await reasons()).toEqual(['remote_unverified']);
    mockLoadRepoConfig.mockRejectedValueOnce(new Error('invalid config.yaml'));
    expect(await messages()).toEqual([
      'could not read which remote to check (invalid config.yaml) — refusing to delete unverified',
    ]);
  });

  it('runs every check, in order, when each one refuses', async () => {
    mockReadRemovalWork.mockResolvedValue('status');
    mockReadCheckoutHolders.mockResolvedValueOnce({
      holder: { reason: 'live_run', display: 'run r is failed', runId: 'r', runStatus: 'failed' },
      releasedRun: null,
    });
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'UNAVAILABLE', reason: null });
    mockGetUniqueCommitCount.mockResolvedValue(2);
    expect(await reasons()).toEqual([
      'uncommitted_work',
      'held',
      'pull_request_unverified',
      'unique_commits',
    ]);
  });
});
