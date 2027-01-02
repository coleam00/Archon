/** Creating a worktree, or adopting the one already there, for an isolation request. */
import {
  TEST_ARCHON_HOME,
  addSafeDirectorySpy,
  errno,
  execSpy,
  getCurrentBranchStrictSpy,
  chooseRemoteSpy,
  getGitCheckoutIdentitySpy,
  gitCalls,
  holdSetupLockFromAdd,
  inspectRemoteBranchSpy,
  listWorktreesSpy,
  mockAccess,
  mockRm,
  gitAnswer,
  ranGit,
  ranGitOn,
  REPO,
  readWorktreeLockSpy,
  realGit,
  refreshWorktreeIndexSpy,
  resetWorktreeMocks,
  START_COMMIT,
  fetchBaseBranchSpy,
  syncWorkspaceSpy,
  taskRequest,
  unlockWorktreeSpy,
  verifyWorktreeOwnershipSpy,
  localBranchExistsSpy,
  worktreeExistsSpy,
} from './worktree-test-fixture';
import { describe, test, expect, beforeEach, afterEach, spyOn, mock, type Mock } from 'bun:test';
import { join, resolve } from 'node:path';
import * as git from '@archon/git';
import * as worktreeCopy from '../worktree-copy';
import * as worktreeLink from '../worktree-link';
import type {
  IsolationRequest,
  TaskBranchSelection,
  WorktreeCreateConfig,
  WorktreeSetupInput,
} from '../types';
import { classifyIsolationError } from '../errors';
import { WorktreeProvider } from './worktree';
import { refuseUnappliedStartPoint } from './worktree/adopt';

let provider: WorktreeProvider;
beforeEach(() => {
  resetWorktreeMocks();
  provider = new WorktreeProvider(async () => ({ baseBranch: git.toBranchName('main') }));
});

const withConfig = (config: WorktreeCreateConfig): WorktreeProvider =>
  new WorktreeProvider(async () => config);
// What create records: the canonical form, which on Windows gives a rootless fixture path a drive.
const worktreePath = (): string => resolve(provider.getWorktreePath(taskRequest, 'archon/task-42'));
const worktreeAdds = (): string[][] =>
  gitCalls().filter(args => args.includes('worktree') && args.includes('add'));
/** `branch` was created at the commit `startPoint` names, then checked out by a locked add. */
const expectNewBranch = (branch: string, startPoint: string, commit = START_COMMIT): void => {
  const inRepo = (...args: string[]): string[] => ['-C', '/workspace/repo', ...args];
  expect(gitCalls()).toContainEqual(
    inRepo('rev-parse', '--verify', '--quiet', '--end-of-options', `${startPoint}^{commit}`)
  );
  expect(gitCalls()).toContainEqual(inRepo('branch', '--no-track', branch, commit));
  expect(gitCalls()).toContainEqual([...LOCKED_ADD, branch]);
};
const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  const thrown: unknown = await promise.then(
    () => undefined,
    cause => cause
  );
  if (!(thrown instanceof Error)) throw new Error('Expected create() to reject with an Error');
  return thrown;
};
// `.gitmodules` exists; a worktree path exists only between its own add and remove.
const gitmodulesPresent = (): void => {
  mockAccess.mockImplementation(async (path: unknown) => {
    if (
      typeof path === 'string' &&
      !path.endsWith('.gitmodules') &&
      (!ranGitOn('add', path) || ranGitOn('remove', path))
    ) {
      throw errno('ENOENT');
    }
  });
};
const LOCKED_ADD = [
  '-C',
  '/workspace/repo',
  'worktree',
  'add',
  '--lock',
  '--reason',
  expect.stringMatching(/^archon: worktree setup in progress: .+/),
  expect.any(String),
];

