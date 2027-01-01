/**
 * Shared mocks for the WorktreeProvider unit suites.
 *
 * Import this module before `./worktree`. It replaces `@archon/paths` and
 * `node:fs/promises` for the whole process, so the suites that import it share a
 * `testGroups` entry in package.json with nothing else. Call `resetWorktreeMocks`
 * in a `beforeEach`: it restores the defaults below and drops every recorded call.
 */
import { mock, spyOn } from 'bun:test';
import { join, relative } from 'node:path';
import * as git from '@archon/git';
import type { IsolationRequest, PRIsolationRequest } from '../types';

// Fixed test home — path assertions use this constant; no duplication of production isDocker() logic.
export const TEST_ARCHON_HOME = '/test/.archon';
// `@archon/paths/archon-paths` stays real and reads the home from the environment.
process.env.ARCHON_HOME = TEST_ARCHON_HOME;

// Capture the production contracts before the package re-export is mocked.
const {
  parseOwnerRepo,
  resolveProjectStorageKey,
  resolveRepoProjectIdentity,
  getArchonHome,
  getProjectWorktreesPath,
} = await import('@archon/paths');

mock.module('@archon/paths', () => ({
  createLogger: () => ({
    fatal: () => undefined,
    error: () => undefined,
    warn: () => undefined,
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
    child: () => undefined,
  }),
  getArchonHome: () => TEST_ARCHON_HOME,
  getArchonWorkspacesPath: () => join(TEST_ARCHON_HOME, 'workspaces'),
  getArchonWorktreesPath: () => join(TEST_ARCHON_HOME, 'worktrees'),
  getProjectWorktreesPath: (owner: string, repo: string) =>
    join(TEST_ARCHON_HOME, relative(getArchonHome(), getProjectWorktreesPath(owner, repo))),
  isDocker: () => false,
  parseOwnerRepo,
  resolveProjectStorageKey,
  resolveRepoProjectIdentity,
}));

export const mockAccess = mock((_path?: unknown): Promise<void> => Promise.resolve());
/** What `lstat` reads of an entry, as far as the code under test looks. */
export const lstatOf = (entry: 'directory' | 'link') => ({
  isDirectory: () => entry === 'directory',
  isSymbolicLink: () => entry === 'link',
  mode: 0o755,
});
export const mockLstat = mock((_path?: unknown) => Promise.resolve(lstatOf('directory')));
export const mockReadFile = mock((_path?: unknown): Promise<string> => Promise.resolve(''));
export const mockRm = mock((_path?: unknown): Promise<void> => Promise.resolve());
export const mockChmod = mock((_path?: unknown): Promise<void> => Promise.resolve());
// create() requires the registered project path to be a directory.
const mockStat = mock((_path?: unknown) => Promise.resolve({ isDirectory: () => true }));
const realFsPromises = await import('node:fs/promises');

mock.module('node:fs/promises', () => ({
  // The real module first, so an export this mock does not name keeps its implementation.
  ...realFsPromises,
  access: mockAccess,
  chmod: mockChmod,
  lstat: mockLstat,
  readdir: mock(() => Promise.resolve([])),
  readFile: mockReadFile,
  rm: mockRm,
  stat: mockStat,
  writeFile: mock(() => Promise.resolve()),
}));

/** The real implementations, for a test that needs one behind its spy. */
export const realGit = {
  getCanonicalRepoPath: git.getCanonicalRepoPath,
  syncWorkspace: git.syncWorkspace,
};

