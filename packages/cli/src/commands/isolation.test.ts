/**
 * Tests for `archon complete`. The list and cleanup operations are tested in core.
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
} from '@archon/isolation/types';
import type * as Core from '@archon/core';
import type * as Codebases from '@archon/core/db/codebases';
import type * as IsolationDb from '@archon/core/db/isolation-environments';
import type * as RemoveEnvironment from '@archon/core/services/cleanup/remove-environment';
import type * as MergeVerdict from '@archon/core/services/cleanup/merge-verdict';
import type * as EnvUsers from '@archon/core/db/isolation-env-users';
import type { CheckoutHolder } from '@archon/isolation/types';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type * as Git from '@archon/git';
import type * as Isolation from '@archon/isolation';
import { toBranchName, GitFailure } from '@archon/git';
import { isolationCompleteCommand } from './isolation';

const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(() => mockLogger),
};

mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

const mockListActive = mock<typeof IsolationDb.listActive>(() => Promise.resolve([]));
const mockGetCodebase = mock<typeof Codebases.getCodebase>();
mock.module('@archon/core/db/codebases', () => ({ getCodebase: mockGetCodebase }));
mock.module('@archon/core/db/isolation-environments', () => ({
  findActiveByWorkflow: mock(() => Promise.resolve(null)),
  listActive: mockListActive,
  listByCodebaseWithAge: mock(() => Promise.resolve([])),
  findStaleEnvironments: mock(() => Promise.resolve([])),
  withCheckoutRemoval: mock(),
  create: mock(() => Promise.resolve({ id: 'iso-123' })),
  updateStatus: mock(() => Promise.resolve()),
}));

const mockLoadRepoConfig = mock<typeof Core.loadRepoConfig>(() => Promise.resolve({}));

mock.module('@archon/core', () => ({
  loadRepoConfig: mockLoadRepoConfig,
}));

const mockRemoveEnvironment = mock<typeof RemoveEnvironment.removeEnvironment>(() =>
  Promise.resolve({
    outcome: { kind: 'removed' },
    worktreeRemoved: true,
    branchDeleted: true,
    warnings: [],
  })
);
const mockReadCheckoutHolders = mock<typeof EnvUsers.readCheckoutHolders>(() =>
  Promise.resolve({ holder: null, releasedRun: null })
);
const envUsers = await import('@archon/core/db/isolation-env-users');
mock.module('@archon/core/db/isolation-env-users', () => ({
  ...envUsers,
  readCheckoutHolders: mockReadCheckoutHolders,
}));

function liveRunBlocker(runStatus: WorkflowRunStatus): CheckoutHolder {
  return {
    reason: 'live_run',
    display: `run run-live is ${runStatus}`,
    runId: 'run-live-1',
    runStatus,
  };
}

mock.module('@archon/core/services/cleanup/remove-environment', () => ({
  removeEnvironment: mockRemoveEnvironment,
}));
const mockReadLocalTips = mock<typeof MergeVerdict.readLocalTips>(async () => ({
  refExists: true,
  hasWorktree: true,
}));
const NO_OPEN_PR: MergeVerdict.BranchPrEvidence = {
  state: 'NO_OPEN',
  branchPr: { state: 'NONE' },
  candidates: [],
  hasUnknownCommit: false,
};
const mockReadBranchPrEvidence = mock<typeof MergeVerdict.readBranchPrEvidence>(
  async () => NO_OPEN_PR
);
mock.module('@archon/core/services/cleanup/merge-verdict', () => ({
  readLocalTips: mockReadLocalTips,
  readBranchPrEvidence: mockReadBranchPrEvidence,
  resolveRepoGitContext: mock(),
  resolveMergeRemote: mock(),
  judgeBranchForRemoval: mock(),
  skipReasonFor: mock(),
  NO_MERGE_REMOTE_REASON: 'no merge remote',
  NoMergeRemoteError: class NoMergeRemoteError extends Error {},
}));
const mockWorktreeExists = mock<typeof Git.worktreeExists>(() => Promise.resolve(true));
const mockHasUncommittedChanges = mock<typeof Git.hasUncommittedChangesStrict>(() =>
  Promise.resolve(false)
);
// Default: git reports no unpushed commits.
const mockExecFileAsync = mock<typeof Git.execFileAsync>(() =>
  Promise.resolve({ stdout: '', stderr: '' })
);

const mockGetUniqueCommitCount = mock<typeof Git.getUniqueCommitCount>(() => Promise.resolve(0));
const mockGetDefaultBranch = mock<typeof Git.getDefaultBranch>(() =>
  Promise.resolve(toBranchName('dev'))
);
const mockIsPatchEquivalent = mock<typeof Git.isPatchEquivalent>(() => Promise.resolve(false));

mock.module('@archon/git', () => ({
  removeSafeDirectory: mock(async () => undefined),
  GitFailure,
  hasUncommittedChangesStrict: mockHasUncommittedChanges,
  execFileAsync: mockExecFileAsync,
  toWorktreePath: mock((p: string) => p),
  toRepoPath: mock((p: string) => p),
  toBranchName: mock((b: string) => b),
  worktreeExists: mockWorktreeExists,
  getUniqueCommitCount: mockGetUniqueCommitCount,
  getDefaultBranch: mockGetDefaultBranch,
  isPatchEquivalent: mockIsPatchEquivalent,
}));

const {
  generatedTaskBranch,
  validateWorktreeConfig,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  checkWorktreeStartable: mock(async () => undefined),
  readWorktreeBaseBranch: () => undefined,
  generatedTaskBranch,
  validateWorktreeConfig,
  resolveWorktreeBase: mock(async () => {
    throw new Error('resolveWorktreeBase is not mocked here');
  }),
  refuseUnappliedStartPoint: mock(async () => undefined),
  getPrsForCommit: mock<typeof import('@archon/isolation').getPrsForCommit>(async () => ({
    state: 'NONE',
  })),
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
  releaseRunVerificationImages: mock(async () => undefined),
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
  getIsolationProvider: mock(),
}));

type ActiveEnvironment = Isolation.IsolationEnvironmentRow & {
  codebase_default_cwd: string;
  codebase_name: string;
};

function makeEnvironment(overrides: Partial<ActiveEnvironment> = {}): ActiveEnvironment {
  return {
    id: 'env-123',
    branch_name: 'feature-branch',
    working_path: '/test/worktree',
    codebase_id: 'cb-123',
    codebase_name: 'test-project',
    codebase_default_cwd: '/test/repo',
    workflow_id: 'wf-123',
    workflow_type: 'task',
    status: 'active',
    provider: 'worktree',
    created_by_platform: 'cli',
    created_by_user_id: null,
    metadata: {},
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

const mockEnv = makeEnvironment({ metadata: { worktree_creation_id: 'checkout-proof' } });

describe('isolationCompleteCommand', () => {
  let consoleLogSpy: ReturnType<typeof spyOn>;
  let consoleErrorSpy: ReturnType<typeof spyOn>;
  let consoleWarnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleLogSpy = spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    mockListActive.mockReset().mockResolvedValue([mockEnv]);
    mockGetCodebase.mockReset().mockResolvedValue({
      id: 'cb-123',
      name: 'test-project',
      kind: 'repo',
      default_cwd: '/test/repo',
      repository_url: null,
      default_branch: 'main',
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    });
    mockRemoveEnvironment.mockReset();
    mockWorktreeExists.mockReset().mockResolvedValue(true);
    mockHasUncommittedChanges.mockReset();
    mockHasUncommittedChanges.mockResolvedValue(false);
    mockReadCheckoutHolders.mockReset();
    mockReadCheckoutHolders.mockResolvedValue({ holder: null, releasedRun: null });
    mockExecFileAsync.mockReset();
    // Default: git reports no unpushed commits.
    mockExecFileAsync.mockImplementation(() => Promise.resolve({ stdout: '', stderr: '' }));
    mockReadBranchPrEvidence.mockReset().mockResolvedValue(NO_OPEN_PR);
    mockLoadRepoConfig.mockReset();
    mockLoadRepoConfig.mockResolvedValue({});
    mockGetUniqueCommitCount.mockReset();
    mockGetUniqueCommitCount.mockResolvedValue(0);
    mockGetDefaultBranch.mockReset();
    mockGetDefaultBranch.mockResolvedValue(toBranchName('dev'));
    mockIsPatchEquivalent.mockReset();
    mockIsPatchEquivalent.mockResolvedValue(false);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  it('counts a lookup failure and continues completing the remaining branches', async () => {
    mockListActive
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce([mockEnv]);
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await expect(
      isolationCompleteCommand(['lookup-fails', 'feature-branch'], { force: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'env-123' }),
      expect.anything()
    );
  });

  it('refuses completion when the selected environment cannot be hydrated', async () => {
    mockListActive.mockResolvedValueOnce([mockEnv]);
    mockGetCodebase.mockRejectedValueOnce(new Error('invalid target path'));

    await expect(isolationCompleteCommand(['feature-branch'], { force: true })).rejects.toThrow(
      'Failed to complete'
    );

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  it.each([false, true])('refuses ambiguous branches even with force=%s', async force => {
    mockListActive.mockResolvedValueOnce([
      mockEnv,
      makeEnvironment({
        ...mockEnv,
        id: 'other-env',
        codebase_id: 'other-codebase',
        codebase_default_cwd: '/other/repo',
      }),
    ]);

    await expect(isolationCompleteCommand(['feature-branch'], { force })).rejects.toThrow(
      'Failed to complete'
    );

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('ambiguous'));
  });

  it.each([false, true])('completes an unchanged registration (legacy=%s)', async legacy => {
    const hydrated = makeEnvironment({
      metadata: legacy ? {} : { worktree_registration_id: 'stable-registration' },
    });
    const { codebase_default_cwd, codebase_name, ...row } = hydrated;
    mockListActive.mockResolvedValueOnce([row]);
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await isolationCompleteCommand(['feature-branch'], {});

    expect(mockRemoveEnvironment).toHaveBeenCalledWith(
      { ...row, codebase_default_cwd },
      { discardUncommittedWork: undefined, overrideHolders: undefined, deleteRemoteBranch: true }
    );
  });

  it.each([false, true])('refuses container environments accurately with force=%s', async force => {
    const env = makeEnvironment({ provider: 'container' });
    mockListActive.mockResolvedValueOnce([env]);

    await expect(isolationCompleteCommand(['feature-branch'], { force })).rejects.toThrow(
      'Failed to complete'
    );

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('not a worktree'));
  });

  it.each(['unknown revision', 'bad revision'])(
    'does not classify unrelated %s prose as an absent ref',
    async phrase => {
      mockListActive.mockResolvedValueOnce([mockEnv]);
      mockGetUniqueCommitCount.mockResolvedValueOnce(2);
      mockIsPatchEquivalent.mockResolvedValue(true);
      mockExecFileAsync.mockImplementation(async (_cmd, args) => {
        if (args.includes('log')) throw new GitFailure('timeout', `timeout at /repo/${phrase}`);
        throw Object.assign(new Error('missing ref'), { code: 1 });
      });

      await expect(isolationCompleteCommand(['feature-branch'], {})).rejects.toThrow(
        'Failed to complete'
      );

      expect(mockRemoveEnvironment).not.toHaveBeenCalled();
      expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ 2 commit(s) unique to this branch');
    }
  );

  it.each([0, 128, null])(
    'keeps unique commits when the remote ref is present or unverifiable (code=%s)',
    async code => {
      mockListActive.mockResolvedValueOnce([mockEnv]);
      mockGetUniqueCommitCount.mockResolvedValueOnce(1);
      mockIsPatchEquivalent.mockResolvedValue(true);
      mockExecFileAsync.mockImplementation(async (_cmd, args) => {
        if (args.includes('log')) return { stdout: '', stderr: '' };
        if (code !== 0) throw Object.assign(new Error('ref probe failed'), { code });
        return { stdout: '', stderr: '' };
      });

      await expect(isolationCompleteCommand(['feature-branch'], {})).rejects.toThrow(
        'Failed to complete'
      );

      expect(mockRemoveEnvironment).not.toHaveBeenCalled();
      expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ 1 commit(s) unique to this branch');
    }
  );

  it.each([
    { name: 'unclassified failure', logError: new Error('log failed') },
    { name: 'timeout', logError: new GitFailure('timeout', 'log timed out') },
    {
      name: 'missing repository',
      logError: new GitFailure('not_repository', 'repository missing'),
    },
  ])('refuses unverified push state with zero unique commits: $name', async ({ logError }) => {
    mockListActive.mockResolvedValue([mockEnv]);
    mockGetUniqueCommitCount.mockResolvedValue(0);
    mockIsPatchEquivalent.mockResolvedValue(true);
    mockExecFileAsync.mockImplementation(async (_cmd, args) => {
      if (args.includes('log')) throw logError;
      throw Object.assign(new Error('missing ref'), { code: 1 });
    });

    for (const deleteRemote of [false, true]) {
      await expect(isolationCompleteCommand(['feature-branch'], { deleteRemote })).rejects.toThrow(
        'Failed to complete'
      );
      expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    }
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not verify unpushed commits')
    );
    expect(mockIsPatchEquivalent).not.toHaveBeenCalled();

    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    await isolationCompleteCommand(['feature-branch'], { force: true });
    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('finishes removing the first shared ref before checking the last one', async () => {
    const lastEnv = makeEnvironment({ id: 'last-env', branch_name: 'last' });
    mockListActive
      .mockResolvedValueOnce([makeEnvironment({ branch_name: 'first' })])
      .mockResolvedValueOnce([lastEnv]);
    let firstRemoved = false;
    const removalHeld = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    mockGetUniqueCommitCount.mockImplementation(async () => (firstRemoved ? 1 : 0));
    mockRemoveEnvironment.mockImplementationOnce(async () => {
      started.resolve();
      await removalHeld.promise;
      firstRemoved = true;
      return {
        outcome: { kind: 'removed' },
        worktreeRemoved: true,
        branchDeleted: true,
        warnings: [],
      };
    });

    const completion = isolationCompleteCommand(['first', 'last'], {}).then(
      () => null,
      (error: unknown) => error
    );
    await started.promise;
    try {
      expect(mockGetUniqueCommitCount).toHaveBeenCalledTimes(1);
    } finally {
      removalHeld.resolve();
      expect(await completion).toBeInstanceOf(Error);
    }
    expect(mockGetUniqueCommitCount).toHaveBeenCalledTimes(2);
    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ 1 commit(s) unique to this branch');
  });

  it('asks the PR evidence about the selected repository and its worktree', async () => {
    mockListActive.mockResolvedValueOnce([mockEnv]);
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await isolationCompleteCommand(['feature-branch'], {});

    expect(mockReadLocalTips).toHaveBeenCalledWith(
      mockEnv.codebase_default_cwd,
      'feature-branch',
      mockEnv.working_path
    );
    expect(mockReadBranchPrEvidence).toHaveBeenCalledWith(
      {
        repoPath: mockEnv.codebase_default_cwd,
        branchName: 'feature-branch',
        remote: 'origin',
        worktreePath: mockEnv.working_path,
      },
      { refExists: true, hasWorktree: true }
    );
    // NO_OPEN is also what a non-GitHub remote reports, and it lets completion proceed.
    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('completes a branch when env is found and all checks pass', async () => {
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true });

    expect(mockRemoveEnvironment).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-123' }), {
      discardUncommittedWork: false,
      overrideHolders: false,
      deleteRemoteBranch: true,
    });
  });

  it('prints not found when env does not exist', async () => {
    mockListActive.mockResolvedValueOnce([]);

    await isolationCompleteCommand(['nonexistent-branch'], { force: false, deleteRemote: true });

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Not found'));
  });

  it('does not query status for an absent checkout', async () => {
    mockWorktreeExists.mockResolvedValueOnce(false);
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true });

    expect(mockHasUncommittedChanges).not.toHaveBeenCalled();
    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('blocks a failed status query without calling it uncommitted changes', async () => {
    mockHasUncommittedChanges.mockRejectedValueOnce(new Error('status unavailable'));

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not verify uncommitted changes')
    );
  });

  it('blocks when env has uncommitted changes without --force', async () => {
    const env = makeEnvironment({ branch_name: 'dirty-branch' });
    mockListActive.mockResolvedValueOnce([env]);
    mockHasUncommittedChanges.mockResolvedValueOnce(true);

    await expect(
      isolationCompleteCommand(['dirty-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ uncommitted changes in worktree');
  });

  // The worktree is clean and pushed, so the live-run lock is the only blocker. The
  // environment is the failed run's resume handle; removeEnvironment is what would
  // delete its worktree and its local and remote branch.
  it('refuses a clean, pushed environment a failed run can still resume', async () => {
    mockReadCheckoutHolders.mockResolvedValueOnce({
      holder: liveRunBlocker('failed'),
      releasedRun: null,
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockReadCheckoutHolders).toHaveBeenCalledWith('env-123');
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ run run-live is failed');
  });

  it('refuses when the owning-run lookup fails', async () => {
    mockReadCheckoutHolders.mockRejectedValueOnce(new Error('database is locked'));

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
  });

  it('blocks on an open PR on the configured remote', async () => {
    mockLoadRepoConfig.mockResolvedValueOnce({ worktree: { remote: 'upstream' } });
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'OPEN' });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockReadBranchPrEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ remote: 'upstream' }),
      expect.anything()
    );
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '    ✗ open PR on upstream for feature-branch or containing its commits'
    );
  });

  it('uses the configured remote for the completion commit checks', async () => {
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    mockLoadRepoConfig.mockResolvedValueOnce({ worktree: { remote: 'upstream' } });
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'git' && args.includes('upstream/feature-branch..feature-branch')) {
        return Promise.resolve({ stdout: '', stderr: '' });
      }
      // Any other probe fails, so checking against origin would block completion.
      return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
    });

    await isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true });

    expect(mockGetUniqueCommitCount).toHaveBeenCalledWith(
      '/test/repo',
      'feature-branch',
      'upstream'
    );
    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('blocks when commits are unique to the branch', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ 2 commit(s) unique to this branch');
  });

  it('blocks when there are unpushed commits', async () => {
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        return Promise.resolve({ stdout: 'abc1234 wip: unpushed commit\n', stderr: '' });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('not pushed'));
  });

  it('allows a squash-merged branch whose remote default has its patches', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockImplementation((_repo: string, _branch: string, baseRef: string) =>
      Promise.resolve(baseRef === 'origin/dev')
    );
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        if (args.includes('--ignore-missing')) return Promise.resolve({ stdout: '', stderr: '' });
        return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true });

    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('does not accept patches present only on the local default branch', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockImplementation((_repo: string, _branch: string, baseRef: string) =>
      Promise.resolve(baseRef === 'dev')
    );
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        if (args.includes('--ignore-missing')) return Promise.resolve({ stdout: '', stderr: '' });
        return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('content not found on origin/dev')
    );
  });

  it('still blocks on unique commits when the unpushed probe fails unexpectedly', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(2);
    mockIsPatchEquivalent.mockResolvedValue(true);
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.includes('origin/feature-branch..feature-branch')) {
        return Promise.reject(new Error('fatal: could not read Username for https://github.com'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('    ✗ 2 commit(s) unique to this branch');
    // A probe that failed for an unknown reason is not evidence of a squash merge.
    expect(mockIsPatchEquivalent).not.toHaveBeenCalled();
  });

  it('blocks when the remote default branch cannot be verified', async () => {
    mockGetUniqueCommitCount.mockResolvedValueOnce(1);
    mockIsPatchEquivalent.mockRejectedValueOnce(new Error('unknown revision origin/dev'));
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        if (args.includes('--ignore-missing')) return Promise.resolve({ stdout: '', stderr: '' });
        return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('could not verify'));
  });

  it('allows never-pushed branch with 0 unique commits to complete without --force', async () => {
    // Every commit on the branch is reachable from a surviving ref (so
    // getUniqueCommitCount returns 0), and origin/<branch> does not exist.
    // Combined, there is provably nothing to lose — completion must succeed
    // without --force.
    mockGetUniqueCommitCount.mockResolvedValueOnce(0);
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        if (args.includes('--ignore-missing')) return Promise.resolve({ stdout: '', stderr: '' });
        return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true });

    expect(mockRemoveEnvironment).toHaveBeenCalled();
  });

  it('still blocks when the unique-commit check throws (fail-closed preserved)', async () => {
    // An unverifiable unique-commit count must not be misread as "verified zero",
    // which would let a never-pushed branch complete.
    mockGetUniqueCommitCount.mockRejectedValueOnce(new Error('git rev-list failed'));
    mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
      if (args.includes('show-ref'))
        return Promise.reject(Object.assign(new Error('missing ref'), { code: 1 }));
      if (cmd === 'git' && args.some((a: string) => a.startsWith('origin/'))) {
        if (args.includes('--ignore-missing')) return Promise.resolve({ stdout: '', stderr: '' });
        return Promise.reject(new Error('fatal: unknown revision origin/feature-branch'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not determine unique commits')
    );
  });

  it('refuses when the PR lookup cannot run and still completes later branches', async () => {
    const later = makeEnvironment({ id: 'env-later', branch_name: 'later' });
    mockListActive.mockResolvedValueOnce([makeEnvironment(), later]).mockResolvedValueOnce([later]);
    mockRemoveEnvironment.mockResolvedValue({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'UNAVAILABLE' });

    await expect(
      isolationCompleteCommand(['feature-branch', 'later'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(consoleErrorSpy).toHaveBeenCalledWith('  Blocked: feature-branch');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '    ✗ could not check for open PRs on origin — refusing to delete unverified'
    );
    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'env-later' }),
      expect.anything()
    );
  });

  it('refuses when the PR check throws', async () => {
    mockReadBranchPrEvidence.mockRejectedValueOnce(new Error('rev-parse failed'));

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '    ✗ could not check for open PRs on origin (rev-parse failed) — refusing to delete unverified'
    );
  });

  it('runs every check, in order, when each one blocks', async () => {
    mockHasUncommittedChanges.mockResolvedValue(true);
    mockReadCheckoutHolders.mockResolvedValueOnce({
      holder: liveRunBlocker('failed'),
      releasedRun: null,
    });
    mockReadBranchPrEvidence.mockResolvedValueOnce({ state: 'UNAVAILABLE' });
    mockGetUniqueCommitCount.mockResolvedValue(2);
    await expect(isolationCompleteCommand(['feature-branch'], { force: false })).rejects.toThrow(
      'Failed to complete'
    );
    const order = [
      mockHasUncommittedChanges,
      mockReadCheckoutHolders,
      mockReadBranchPrEvidence,
      mockGetUniqueCommitCount,
    ].map(check => check.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    const blockers = consoleErrorSpy.mock.calls.filter((call: unknown[]) =>
      String(call[0]).startsWith('    ✗ ')
    );
    expect(blockers).toHaveLength(4);
    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
  });

  it('refuses on unique commits when the repo config cannot load', async () => {
    mockLoadRepoConfig.mockRejectedValueOnce(new Error('invalid config.yaml'));

    await expect(
      isolationCompleteCommand(['feature-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');

    expect(mockRemoveEnvironment).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '    ✗ could not determine unique commits (invalid config.yaml) — refusing to delete unverified'
    );
  });

  it('proceeds despite all checks when --force is set', async () => {
    const env = makeEnvironment({ branch_name: 'dirty-branch' });
    mockListActive.mockResolvedValueOnce([env]);
    mockHasUncommittedChanges.mockResolvedValueOnce(true);
    mockReadCheckoutHolders.mockResolvedValueOnce({
      holder: liveRunBlocker('failed'),
      releasedRun: null,
    });
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });

    await isolationCompleteCommand(['dirty-branch'], { force: true, deleteRemote: true });

    expect(mockRemoveEnvironment).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-123' }), {
      discardUncommittedWork: true,
      overrideHolders: true,
      deleteRemoteBranch: true,
    });
  });

  it('counts failed when removeEnvironment throws', async () => {
    const env = makeEnvironment({ branch_name: 'bad-branch' });
    mockListActive.mockResolvedValueOnce([env]);
    mockRemoveEnvironment.mockRejectedValueOnce(new Error('git error: cannot remove worktree'));

    await expect(
      isolationCompleteCommand(['bad-branch'], { force: false, deleteRemote: true })
    ).rejects.toThrow('Failed to complete');
  });

  it.each([
    { outcome: { kind: 'refused', reason: 'has uncommitted changes' } as const, hint: true },
    {
      outcome: { kind: 'held', reason: 'run run-live is running; checkout kept' } as const,
      hint: false,
    },
  ])(
    'reports a kept checkout as Blocked and counts it failed ($outcome.kind)',
    async ({ outcome, hint }) => {
      const env = makeEnvironment({ branch_name: 'kept-branch' });
      mockListActive.mockResolvedValueOnce([env]);
      mockRemoveEnvironment.mockResolvedValueOnce({
        outcome,
        worktreeRemoved: false,
        branchDeleted: false,
        warnings: [],
      });

      await expect(
        isolationCompleteCommand(['kept-branch'], { force: false, deleteRemote: true })
      ).rejects.toThrow('Failed to complete');
      expect(consoleErrorSpy).toHaveBeenCalledWith(`  Blocked: kept-branch — ${outcome.reason}`);
      expect(consoleErrorSpy.mock.calls.flat().includes('    Use --force to override.')).toBe(hint);
    }
  );

  it('surfaces warnings from removeEnvironment result', async () => {
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: false,
      warnings: ["Cannot delete branch 'feature-branch': checked out elsewhere"],
    });

    await isolationCompleteCommand(['feature-branch'], { force: true, deleteRemote: true });

    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('checked out elsewhere'));
  });
});