describe('a new checkout', () => {
  test('creates a worktree on a new branch', async () => {
    const env = await provider.create(taskRequest);

    expect(env.provider).toBe('worktree');
    expect(env.branchName).toBe(git.toBranchName('archon/task-42'));
    expect(env.metadata).toHaveProperty('branchCreated', true);
    expect(env.workingPath).toContain('task-42');
    expect(env.status).toBe('active');
    expectNewBranch('archon/task-42', 'refs/remotes/origin/main');
  });

  test('records the commit it cut the new branch from', async () => {
    const env = await provider.create(taskRequest);

    expect(env.metadata).toMatchObject({ adopted: false, cutFromCommit: START_COMMIT });
  });

  test('a start point that names no commit is refused before a branch is made', async () => {
    execSpy.mockResolvedValue({ stdout: '', stderr: '' });

    const error = await rejection(provider.create(taskRequest));

    expect(error).toMatchObject({ kind: 'start_commit_missing' });
    expect(error.message).toContain("'refs/remotes/origin/main' names no commit");
    expect(ranGit('branch')).toBe(false);
    expect(worktreeAdds()).toEqual([]);
  });

  test('a start point git cannot look up fails with its error before a branch is made', async () => {
    const failure = new git.GitFailure(
      'unclassified',
      'rev-parse failed',
      Object.assign(new Error('rev-parse'), { code: 128 })
    );
    execSpy.mockImplementation(async (_cmd, args) => {
      if (args.includes('rev-parse')) throw failure;
      return gitAnswer(args);
    });

    expect(await rejection(provider.create(taskRequest))).toBe(failure);
    expect(ranGit('branch')).toBe(false);
    expect(worktreeAdds()).toEqual([]);
  });

  test('checks out an existing branch as it is', async () => {
    localBranchExistsSpy.mockResolvedValue(true);

    const env = await provider.create(taskRequest);

    expect(env.metadata).toHaveProperty('branchCreated', false);
    expect(env.metadata).not.toHaveProperty('cutFromCommit');
    expect(env.resolvedBaseBranch).toBeUndefined();
    expect(gitCalls().some(args => args.includes('branch') && args.includes('-f'))).toBe(false);
    expect(gitCalls()).toContainEqual([...LOCKED_ADD, 'archon/task-42']);
  });

  test('checks out an existing remote-only branch with no known base', async () => {
    const branch = 'archon/task-42';
    inspectRemoteBranchSpy.mockImplementation(async (_target, name) => ({
      status: 'available',
      exists: name === branch,
    }));

    const env = await provider.create(taskRequest);

    expect(env.resolvedBaseBranch).toBeUndefined();
    expect(env.metadata).not.toHaveProperty('cutFromCommit');
    expect(env.metadata).toHaveProperty('branchCreated', true);
    expectNewBranch(branch, `refs/remotes/origin/${branch}`);
    expect(gitCalls()).toContainEqual([
      '-C',
      env.workingPath,
      'branch',
      '--set-upstream-to',
      `origin/${branch}`,
    ]);
  });

  test('refreshes the index of a worktree it created, once, after creating it', async () => {
    let addedBeforeRefresh = false;
    refreshWorktreeIndexSpy.mockImplementation(async () => {
      addedBeforeRefresh = worktreeAdds().length > 0;
    });

    const env = await provider.create(taskRequest);

    expect(refreshWorktreeIndexSpy.mock.calls).toEqual([[git.toWorktreePath(env.workingPath)]]);
    expect(addedBeforeRefresh).toBe(true);
  });

  test('a failed index refresh still creates the worktree', async () => {
    refreshWorktreeIndexSpy.mockRejectedValue(new Error('index.lock exists'));

    const env = await provider.create(taskRequest);

    expect(env.status).toBe('active');
  });

  test('trusts a new checkout before Git reads, submodules, refresh, and identity', async () => {
    const access = mockAccess.getMockImplementation();
    if (!access) throw new Error('Missing filesystem fixture');
    mockAccess.mockImplementation(async path => {
      if (typeof path === 'string' && path.endsWith('.gitmodules')) return;
      await access(path);
    });
    const assertTrusted = (path: string): void => {
      expect(addSafeDirectorySpy.mock.calls.map(([trusted]) => trusted)).toContain(
        git.toRepoPath(path)
      );
    };
    execSpy.mockImplementation(async (_command, args) => {
      if (args[0] === '-C' && args[1] !== taskRequest.canonicalRepoPath) {
        assertTrusted(args[1]);
      }
      return gitAnswer(args);
    });
    refreshWorktreeIndexSpy.mockImplementation(async path => assertTrusted(path));
    getGitCheckoutIdentitySpy.mockImplementation(async path => {
      assertTrusted(path);
      return { gitDir: '/git/worktrees/test', commonGitDir: '/git', linkedWorktree: true };
    });

    const env = await provider.create(taskRequest);
    expect(addSafeDirectorySpy.mock.calls).toEqual([
      [git.toRepoPath(env.workingPath), git.toRepoPath(taskRequest.canonicalRepoPath)],
    ]);
    expect(ranGit('submodule')).toBe(true);
    expect(refreshWorktreeIndexSpy).toHaveBeenCalled();
    expect(getGitCheckoutIdentitySpy).toHaveBeenCalled();
  });

  test('safe directory failure prevents setup and environment return', async () => {
    addSafeDirectorySpy.mockRejectedValueOnce(new Error('config locked'));
    await expect(provider.create(taskRequest)).rejects.toThrow('config locked');
    expect(refreshWorktreeIndexSpy).not.toHaveBeenCalled();
    expect(getGitCheckoutIdentitySpy).not.toHaveBeenCalled();
  });

  test('does not run git checkout or reset --hard on canonical repo', async () => {
    await provider.create(taskRequest);

    expect(gitCalls().filter(args => args.includes('checkout'))).toEqual([]);
    expect(gitCalls().filter(args => args.includes('reset') && args.includes('--hard'))).toEqual(
      []
    );
  });

  test('creates worktree under project-scoped path for locally-registered repo', async () => {
    const env = await provider.create({
      codebaseId: 'cb-local',
      project: { name: 'Widinglabs/sasha-demo', storage_key: null, repository_url: null },
      canonicalRepoPath: git.toRepoPath('/Users/rasmus/Projects/sasha-demo'), // not under workspaces
      identifier: 'fix-issue-42',
    });

    const projectWorktrees = join(
      TEST_ARCHON_HOME,
      'workspaces',
      'Widinglabs',
      'sasha-demo',
      'worktrees'
    );
    expect(env.workingPath).toBe(resolve(projectWorktrees, env.branchName));
  });

  test('refuses anything already at the path without removing it', async () => {
    mockAccess.mockResolvedValue(undefined);
    await expect(provider.create(taskRequest)).rejects.toThrow(
      'something already occupies this path'
    );
    expect(mockRm).not.toHaveBeenCalled();
    expect(ranGit('add')).toBe(false);
  });

  test('throws when checking the path fails with a non-ENOENT error', async () => {
    mockAccess.mockRejectedValue(errno('EACCES', 'EACCES: permission denied'));

    await expect(provider.create(taskRequest)).rejects.toThrow('EACCES: permission denied');
  });
});