export const addSafeDirectorySpy = spyOn(git, 'addSafeDirectory');
export const execSpy = spyOn(git, 'execFileAsync');
export const mkdirSpy = spyOn(git, 'mkdirAsync');
export const worktreeExistsSpy = spyOn(git, 'worktreeExists');
export const listWorktreesSpy = spyOn(git, 'listWorktrees');
export const findWorktreeByBranchSpy = spyOn(git, 'findWorktreeByBranch');
export const getCurrentBranchStrictSpy = spyOn(git, 'getCurrentBranchStrict');
export const getCanonicalRepoPathSpy = spyOn(git, 'getCanonicalRepoPath');
export const getGitCheckoutIdentitySpy = spyOn(git, 'getGitCheckoutIdentity');
export const verifyWorktreeOwnershipSpy = spyOn(git, 'verifyWorktreeOwnership');
export const unlockWorktreeSpy = spyOn(git, 'unlockWorktree');
export const readWorktreeLockSpy = spyOn(git, 'readWorktreeLock');
export const readWorktreeRegistrationSpy = spyOn(git, 'readWorktreeRegistration');
export const getDefaultBranchSpy = spyOn(git, 'getDefaultBranch');
export const inspectRemoteBranchSpy = spyOn(git, 'inspectRemoteBranch');
export const localBranchExistsSpy = spyOn(git, 'localBranchExists');
export const chooseRemoteSpy = spyOn(git, 'chooseRemote');
export const fetchBaseBranchSpy = spyOn(git, 'fetchBaseBranch');
export const syncWorkspaceSpy = spyOn(git, 'syncWorkspace');
export const refreshWorktreeIndexSpy = spyOn(git, 'refreshWorktreeIndex');

export const errno = (code: string, message = code): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code });

/** The argument lists of every git command run so far. */
export const gitCalls = (): string[][] => execSpy.mock.calls.map(([, args]) => args);
export const ranGit = (token: string): boolean => gitCalls().some(args => args.includes(token));
/**
 * Whether a git call with `token` named `path` or a directory holding it, so concurrent
 * creates of different worktrees do not see each other's checkout.
 */
export const ranGitOn = (token: string, path: string): boolean =>
  gitCalls().some(
    args =>
      args.includes(token) &&
      args.some(arg => path === arg || path.startsWith(`${arg}/`) || path.startsWith(`${arg}\\`))
  );

export const REPO = git.toRepoPath('/workspace/repo');
export const issueRequest: IsolationRequest = {
  codebaseId: 'cb-123',
  project: { name: 'repo', storage_key: null, repository_url: null },
  canonicalRepoPath: REPO,
  workflowType: 'issue',
  identifier: '42',
};
/** The head a fork PR request carries; the repository already has it unless a test says otherwise. */
export const FORK_HEAD = { commit: 'abc123', ref: 'refs/pull/42/head' };
/** Git's answer to "is the fork head here", for a mock that answers other commands itself. */
export const forkHeadPresent = (args: string[]): boolean =>
  args.includes(`${FORK_HEAD.commit}^{commit}`);
/** The commit every start point names, unless a test answers the read itself. */
export const START_COMMIT = 'c'.repeat(40);
/** Git's default answers: a start point and the fork head name a commit, all else prints nothing. */
export const gitAnswer = (args: string[]): { stdout: string; stderr: string } => {
  const commit = forkHeadPresent(args) ? FORK_HEAD.commit : START_COMMIT;
  return { stdout: args.at(-1)?.endsWith('^{commit}') ? `${commit}\n` : '', stderr: '' };
};
export const prRequest = (
  isForkPR: boolean,
  extra: Partial<PRIsolationRequest> = {}
): PRIsolationRequest => ({
  codebaseId: 'cb-123',
  project: { name: 'repo', storage_key: null, repository_url: null },
  canonicalRepoPath: REPO,
  workflowType: 'pr',
  identifier: '42',
  prBranch: git.toBranchName('feature/auth'),
  isForkPR,
  ...(isForkPR ? { head: FORK_HEAD } : {}),
  ...extra,
});

/** The checkout this test's `worktree add` created still carries the setup lock it took. */
export const holdSetupLockFromAdd = (): void => {
  readWorktreeLockSpy.mockImplementation(async () => {
    const add = gitCalls().find(args => args.includes('add'));
    return add ? { reason: add[add.indexOf('--reason') + 1] } : null;
  });
};

