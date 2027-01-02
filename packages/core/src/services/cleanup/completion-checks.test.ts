// @archon-test-isolated
/** The completion checks: what each one refuses, and that a check that cannot run refuses. */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type * as Git from '@archon/git';
import type { CheckoutHolder } from '@archon/isolation/types';
import type * as ConfigLoader from '../../config/config-loader';
import type * as EnvUsers from '../../db/isolation-env-users';
import type * as GitLanding from './git-landing';
import type * as MergeVerdict from './merge-verdict';
import { createMockLogger } from '../../test/mocks/logger';

const git = await import('@archon/git');
const { GitFailure } = git;
const mockExecFileAsync = mock<typeof Git.execFileAsync>();
const mockReadRemovalWork = mock<typeof Git.readRemovalWork>();
const mockChooseRemote = mock<typeof Git.chooseRemote>();
const mockWorktreeExists = mock<typeof Git.worktreeExists>();
const mockGetUniqueCommitCount = mock<typeof Git.getUniqueCommitCount>();
mock.module('@archon/git', () => ({
  ...git,
  // `./run-lock` is not mocked: these tests read the remote through the owner cleanup uses.
  chooseRemote: mockChooseRemote,
  execFileAsync: mockExecFileAsync,
  readRemovalWork: mockReadRemovalWork,
  worktreeExists: mockWorktreeExists,
  getUniqueCommitCount: mockGetUniqueCommitCount,
}));

const mockReadCheckoutHolders = mock<typeof EnvUsers.readCheckoutHolders>();
const envUsers = await import('../../db/isolation-env-users');
mock.module('../../db/isolation-env-users', () => ({
  ...envUsers,
  readCheckoutHolders: mockReadCheckoutHolders,
}));