describe('task branches', () => {
  const task = (taskBranch: TaskBranchSelection | undefined): IsolationRequest => ({
    ...taskRequest,
    identifier: taskBranch?.kind === 'existing' ? 'adopt-run-1' : 'test-adapters',
    taskBranch,
  });
  const fromAdapters = task({
    kind: 'new',
    fromBranch: git.toBranchName('feature/extract-adapters'),
  });
  const existingLivePr = task({ kind: 'existing', branch: git.toBranchName('feature/live-pr') });
  const ALREADY_EXISTS = 'already exists';

  test('throws when branch already exists and fromBranch is specified', async () => {
    localBranchExistsSpy.mockResolvedValue(true);

    await expect(provider.create(fromAdapters)).rejects.toThrow(ALREADY_EXISTS);
  });

  test('refuses --from when the branch exists only on the remote', async () => {
    inspectRemoteBranchSpy.mockImplementation(async (_target, name) => ({
      status: 'available',
      exists: name === 'archon/task-test-adapters',
    }));

    await expect(provider.create(fromAdapters)).rejects.toThrow(ALREADY_EXISTS);
    expect(ranGit('worktree')).toBe(false);
  });

  test('a failed remote branch lookup creates nothing and keeps its evidence', async () => {
    inspectRemoteBranchSpy.mockResolvedValue({
      status: 'unavailable',
      evidence: 'git ls-remote origin exited with code 128: fatal: unable to access remote',
    });

    await expect(provider.create(task(undefined))).rejects.toThrow('unable to access remote');
    expect(ranGit('worktree')).toBe(false);
  });

  test('checks out an exact existing task branch without creating or syncing a branch', async () => {
    const env = await provider.create(existingLivePr);

    expect(env.branchName).toBe(git.toBranchName('feature/live-pr'));
    expect(env.metadata).toMatchObject({ adopted: true, adoptedFrom: 'branch' });
    // Adoption continues an existing branch; it never claims a cut-from commit.
    expect(Object.hasOwn(env.metadata, 'cutFromCommit')).toBe(false);
    expect(env.resolvedBaseBranch).toBeUndefined();
    expect(fetchBaseBranchSpy).not.toHaveBeenCalled();
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      [...LOCKED_ADD, 'feature/live-pr'],
      expect.any(Object)
    );
  });

  test("refuses an exact existing task branch when Git's worktree list cannot be read for adoption", async () => {
    // Only the adoption lookup fails; every later list and registration read succeeds.
    const gitMessage = 'fatal: bad config line 1 in file /test/.gitconfig';
    listWorktreesSpy.mockRejectedValueOnce(
      new git.GitFailure(
        'unclassified',
        gitMessage,
        Object.assign(new Error(gitMessage), { code: 128 })
      )
    );

    await expect(provider.create(existingLivePr)).rejects.toThrow(gitMessage);
    expect(worktreeAdds()).toEqual([]);
  });

  test("does not remove another attempt's worktree when add fails", async () => {
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('worktree') && args.includes('add')) {
        throw new Error('checkout interrupted');
      }
      return { stdout: '', stderr: '' };
    });
    mockAccess.mockRejectedValueOnce(errno('ENOENT')).mockResolvedValue(undefined);
    readWorktreeLockSpy.mockResolvedValue({
      reason: 'archon: worktree setup in progress: other-attempt',
    });

    await expect(provider.create(existingLivePr)).rejects.toThrow('checkout interrupted');
    expect(ranGit('remove')).toBe(false);
    expect(mockRm).not.toHaveBeenCalled();
  });

  test('reuses an exact task branch worktree discovered outside the expected path', async () => {
    listWorktreesSpy.mockResolvedValue([
      {
        path: git.toWorktreePath('/external/worktrees/feature-live-pr'),
        branch: git.toBranchName('feature/live-pr'),
      },
    ]);
    verifyWorktreeOwnershipSpy.mockImplementation(async path => {
      expect(addSafeDirectorySpy).toHaveBeenCalledWith(git.toRepoPath(path));
    });

    const env = await provider.create(existingLivePr);

    expect(verifyWorktreeOwnershipSpy).toHaveBeenCalledWith(
      resolve('/external/worktrees/feature-live-pr'),
      existingLivePr.canonicalRepoPath
    );
    expect(env.workingPath).toBe(resolve('/external/worktrees/feature-live-pr'));
    expect(env.resolvedBaseBranch).toBeUndefined();
    expect(env.metadata).toMatchObject({ adopted: true, adoptedFrom: 'branch' });
    expect(fetchBaseBranchSpy).not.toHaveBeenCalled();
  });

  test('refuses an expected-path worktree on a different branch', async () => {
    worktreeExistsSpy.mockResolvedValueOnce(true);
    getCurrentBranchStrictSpy.mockResolvedValueOnce(git.toBranchName('other/branch'));

    await expect(provider.create(existingLivePr)).rejects.toThrow("found 'other/branch'");
  });

  test('preserves an unexpected current-branch probe failure', async () => {
    worktreeExistsSpy.mockResolvedValueOnce(true);
    getCurrentBranchStrictSpy.mockRejectedValueOnce(new Error('git probe timed out'));

    await expect(provider.create(existingLivePr)).rejects.toThrow(/git probe timed out/);
  });
});

describe('adopting an existing checkout', () => {
  test('adopts the worktree at the expected path without syncing, setting up or refreshing it', async () => {
    worktreeExistsSpy.mockResolvedValue(true);
    const copy = spyOn(worktreeCopy, 'copyWorktreeFiles').mockResolvedValue({
      copied: [],
      problems: [],
    });
    try {
      const env = await withConfig({ copyFiles: ['.env'] }).create(taskRequest);

      expect(env.resolvedBaseBranch).toBeUndefined();
      expect(env.metadata).toHaveProperty('adopted', true);
      expect(env.workingPath).toContain('task-42');
      expect(ranGit('add')).toBe(false);
      expect(fetchBaseBranchSpy).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      expect(refreshWorktreeIndexSpy).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
    }
  });

  test('trusts an existing checkout before ownership verification', async () => {
    worktreeExistsSpy.mockResolvedValue(true);
    verifyWorktreeOwnershipSpy.mockImplementation(async path => {
      expect(addSafeDirectorySpy).toHaveBeenCalledWith(git.toRepoPath(path));
    });
    const env = await provider.create(taskRequest);
    expect(env.metadata.adopted).toBe(true);
  });

  test('refuses a worktree belonging to a different clone', async () => {
    worktreeExistsSpy.mockResolvedValue(true);
    verifyWorktreeOwnershipSpy.mockRejectedValueOnce(
      new Error('Worktree belongs to a different clone (/different/repo/.git).')
    );

    await expect(provider.create(taskRequest)).rejects.toThrow(/belongs to a different clone/);
  });

  test.each([
    // Another start's setup holds the checkout, or died holding it: its id is named.
    { reason: 'archon: worktree setup in progress: another-attempt', attempt: 'another-attempt' },
    // The marker v0.11 wrote names no attempt, so nobody's ownership can be shown.
    { reason: 'archon: worktree setup in progress', attempt: undefined },
  ])(
    'refuses a worktree locked by an unfinished setup without advising its removal ($reason)',
    async ({ reason, attempt }) => {
      worktreeExistsSpy.mockResolvedValue(true);
      readWorktreeLockSpy.mockResolvedValue({ reason });

      const error = await rejection(provider.create(taskRequest));

      expect(error.message).toMatch(/its setup did not finish/);
      const userMessage = classifyIsolationError(error);
      expect(userMessage).toContain(worktreePath());
      // The checkout may be another start's live one: nothing here may say to remove it.
      expect(userMessage).not.toMatch(/\bremove\b/i);
      if (attempt) expect(userMessage).toContain(attempt);
      // Refusing is the whole point: nothing may be created over it either.
      expect(ranGit('add')).toBe(false);
    }
  );

  test('adopts a worktree locked by someone other than a setup in progress', async () => {
    worktreeExistsSpy.mockResolvedValue(true);
    // A user lock (portable media, manual pin) is not Archon's marker and says
    // nothing about whether setup finished.
    readWorktreeLockSpy.mockResolvedValue({ reason: 'on the external drive' });

    const env = await provider.create(taskRequest);

    expect(env.metadata).toHaveProperty('adopted', true);
  });
});