// A worktree path is absent until its own `worktree add` and gone again after its `remove`.
const defaultAccess = async (path: unknown): Promise<void> => {
  const target = typeof path === 'string' ? path : '';
  const normalizedPath = target.replace(/\\/g, '/');
  if (
    normalizedPath.endsWith('.gitmodules') ||
    ((normalizedPath.includes('/worktrees/') || normalizedPath.includes('/.worktrees/')) &&
      (!ranGitOn('add', target) || ranGitOn('remove', target)))
  ) {
    throw errno('ENOENT');
  }
};

export function resetWorktreeMocks(): void {
  for (const fn of [
    mockAccess,
    mockLstat,
    mockReadFile,
    mockRm,
    mockChmod,
    addSafeDirectorySpy,
    execSpy,
    mkdirSpy,
    worktreeExistsSpy,
    listWorktreesSpy,
    findWorktreeByBranchSpy,
    getCurrentBranchStrictSpy,
    getCanonicalRepoPathSpy,
    getGitCheckoutIdentitySpy,
    verifyWorktreeOwnershipSpy,
    unlockWorktreeSpy,
    readWorktreeLockSpy,
    readWorktreeRegistrationSpy,
    getDefaultBranchSpy,
    inspectRemoteBranchSpy,
    localBranchExistsSpy,
    chooseRemoteSpy,
    fetchBaseBranchSpy,
    syncWorkspaceSpy,
    refreshWorktreeIndexSpy,
  ]) {
    fn.mockReset();
  }
  mockAccess.mockImplementation(defaultAccess);
  mockLstat.mockImplementation(async path => {
    await mockAccess(path);
    return lstatOf('directory');
  });
  mockReadFile.mockRejectedValue(errno('ENOENT'));
  mockRm.mockResolvedValue(undefined);
  mockChmod.mockResolvedValue(undefined);

  addSafeDirectorySpy.mockResolvedValue(false);
  execSpy.mockImplementation(async (_cmd, args) => gitAnswer(args));
  mkdirSpy.mockResolvedValue(undefined);
  worktreeExistsSpy.mockResolvedValue(false);
  listWorktreesSpy.mockResolvedValue([]);
  findWorktreeByBranchSpy.mockResolvedValue(null);
  getCurrentBranchStrictSpy.mockResolvedValue(null);
  getCanonicalRepoPathSpy.mockImplementation(async path => git.toRepoPath(path));
  getGitCheckoutIdentitySpy.mockResolvedValue({
    gitDir: '/git/worktrees/test',
    commonGitDir: '/git',
    linkedWorktree: true,
  });
  verifyWorktreeOwnershipSpy.mockResolvedValue(undefined);
  unlockWorktreeSpy.mockResolvedValue(undefined);
  // Nothing is mid-setup by default: no worktree carries Archon's setup lock.
  readWorktreeLockSpy.mockResolvedValue(null);
  // Git lists no worktree at the target path unless a test says otherwise.
  readWorktreeRegistrationSpy.mockResolvedValue(null);
  getDefaultBranchSpy.mockResolvedValue(git.toBranchName('main'));
  // Neither the remote nor the repository has any of a test's branches unless the test says otherwise.
  inspectRemoteBranchSpy.mockResolvedValue({ status: 'available', exists: false });
  localBranchExistsSpy.mockResolvedValue(false);
  chooseRemoteSpy.mockResolvedValue({ kind: 'remote', name: 'origin' });
  fetchBaseBranchSpy.mockResolvedValue(git.toBranchName('main'));
  syncWorkspaceSpy.mockResolvedValue({
    branch: git.toBranchName('main'),
    synced: true,
    state: 'in_sync',
    previousHead: '',
    newHead: '',
    updated: false,
  });
  // The real refresh waits for the next wall-clock second.
  refreshWorktreeIndexSpy.mockResolvedValue(undefined);
}