const UNLANDED = { lookedIn: ['origin/dev'], unread: [], unlanded: ['abc1234 wip'] };
const UNMERGED: MergeVerdict.MergeVerdict = { kind: 'unmerged', ...UNLANDED };
const mockJudge = mock<typeof MergeVerdict.judgeBranchForRemoval>();
const mockReadSettingsBase = mock<typeof MergeVerdict.readSettingsBase>();
const mergeVerdict = await import('./merge-verdict');
mock.module('./merge-verdict', () => ({
  ...mergeVerdict,
  judgeBranchForRemoval: mockJudge,
  readSettingsBase: mockReadSettingsBase,
}));
const mockLandedByContent = mock<typeof GitLanding.landedByContent>();
const gitLanding = await import('./git-landing');
mock.module('./git-landing', () => ({
  ...gitLanding,
  readLocalTips: async () => ({ refExists: true, hasWorktree: true }),
  landingBases: async () => ({
    found: [{ name: 'refs/heads/dev', commit: 'a'.repeat(40) }],
    unread: [],
  }),
  landedByContent: mockLandedByContent,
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
  mockReadCheckoutHolders.mockReset().mockResolvedValue({ holder: null, releasedRun: null });
  mockJudge.mockReset().mockResolvedValue(UNMERGED);
  mockReadSettingsBase.mockReset().mockResolvedValue({ branch: 'dev' });
  mockLandedByContent.mockReset().mockResolvedValue({ base: null, unread: [] });
  mockLoadRepoConfig.mockReset().mockResolvedValue({});
});

describe('readCompletionBlockers', () => {
  it('lets an unmerged branch through when every commit survives elsewhere', async () => {
    expect(await readCompletionBlockers(env)).toEqual({ blockers: [], notes: [] });
  });

  it('lets landed work through with the proof, whatever is unpushed or unique', async () => {
    mockJudge.mockResolvedValueOnce({ kind: 'merged', proof: 'its work is on origin/dev' });
    mockGetUniqueCommitCount.mockResolvedValue(2);
    mockExecFileAsync.mockResolvedValue({ stdout: 'abc1234 wip\n', stderr: '' });
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [],
      notes: [expect.stringContaining('origin/dev')],
    });
  });

  it('still refuses uncommitted work when the commits have landed', async () => {
    mockJudge.mockResolvedValueOnce({ kind: 'merged', proof: 'its work is on origin/dev' });
    mockReadRemovalWork.mockResolvedValueOnce('status');
    expect(await reasons()).toEqual(['uncommitted_work']);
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
    mockJudge.mockResolvedValueOnce({ kind: 'kept', cause: 'open_pr', reason: 'PR is open' });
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

  it('refuses a pull request lookup that could not run', async () => {
    const reason = 'forge plugin timed out';
    mockJudge.mockResolvedValueOnce({ kind: 'kept', cause: 'pr_unverified', reason });
    expect((await readCompletionBlockers(env)).blockers).toEqual([
      { reason: 'pull_request_unverified', message: expect.stringContaining(reason) },
    ]);
  });

  it('refuses a landing check that could not run, and still counts the commits', async () => {
    mockJudge.mockRejectedValueOnce(new Error('could not resolve host'));
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    const { blockers } = await readCompletionBlockers(env);
    expect(blockers.map(({ reason }) => reason)).toEqual(['landing_unverified', 'unique_commits']);
    expect(blockers[0]?.message).toContain('could not resolve host');
  });

  it('refuses unpushed commits', async () => {
    mockExecFileAsync.mockResolvedValueOnce({ stdout: 'abc1234 wip\n', stderr: '' });
    expect(await messages()).toEqual(['1 commit(s) not pushed to origin']);
  });

  it.each([
    UNMERGED,
    { kind: 'kept', cause: 'unknown_commit', reason: 'not found', ...UNLANDED },
  ] as const)('names what did not land and what it could not read: $kind', async verdict => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    mockJudge.mockResolvedValueOnce({ ...verdict, unread: ['this Git has no merge-tree'] });
    const { blockers } = await readCompletionBlockers(env);
    expect(blockers.map(({ reason }) => reason)).toEqual(['unique_commits']);
    for (const named of ['origin/dev', 'abc1234 wip', 'this Git has no merge-tree'])
      expect(blockers[0]?.message).toContain(named);
  });

  // A log that failed for an unknown reason is not evidence of a squash merge.
  it.each([
    new Error('fatal: could not read Username for https://github.com'),
    new GitFailure('timeout', 'timeout at /repo/unknown revision'),
    new GitFailure('not_repository', 'repository missing'),
  ])('refuses commits it could not verify when the unpushed log fails: %s', async logError => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    mockExecFileAsync.mockRejectedValue(logError);
    expect(await reasons()).toEqual(['commits_unverified', 'unique_commits']);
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
    expect(mockJudge.mock.calls[0]?.[0].remote).toBe('upstream');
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
          message: expect.stringContaining('the repository has no remote'),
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
    expect(mockJudge).not.toHaveBeenCalled();
  });

  it('lets work that landed on a local base through when there is no remote', async () => {
    mockChooseRemote.mockResolvedValue({ kind: 'none' });
    mockGetUniqueCommitCount.mockResolvedValue(2);
    mockLandedByContent.mockResolvedValueOnce({ base: 'refs/heads/dev' });
    expect(await readCompletionBlockers(env)).toEqual({
      blockers: [],
      notes: [expect.stringContaining('refs/heads/dev')],
    });
    mockLandedByContent.mockRejectedValueOnce(new Error('git failed'));
    expect(await reasons()).toEqual(['landing_unverified', 'unique_commits']);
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
    expect(mockJudge).not.toHaveBeenCalled();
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
    mockJudge.mockResolvedValueOnce({
      kind: 'kept',
      cause: 'pr_unverified',
      reason: 'no login',
    });
    mockGetUniqueCommitCount.mockResolvedValue(2);
    expect(await reasons()).toEqual([
      'uncommitted_work',
      'held',
      'pull_request_unverified',
      'unique_commits',
    ]);
  });
});