describe('base branch and remote', () => {
  const baseFetched = (branch: string | undefined, remote = 'origin') =>
    expect(fetchBaseBranchSpy).toHaveBeenCalledWith('/workspace/repo', branch, { remote });
  const cutFrom = (startPoint: string, branch = 'archon/task-42', commit = START_COMMIT) =>
    expectNewBranch(branch, startPoint, commit);

  test('cuts from <remote>/<configured base> after fetching it', async () => {
    fetchBaseBranchSpy.mockResolvedValue(git.toBranchName('develop'));

    await withConfig({ baseBranch: git.toBranchName('develop') }).create(taskRequest);

    baseFetched('develop');
    cutFrom('refs/remotes/origin/develop');
  });

  test('lets the fetch auto-detect the base when nothing names one', async () => {
    await withConfig({}).create(taskRequest);

    baseFetched(undefined);
  });

  test('uses request baseBranch when no config baseBranch is set', async () => {
    fetchBaseBranchSpy.mockResolvedValue(git.toBranchName('develop'));

    await withConfig({}).create({ ...taskRequest, baseBranch: git.toBranchName('develop') });

    baseFetched('develop');
    cutFrom('refs/remotes/origin/develop');
  });

  test('returns the base selected by the fetch rather than the request hint', async () => {
    fetchBaseBranchSpy.mockResolvedValueOnce(git.toBranchName('detected-release'));

    const env = await withConfig({}).create(taskRequest);

    expect(env.resolvedBaseBranch).toBe('detected-release');
    cutFrom('refs/remotes/origin/detected-release');
  });

  test('uses configured baseBranch over request baseBranch when both are set', async () => {
    const env = await provider.create({ ...taskRequest, baseBranch: git.toBranchName('develop') });

    expect(env.resolvedBaseBranch).toBe('main');

    baseFetched('main');
  });

  test('uses request baseOverride over configured baseBranch and request baseBranch', async () => {
    fetchBaseBranchSpy.mockResolvedValue(git.toBranchName('epic/foo'));

    const env = await provider.create({
      ...taskRequest,
      baseBranch: git.toBranchName('develop'),
      baseOverride: git.toBranchName('epic/foo'),
    });

    expect(env.resolvedBaseBranch).toBe('epic/foo');
    // --base (baseOverride) is the top precedence level.
    baseFetched('epic/foo');
    cutFrom('refs/remotes/origin/epic/foo');
  });

  test('fast-forwards a managed clone before cutting', async () => {
    const repoPath = '/test/.archon/workspaces/owner/repo/source';
    await withConfig({}).create({
      ...taskRequest,
      project: { name: 'owner/repo', storage_key: null, repository_url: null },
      canonicalRepoPath: git.toRepoPath(repoPath),
    });

    expect(syncWorkspaceSpy).toHaveBeenCalledWith(repoPath, undefined, { remote: 'origin' });
  });

  test('only fetches a repository registered in place inside the workspaces', async () => {
    const repoPath = '/test/.archon/workspaces/mine/repo';
    await withConfig({}).create({
      ...taskRequest,
      project: { name: 'owner/repo', storage_key: null, repository_url: null },
      canonicalRepoPath: git.toRepoPath(repoPath),
    });

    expect(fetchBaseBranchSpy).toHaveBeenCalledWith(repoPath, undefined, { remote: 'origin' });
    expect(syncWorkspaceSpy).not.toHaveBeenCalled();
  });

  test('a fetch failure fails creation and keeps its evidence', async () => {
    fetchBaseBranchSpy.mockRejectedValue(new Error('Network timeout'));

    await expect(provider.create(taskRequest)).rejects.toThrow('Network timeout');
    expect(worktreeAdds()).toEqual([]);
  });

  test.each([
    ['worktree.baseBranch', { baseBranch: git.toBranchName('gone') }, {}, 'worktree.baseBranch'],
    [
      "the project's base branch",
      {},
      { baseBranch: git.toBranchName('gone') },
      '--clear-base-branch',
    ],
    [
      'the base the start was given',
      {},
      { baseOverride: git.toBranchName('gone') },
      'the base this start was given',
    ],
  ] as const)(
    'a base branch the remote lacks, named by %s, fails with the fix for that setting',
    async (_label, config, request, fix) => {
      const missing = new git.ConfiguredBaseBranchNotFoundError('gone', 'origin');
      fetchBaseBranchSpy.mockRejectedValue(missing);

      const failure = await withConfig(config)
        .create({ ...taskRequest, ...request })
        .catch((error: unknown) => error);
      // Not wrapped in network advice: the branch is proven absent.
      expect(failure).toBeInstanceOf(git.ConfiguredBaseBranchNotFoundError);
      expect(failure).toMatchObject({ branch: 'gone', remote: 'origin', cause: missing });
      const message = (failure as Error).message;
      expect(message).toContain(fix);
      if (fix !== 'worktree.baseBranch') expect(message).not.toContain('config.yaml');
    }
  );

  test('throws with config error details when repo config fails to load', async () => {
    const failing = new WorktreeProvider(async () => {
      throw new Error('Config load failed');
    });

    await expect(failing.create(taskRequest)).rejects.toThrow('Config load failed');
  });

  test('uses the configured remote without auto-detecting one', async () => {
    await withConfig({ baseBranch: git.toBranchName('main'), remote: 'mar' }).create(taskRequest);

    baseFetched('main', 'mar');
    cutFrom('refs/remotes/mar/main');
  });

  test('auto-detects remote when not configured', async () => {
    chooseRemoteSpy.mockResolvedValue({ kind: 'remote', name: 'upstream' });

    await provider.create(taskRequest);

    baseFetched('main', 'upstream');
  });

  test('a start commit is cut from as is, with no fetch', async () => {
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => ({
      stdout: args.includes('abc123^{commit}') ? 'abc123\n' : '',
      stderr: '',
    }));
    const env = await withConfig({}).create({
      ...taskRequest,
      identifier: 'layered',
      startCommit: { commit: 'abc123', branch: git.toBranchName('dev') },
    });

    expect(fetchBaseBranchSpy).not.toHaveBeenCalled();
    expect(env.resolvedBaseBranch).toBe('dev');
    cutFrom('abc123', 'archon/task-layered', 'abc123');
  });

  test('a start commit read in another clone is fetched here before the cut', async () => {
    let fetched = false;
    fetchBaseBranchSpy.mockImplementation(async () => {
      fetched = true;
      return git.toBranchName('dev');
    });
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
      // `rev-parse --verify --quiet` prints nothing for a commit this repository lacks.
      const found = fetched && args.includes('abc123^{commit}');
      return { stdout: found ? 'abc123\n' : '', stderr: '' };
    });
    const request = {
      ...taskRequest,
      identifier: 'layered',
      startCommit: { commit: 'abc123', branch: git.toBranchName('dev') },
    };

    await withConfig({}).create(request);
    baseFetched('dev');
    cutFrom('abc123', 'archon/task-layered', 'abc123');
  });

  test('a start commit the fetch does not bring refuses instead of cutting from another', async () => {
    // The commit stays missing: `rev-parse --verify --quiet` prints nothing for it.
    execSpy.mockImplementation(async () => ({ stdout: '', stderr: '' }));

    await expect(
      withConfig({}).create({
        ...taskRequest,
        identifier: 'rewritten',
        startCommit: { commit: 'abc123', branch: git.toBranchName('dev') },
      })
    ).rejects.toThrow('Commit abc123');
  });

  test("a task's fromBranch is its start point, not remote-prefixed and never the fetched base", async () => {
    const env = await withConfig({
      baseBranch: git.toBranchName('main'),
      remote: 'upstream',
    }).create({
      ...taskRequest,
      identifier: 'my-feature',
      taskBranch: { kind: 'new', fromBranch: git.toBranchName('develop') },
    });

    expect(env.resolvedBaseBranch).toBe('main');
    baseFetched('main', 'upstream');
    cutFrom('develop', 'archon/task-my-feature');
  });

  test("a pull request's head that is not here is fetched from the configured remote", async () => {
    const prHead = { commit: 'abc123', ref: 'refs/merge-requests/42/head' };
    let fetched = false;
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('fetch')) fetched = true;
      const found = fetched && args.includes('abc123^{commit}');
      return { stdout: found ? 'abc123\n' : '', stderr: '' };
    });

    await withConfig({ remote: 'upstream' }).create({
      ...taskRequest,
      taskBranch: { kind: 'new', fromBranch: git.toBranchName(prHead.commit) },
      prHead,
    });

    expect(gitCalls().filter(args => args.includes('fetch'))).toEqual([
      expect.arrayContaining(['-C', '/workspace/repo', 'upstream', prHead.ref]),
    ]);
    cutFrom(prHead.commit, 'archon/task-42', prHead.commit);
  });

  test('throws actionable error when remote is ambiguous', async () => {
    chooseRemoteSpy.mockResolvedValue({ kind: 'ambiguous', remotes: ['jan', 'feb', 'mar'] });

    await expect(provider.create(taskRequest)).rejects.toThrow('Cannot determine git remote');
    // No sync attempted from an unknown remote
    expect(fetchBaseBranchSpy).not.toHaveBeenCalled();
  });
});

describe('submodules', () => {
  const submoduleUpdates = (): string[][] =>
    gitCalls().filter(args => args.includes('submodule') && args.includes('update'));
  const submoduleError = new git.GitFailure(
    'unclassified',
    'git submodule update failed',
    Object.assign(new Error('exit'), { stderr: 'fatal: could not read from remote repository' })
  );
  const failSubmodules = (error: Error, removeError?: Error): void => {
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('submodule')) throw error;
      if (removeError && args.includes('remove')) throw removeError;
      return gitAnswer(args);
    });
  };

  test.each([{}, { initSubmodules: true }])(
    'initializes submodules when .gitmodules exists and config is %j',
    async config => {
      gitmodulesPresent();

      await withConfig({ baseBranch: git.toBranchName('main'), ...config }).create(taskRequest);

      expect(submoduleUpdates()).toEqual([
        expect.arrayContaining([
          '-C',
          expect.any(String),
          'submodule',
          'update',
          '--init',
          '--recursive',
        ]),
      ]);
    }
  );

  test('a cut initializes submodules with its remote env', async () => {
    gitmodulesPresent();
    const remoteEnv = { GH_TOKEN: 'user-token' };

    await provider.create({
      codebaseId: taskRequest.codebaseId,
      project: taskRequest.project,
      canonicalRepoPath: taskRequest.canonicalRepoPath,
      identifier: 'as-the-run-user',
      remoteEnv,
    });

    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['submodule', 'update']),
      expect.objectContaining({ env: remoteEnv })
    );
  });

  test('skips submodule init when initSubmodules is false', async () => {
    // Even when .gitmodules exists, explicit opt-out must win.
    gitmodulesPresent();

    await withConfig({ baseBranch: git.toBranchName('main'), initSubmodules: false }).create(
      taskRequest
    );

    expect(submoduleUpdates()).toEqual([]);
  });

  test('skips submodule init when .gitmodules does not exist', async () => {
    await provider.create(taskRequest);

    expect(submoduleUpdates()).toEqual([]);
  });

  test.each([
    [
      'its command and stderr',
      submoduleError,
      'git submodule update failed\nfatal: could not read from remote repository',
    ],
    [
      'its message when stderr is empty (a timeout)',
      Object.assign(new Error('Command failed: git submodule update'), {
        killed: true,
        signal: 'SIGTERM',
        stderr: '',
      }),
      'Command failed: git submodule update',
    ],
  ])('a failed init fails creation with %s', async (_label, error, detail) => {
    gitmodulesPresent();
    failSubmodules(error);

    // A worktree with uninitialized submodules is a silent broken state.
    await expect(provider.create(taskRequest)).rejects.toThrow(
      `Submodule initialization failed: ${detail}`
    );
  });

  test('throws when .gitmodules read fails with EACCES (fail-fast, no silent skip)', async () => {
    // Skipping would produce a worktree with empty submodule dirs.
    mockAccess.mockImplementation(async (path: unknown) => {
      throw errno(typeof path === 'string' && path.endsWith('.gitmodules') ? 'EACCES' : 'ENOENT');
    });

    await expect(provider.create(taskRequest)).rejects.toThrow(
      /Submodule initialization failed: cannot read \.gitmodules \(EACCES/
    );
    expect(submoduleUpdates()).toEqual([]);
  });

  describe('rollback of a setup that did not finish', () => {
    /** The path stays and is named, and the notice does not send anyone to remove it. */
    const expectKeptWithoutRemovalAdvice = (error: Error): void => {
      const notice = (error as Error & { cleanupFailure?: string }).cleanupFailure ?? '';
      expect(notice).toContain(worktreePath());
      expect(notice).not.toMatch(/\bremove\b/i);
    };

    test('removes the worktree this call created and leaves the branch alone', async () => {
      gitmodulesPresent();
      failSubmodules(submoduleError);
      // The lock is still on while the removal runs, so nothing can adopt the
      // checkout in between.
      holdSetupLockFromAdd();

      const error = await rejection(provider.create(taskRequest));

      expect(error.message).toMatch(/Submodule initialization failed/);
      // Forced twice: once for the partly initialized submodule git refuses to
      // remove, once for the setup lock git refuses to remove past.
      expect(gitCalls().find(args => args.includes('remove'))).toEqual([
        '-C',
        '/workspace/repo',
        'worktree',
        'remove',
        '--force',
        '--force',
        worktreePath(),
      ]);
      expect(ranGit('-D')).toBe(false);
      // A rollback that worked must not claim it left something behind.
      expect(classifyIsolationError(error)).not.toContain('was left behind');
      expect((error as { cleanupFailure?: string }).cleanupFailure).toBeUndefined();
    });

    test('keeps the checkout when the setup lock it took is gone', async () => {
      gitmodulesPresent();
      failSubmodules(submoduleError);
      // Another caller unlocked the path, so this call can no longer prove the
      // checkout is still its own to delete.
      readWorktreeLockSpy.mockResolvedValue(null);

      const error = await rejection(provider.create(taskRequest));

      expect(ranGit('remove')).toBe(false);
      const userMessage = classifyIsolationError(error);
      expect(userMessage).toContain('Submodule initialization failed');
      expectKeptWithoutRemovalAdvice(error);
    });

    test.each([
      { lockChanges: true, statusFails: false },
      { lockChanges: true, statusFails: true },
      { lockChanges: false, statusFails: true },
    ])(
      'preserves the checkout during cleanup (lock changes: $lockChanges, status fails: $statusFails)',
      async ({ lockChanges, statusFails }) => {
        gitmodulesPresent();
        execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
          if (args.includes('submodule')) throw submoduleError;
          if (statusFails && args.includes('status')) throw new Error('status unavailable');
          return gitAnswer(args);
        });
        let lockReads = 0;
        readWorktreeLockSpy.mockImplementation(async () => {
          const add = gitCalls().find(args => args.includes('add'));
          if (!add) throw new Error('Expected locked add');
          lockReads++;
          return {
            reason:
              lockChanges && lockReads > 1
                ? 'archon: worktree setup in progress: another-attempt'
                : add[add.indexOf('--reason') + 1],
          };
        });
        const error = await rejection(provider.create(taskRequest));
        expect(error.message).toContain('Submodule initialization failed');
        // A failed status is a failure on this attempt's own checkout only while its lock
        // is still on the path. Once the lock is another attempt's, whatever the content
        // check said, the notice must not send anyone to remove that path.
        if (lockChanges) {
          expectKeptWithoutRemovalAdvice(error);
        } else {
          expect((error as Error & { cleanupFailure?: string }).cleanupFailure).toMatch(
            /\bremove\b/i
          );
        }
        expect(ranGit('remove')).toBe(false);
      }
    );

    test('reports a failed rollback alongside the setup error instead of replacing it', async () => {
      gitmodulesPresent();
      failSubmodules(submoduleError, new Error('permission denied'));
      holdSetupLockFromAdd();

      const error = await rejection(provider.create(taskRequest));

      expect(error.message).toMatch(/Submodule initialization failed/);
      // The cleanup wording must not outrank the cause: 'permission denied' is
      // classified ahead of a submodule failure when it reaches the message.
      const userMessage = classifyIsolationError(error);
      expect(userMessage).toContain('Submodule initialization failed');
      expect(userMessage).toContain(worktreePath());
      expect(userMessage).toContain('permission denied');
    });
  });
});

describe('setup order and the setup lock', () => {
  test('a checkout is born locked; post-create runs after submodules and copies, before refreshing and unlocking', async () => {
    gitmodulesPresent();
    const steps: string[] = [];
    const copy = spyOn(worktreeCopy, 'copyWorktreeFiles').mockImplementation(async () => {
      steps.push('copy');
      return { copied: [{ source: '.seed', destination: '.seed' }], problems: [] };
    });
    execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[2] === 'worktree' && args[3] === 'add') steps.push('add');
      if (args[2] === 'worktree' && args[3] === 'lock') steps.push('lock');
      if (args.includes('submodule')) steps.push('submodule');
      return gitAnswer(args);
    });
    refreshWorktreeIndexSpy.mockImplementation(async () => {
      steps.push('refresh');
    });
    unlockWorktreeSpy.mockImplementation(async (_repo, path) => {
      steps.push(`unlock ${path}`);
    });
    const setup = mock(async (input: WorktreeSetupInput) => {
      steps.push('commands');
      expect(input.workingPath).toBe(worktreePath());
      expect(input.timeout).toBe(1234);
    });
    const configured = new WorktreeProvider(
      async () => ({ copyFiles: ['.seed'], postCreate: ['true'], postCreateTimeout: 1234 }),
      setup
    );
    try {
      await configured.create(taskRequest);
      // No 'lock' step: git takes the lock as part of the add, so the checkout
      // is marked unfinished from the first instant it exists. A separate lock
      // afterwards would leave a window in which another caller adopts a
      // half-built checkout — and rolls it back under the run using it. The
      // index refresh runs while the lock still holds, so no adopter's git
      // command can contend with it for the index lock.
      expect(steps).toEqual([
        'add',
        'submodule',
        'copy',
        'commands',
        'refresh',
        `unlock ${worktreePath()}`,
      ]);
      expect(worktreeAdds()[0]).toEqual(expect.arrayContaining(LOCKED_ADD.slice(0, -1)));
    } finally {
      copy.mockRestore();
    }
  });

  test('reports a worktree left locked instead of handing back a silent trap', async () => {
    unlockWorktreeSpy.mockRejectedValue(new Error('fatal: unable to write lock file'));

    const env = await provider.create(taskRequest);

    expect(env.warnings).toEqual([
      expect.stringContaining(git.unlockWorktreeCommand(git.toWorktreePath(env.workingPath))),
    ]);
  });
});

describe('file copying', () => {
  let copyWorktreeFilesSpy: Mock<typeof worktreeCopy.copyWorktreeFiles>;
  beforeEach(() => {
    copyWorktreeFilesSpy = spyOn(worktreeCopy, 'copyWorktreeFiles').mockResolvedValue({
      copied: [],
      problems: [],
    });
  });
  afterEach(() => {
    copyWorktreeFilesSpy.mockRestore();
  });

  test('copies exactly the configured files, in order and once each', async () => {
    // `.archon` is copied only when the operator lists it.
    await withConfig({ copyFiles: ['.archon', '.env', '.archon'] }).create(taskRequest);

    expect(copyWorktreeFilesSpy.mock.calls).toEqual([
      ['/workspace/repo', expect.stringContaining('task-42'), ['.archon', '.env']],
    ]);
  });

  test.each<WorktreeCreateConfig>([{}, { copyFiles: [] }])(
    'copies nothing for %j',
    async config => {
      // A worktree already holds the repo's tracked files. The implicit `.archon` copy
      // that used to happen here also carried IGNORED content (`.archon/.env`, cross-run
      // `state/`) and overwrote the worktree's own tracked `.archon` with another
      // branch's. Workflow source now travels with the run instead.
      await withConfig(config).create(taskRequest);

      expect(copyWorktreeFilesSpy).not.toHaveBeenCalled();
    }
  );

  test('refuses an entry that names this checkout through its parent, before any git work', async () => {
    const error = await rejection(
      withConfig({ copyFiles: ['.env', '../repo'] }).create(taskRequest)
    );

    expect(error.message).toContain('worktree.copyFiles.1 names the repository root');
    expect(worktreeAdds()).toEqual([]);
    expect(copyWorktreeFilesSpy).not.toHaveBeenCalled();
  });

  test('a failed or refused copy is a warning on a usable environment', async () => {
    copyWorktreeFilesSpy.mockResolvedValue({
      copied: [],
      problems: [
        { entry: '.env', kind: 'copy_failed', code: 'EACCES' },
        { entry: '../secret', kind: 'outside_root' },
      ],
    });

    const env = await withConfig({ copyFiles: ['.env', '../secret'] }).create(taskRequest);

    expect(env.status).toBe('active');
    expect(env.warnings).toEqual([
      "`.env` from worktree.copyFiles was not copied into this run's worktree: the copy failed (EACCES).",
      "worktree.copyFiles.1 was not copied into this run's worktree: it must be a relative path that stays inside the repository.",
    ]);
  });
});

// Creation refuses `linkFiles` on Windows. Real links are tested in worktree-link.test.ts.
describe.skipIf(process.platform === 'win32')('file linking', () => {
  const notIgnored = { entry: '.cache', kind: 'not_ignored', linkRemains: false } as const;
  let linkWorktreeFilesSpy: Mock<typeof worktreeLink.linkWorktreeFiles>;
  beforeEach(() => {
    linkWorktreeFilesSpy = spyOn(worktreeLink, 'linkWorktreeFiles').mockResolvedValue([]);
  });
  afterEach(() => {
    linkWorktreeFilesSpy.mockRestore();
  });

  test('carries no warnings when every entry is linked', async () => {
    const env = await withConfig({ linkFiles: ['.cache'] }).create(taskRequest);

    expect(linkWorktreeFilesSpy).toHaveBeenCalledTimes(1);
    expect(env).not.toHaveProperty('warnings');
  });

  test.each<[string, IsolationRequest]>([
    ['a new branch', taskRequest],
    [
      'an existing branch',
      {
        ...taskRequest,
        taskBranch: { kind: 'existing', branch: git.toBranchName('feature/live-pr') },
      },
    ],
  ])(
    'warns on %s about an entry git does not ignore, before the lock warning',
    async (_, request) => {
      linkWorktreeFilesSpy.mockResolvedValue([notIgnored]);
      unlockWorktreeSpy.mockRejectedValue(new Error('fatal: unable to write lock file'));

      const env = await withConfig({ linkFiles: ['.cache'] }).create(request);

      expect(env.status).toBe('active');
      expect(env.warnings).toEqual([
        expect.stringMatching(
          /^`\.cache` from worktree\.linkFiles was not linked .*git does not ignore it/
        ),
        expect.stringContaining('still locked'),
      ]);
    }
  );

  test('names an absolute entry by its configured position, never its value', async () => {
    linkWorktreeFilesSpy.mockResolvedValue([{ entry: '/srv/cache', kind: 'outside_root' }]);

    const env = await withConfig({ linkFiles: ['.cache', '.cache', '/srv/cache'] }).create(
      taskRequest
    );

    expect(env.warnings).toEqual([expect.stringMatching(/^worktree\.linkFiles\.2 was not linked/)]);
    expect(env.warnings?.join()).not.toContain('/srv');
  });

  test('says so when a link that should be gone could not be removed', async () => {
    linkWorktreeFilesSpy.mockResolvedValue([{ ...notIgnored, linkRemains: true }]);

    const env = await withConfig({ linkFiles: ['.cache'] }).create(taskRequest);

    expect(env.warnings).toEqual([expect.stringContaining('is still linked')]);
  });
});

describe('infrastructure failures during creation', () => {
  for (const path of ['config', 'ancestry']) {
    test(`${path} preserves its infrastructure cause`, async () => {
      const cause =
        path === 'ancestry'
          ? new git.GitFailure(
              'unclassified',
              'merge-base failed',
              Object.assign(new Error('ancestry command'), {
                code: 128,
                stderr: 'original git evidence',
              })
            )
          : errno('EACCES', 'read denied');
      const failing = new WorktreeProvider(async () => {
        if (path === 'config') throw cause;
        return { baseBranch: git.toBranchName('main') };
      });
      if (path === 'ancestry') {
        syncWorkspaceSpy.mockImplementation(realGit.syncWorkspace);
        execSpy.mockImplementation(async (_cmd: string, args: string[]) => {
          if (args.includes('merge-base')) throw cause;
          if (args.includes('rev-parse'))
            return {
              stdout: args.includes('HEAD^{commit}') ? 'local-sha' : 'remote-sha',
              stderr: '',
            };
          return { stdout: '', stderr: '' };
        });
      }
      // Only a clone Archon manages is compared with its remote branch.
      const managed = {
        project: { name: 'owner/repo', storage_key: null, repository_url: null },
        canonicalRepoPath: git.toRepoPath('/test/.archon/workspaces/owner/repo/source'),
      };
      const error = await rejection(
        failing.create({ ...taskRequest, ...(path === 'ancestry' ? managed : {}) })
      );
      if (path === 'ancestry') {
        expect(error.cause).toBe(cause);
        expect(error.message).toContain('original git evidence');
      } else {
        expect(error.cause).toBe(cause);
        expect(classifyIsolationError(error)).toContain('Permission denied');
      }
    });
  }
});

describe('reusing a checkout for a task with a start point', () => {
  const worktree = git.toWorktreePath('/worktrees/factory-x');
  const answer = (args: string[]): { stdout: string; stderr: string } => {
    if (args.includes('rev-parse')) return { stdout: `${'f'.repeat(40)}\n`, stderr: '' };
    return { stdout: '', stderr: '' };
  };

  test('accepts a start point already in the checkout history', async () => {
    const ancestor = spyOn(git, 'isAncestor').mockResolvedValue(true);
    execSpy.mockImplementation(async (_cmd, args) => answer(args));
    try {
      await refuseUnappliedStartPoint(REPO, worktree, 'factory/x', 'main');
      expect(ancestor).toHaveBeenCalledWith(worktree, 'f'.repeat(40), 'HEAD');
    } finally {
      ancestor.mockRestore();
    }
  });

  test('refuses a start point outside the checkout history and names the shared base', async () => {
    const ancestor = spyOn(git, 'isAncestor').mockResolvedValue(false);
    const base = spyOn(git, 'mergeBase').mockResolvedValue('b'.repeat(40));
    execSpy.mockImplementation(async (_cmd, args) => answer(args));
    try {
      const failure = await rejection(
        refuseUnappliedStartPoint(REPO, worktree, 'factory/x', 'main')
      );
      expect(failure).toMatchObject({ kind: 'branch_exists' });
      expect(failure.message).toContain(`based on ${'b'.repeat(12)}`);
      // The start point resolves in the canonical repository: inside the worktree, HEAD
      // would name the worktree's own commits and always pass.
      expect(gitCalls()).toContainEqual([
        '-C',
        REPO,
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        'main^{commit}',
      ]);
      expect(base).toHaveBeenCalledWith(worktree, 'HEAD', 'f'.repeat(40));
    } finally {
      base.mockRestore();
      ancestor.mockRestore();
    }
  });

  test.each([
    [1, { kind: 'start_commit_missing' }],
    [128, { name: 'GitFailure', code: 128 }],
  ])('a start point lookup git exits %i on is refused as %o', async (code, refusal) => {
    execSpy.mockRejectedValue(
      new git.GitFailure('unclassified', 'rev-parse', Object.assign(new Error(''), { code }))
    );
    expect(
      await rejection(refuseUnappliedStartPoint(REPO, worktree, 'factory/x', 'missing'))
    ).toMatchObject(refusal);
  });

  test('refuses a start point that shares no history with the checkout', async () => {
    const ancestor = spyOn(git, 'isAncestor').mockResolvedValue(false);
    const base = spyOn(git, 'mergeBase').mockResolvedValue(null);
    execSpy.mockImplementation(async (_cmd, args) => answer(args));
    try {
      const failure = await rejection(
        refuseUnappliedStartPoint(REPO, worktree, 'factory/x', 'unrelated')
      );
      expect(failure).toMatchObject({ kind: 'branch_exists' });
      expect(failure.message).toContain('shares no history with --from');
    } finally {
      base.mockRestore();
      ancestor.mockRestore();
    }
  });
});
