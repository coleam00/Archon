/**
 * Worktree creation and destruction against a real git repository.
 *
 * Only what real git itself decides is proved here, each once: a failed add keeps the
 * operator's changes, destruction proves ownership before it removes anything, a pull
 * request's head arrives only through the ref the forge named, a create recovers once
 * another git process releases its lock or finishes its worktree entry, a clone Archon
 * manages keeps the work it holds, a repository with no remote is cut from its exact
 * current branch, a path git still lists is refused, with a command that frees it unless
 * it is locked, and a failed add leaves no branch of its own, or names commands that show
 * and delete one that holds commits. The logic around those calls (base selection, adoption, rollback order, the
 * setup lock) is proved fast in worktree-create.test.ts and worktree-destroy.test.ts.
 *
 * The unit suites' `worktree-test-fixture.ts` replaces `node:fs/promises` and
 * `@archon/paths` for its whole process, so this file gets its own `testGroups` entry.
 * `beforeAll` builds one repository; each test works on a plain file copy of it.
 */
import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  spyOn,
} from 'bun:test';
import { existsSync } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  execFileAsync,
  readRemovalWork,
  readUncommittedWork,
  resolveBashPath,
  toBranchName,
  toRepoPath,
  toWorktreePath,
} from '@archon/git';
import { setLogLevel } from '@archon/paths';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';

import * as gitModule from '@archon/git';

import { WorktreeProvider } from './worktree';
import { postCheckoutHookExists } from './worktree/setup-lock';
import { gitListsConfiguredHooks } from './git-hook-support';
import type { IsolationRequest, TaskIsolationRequest } from '../types';
import {
  classifyIsolationError,
  isKnownIsolationError,
  IsolationFailure,
  ExistingBranchDivergedError,
  MissingProjectDirectoryError,
  WorktreeUncommittedChangesError,
} from '../errors';

// The provider logs a full setup failure and its rollback. Both are expected here.
setLogLevel('silent');

// Each successful create waits for the clock to leave the current second before it
// refreshes the index (`refreshWorktreeIndex`), which cost about half a second per test.
// Nothing here observes racy-clean entries: git's refresh-worktree-index.test.ts proves the
// refresh against real git, and worktree-create.test.ts proves create calls it.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);

/** The rejection must be a typed failure that the resolver reports as blocked. */
async function typedFailure(attempt: Promise<unknown>): Promise<IsolationFailure> {
  const failure = await attempt.then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(failure instanceof IsolationFailure))
    throw new Error(`expected IsolationFailure: ${failure}`);
  expect(isKnownIsolationError(failure)).toBe(true);
  return failure;
}

const CODEBASE_NAME = 'acme/widgets';
const TASK_BRANCH = 'feature/login';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${stderr}`);
  }
  return stdout;
}

const trackConfigRoot = trackTempRoots();
let previousGlobalConfig: string | undefined;
let previousSystemConfig: string | undefined;
beforeEach(async () => {
  previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  previousSystemConfig = process.env.GIT_CONFIG_SYSTEM;
  const home = trackConfigRoot(await mkdtemp(join(tmpdir(), 'archon-worktree-config-')));
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  process.env.GIT_CONFIG_SYSTEM = join(home, 'gitconfig-system');
});
afterEach(() => {
  if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
  if (previousSystemConfig === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = previousSystemConfig;
});

describe('missing registered project directory', () => {
  const trackTempRoot = trackTempRoots();

  test.each([false, true])(
    'fails before config or directory creation (loader throws: %s)',
    async loaderThrows => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-workspace-')));
      const repoPath = join(root, 'source');
      const provider = new WorktreeProvider(() => {
        if (loaderThrows) throw new Error('config must not load for a missing project');
        return Promise.resolve(null);
      });
      const error = await provider
        .create({
          codebaseId: 'cb-missing',
          project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
          canonicalRepoPath: toRepoPath(repoPath),
          workflowType: 'issue',
          identifier: '1778',
        })
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(MissingProjectDirectoryError);
      expect(await readdir(root)).toEqual([]);
    }
  );

  test.each([
    ['is a regular file', 'source'],
    ['has a regular file as an ancestor', join('source', 'repo')],
  ])('treats a path that %s as missing', async (_shape, relativeRepoPath) => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-workspace-')));
    await writeFile(join(root, 'source'), 'not a directory');
    const repoPath = join(root, relativeRepoPath);
    const provider = new WorktreeProvider(() => {
      throw new Error('config must not load for a missing project');
    });
    const error = await provider
      .create({
        codebaseId: 'cb-missing',
        project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
        canonicalRepoPath: toRepoPath(repoPath),
        workflowType: 'issue',
        identifier: '1778',
      })
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(MissingProjectDirectoryError);
    expect(await readdir(root)).toEqual(['source']);
  });
});

describe('WorktreeProvider against real git', () => {
  const trackTempRoot = trackTempRoots();
  const originalArchonHome = process.env.ARCHON_HOME;
  let root: string;
  let repoPath: string;
  let provider: WorktreeProvider;
  let request: IsolationRequest;

  /**
   * What git knows about each worktree it has registered, with the path in this
   * platform's own spelling: git prints forward slashes on Windows, so its raw
   * strings never compare equal to a path built with `join`.
   */
  const worktreeRecords = async (): Promise<{ path: string; attributes: string[] }[]> =>
    (await git(repoPath, 'worktree', 'list', '--porcelain', '-z'))
      .split('\0\0')
      .filter(Boolean)
      .map(record => record.split('\0').filter(Boolean))
      .map(([first = '', ...attributes]) => ({
        path: resolve(first.slice('worktree '.length)),
        attributes,
      }));

  const registeredWorktrees = async (): Promise<string[]> =>
    (await worktreeRecords()).map(record => record.path);

  const lockReasonOf = async (path: string): Promise<string | null> => {
    const record = (await worktreeRecords()).find(entry => entry.path === resolve(path));
    const locked = record?.attributes.find(line => line.startsWith('locked'));
    return locked === undefined ? null : locked.slice('locked'.length).trim();
  };

  /** The commit a local branch is at, or null when there is no such branch. */
  const branchCommit = async (branch: string): Promise<string | null> =>
    (
      await git(repoPath, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`)
    ).trim() || null;

  /** A task request on a new branch cut from main, with the repository as its own remote. */
  const ownedRequest = (branch: string): IsolationRequest => ({
    ...request,
    workflowType: 'task',
    taskBranch: { kind: 'new', branch: toBranchName(branch), fromBranch: toBranchName('main') },
  });

  /** A task request on a new branch cut from the local main: with no remote, nothing is fetched. */
  const newTaskAttempt = (): IsolationRequest => ({
    ...request,
    workflowType: 'task',
    baseBranch: toBranchName('main'),
    taskBranch: { kind: 'new', branch: toBranchName('new-task') },
  });

  let templateRepo: string;

  /** The clone Archon keeps of the project, and the remote it was made from. */
  const managedClone = async (): Promise<{ remote: string; clone: string }> => {
    const remote = join(root, 'remote');
    await cp(templateRepo, remote, { recursive: true });
    const clone = join(root, 'archon-home', 'workspaces', 'acme', 'widgets', 'source');
    await mkdir(join(clone, '..'), { recursive: true });
    await git(root, 'clone', '-q', remote, clone);
    await git(clone, 'config', 'user.email', 'test@example.com');
    await git(clone, 'config', 'user.name', 'Archon Test');
    await git(clone, 'config', 'commit.gpgsign', 'false');
    return { remote, clone };
  };

  beforeAll(async () => {
    templateRepo = await mkdtemp(join(tmpdir(), 'archon-worktree-template-'));
    await git(templateRepo, 'init', '-q', '-b', 'main');
    await git(templateRepo, 'config', 'user.email', 'test@example.com');
    await git(templateRepo, 'config', 'user.name', 'Archon Test');
    await git(templateRepo, 'config', 'commit.gpgsign', 'false');
    await writeFile(join(templateRepo, 'README.md'), '# fixture\n');
    await git(templateRepo, 'add', 'README.md');
    await git(templateRepo, 'commit', '-qm', 'initial commit');
    await git(templateRepo, 'branch', TASK_BRANCH);
  });

  afterAll(async () => {
    if (templateRepo) await removeTempTree(templateRepo);
  });

  beforeEach(async () => {
    // realpath so the paths this test asserts on match the ones git reports:
    // macOS resolves /var to /private/var, and Windows expands the 8.3 short
    // component (`C:\Users\RUNNER~1\…`). `fs/promises.realpath` is the variant
    // whose short-name expansion this repo has verified — see
    // `canonicalPath` in @archon/paths.
    root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-worktree-'))));
    process.env.ARCHON_HOME = join(root, 'archon-home');

    repoPath = join(root, 'repo');
    await cp(templateRepo, repoPath, { recursive: true });

    provider = new WorktreeProvider();
    request = {
      codebaseId: 'cb-1',
      project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
      canonicalRepoPath: toRepoPath(repoPath),
      workflowType: 'task',
      identifier: 'login',
      taskBranch: { kind: 'existing', branch: toBranchName(TASK_BRANCH) },
    };
  });

  afterEach(() => {
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  test('fresh creation stamps identity; adoption never grants it; recreation gets a new generation', async () => {
    await git(repoPath, 'remote', 'add', 'origin', repoPath);
    const freshRequest = ownedRequest('fresh');
    const fresh = await provider.create(freshRequest);
    expect(fresh.metadata.adopted).toBe(false);
    expect(fresh.metadata.provenance).toBe('created');
    if (fresh.metadata.provenance !== 'created') throw new Error('expected fresh creation');
    expect((await git(fresh.workingPath, 'rev-parse', 'HEAD')).trim()).toBe(
      fresh.metadata.cutFromCommit ?? 'no cut-from commit'
    );
    const admin = (await git(fresh.workingPath, 'rev-parse', '--absolute-git-dir')).trim();
    expect(await readFile(join(admin, 'archon-creation-id'), 'utf8')).toBe(
      fresh.metadata.creationId
    );
    expect((await git(fresh.workingPath, 'status', '--porcelain')).trim()).toBe('');
    const adopted = await provider.create(freshRequest);
    expect(adopted.metadata.provenance).toBe('adopted');
    expect(adopted.metadata.adopted).toBe(true);
    expect(adopted.metadata).not.toHaveProperty('creationId');
    await git(repoPath, 'worktree', 'remove', fresh.workingPath);
    await git(repoPath, 'branch', '-D', fresh.branchName);
    const recreated = await provider.create(freshRequest);
    if (recreated.metadata.adopted) throw new Error('expected new generation');
    expect(recreated.metadata.creationId).not.toBe(fresh.metadata.creationId);
  });

  describe('a repository with no remote, and no base named', () => {
    const unbasedTask = (): IsolationRequest => ({
      ...request,
      workflowType: 'task',
      taskBranch: { kind: 'new', branch: toBranchName('new-task') },
    });

    test('is cut from the current branch when a tag at another commit shares its name', async () => {
      await git(repoPath, 'switch', '-q', '-c', 'v1');
      await git(repoPath, 'tag', 'v1');
      await git(repoPath, 'commit', '-q', '--allow-empty', '-m', 'after the tag');
      const tip = await branchCommit('v1');
      expect((await git(repoPath, 'rev-parse', 'refs/tags/v1')).trim()).not.toBe(tip ?? '');

      const env = await provider.create(unbasedTask());

      if (env.metadata.provenance !== 'created') throw new Error('expected fresh creation');
      expect(env.resolvedBaseBranch).toBe('v1');
      expect(env.metadata.cutFromCommit).toBe(tip ?? 'no commit on v1');
      expect((await git(env.workingPath, 'rev-parse', 'HEAD')).trim()).toBe(tip ?? '');
    });

    test('is refused on a detached HEAD', async () => {
      await git(repoPath, 'switch', '-q', '--detach');
      const failure = await typedFailure(provider.create(unbasedTask()));
      expect(failure.kind).toBe('no_local_base');
      expect(failure.message).toContain('HEAD is detached');
    });

    test('is refused on a branch with no commit', async () => {
      await git(repoPath, 'switch', '-q', '--orphan', 'unborn');
      const failure = await typedFailure(provider.create(unbasedTask()));
      expect(failure.kind).toBe('no_local_base');
      expect(failure.message).toContain("'unborn' has no commit yet");
    });
  });

  test('a worktree made under a linked ARCHON_HOME is recorded as Git records it', async () => {
    // The probe of #6973: a home reached through a link gave the record a second spelling.
    const linkedHome = join(root, 'linked-home');
    await symlink(join(root, 'archon-home'), linkedHome, 'junction');
    await mkdir(join(root, 'archon-home'), { recursive: true });
    process.env.ARCHON_HOME = linkedHome;
    await git(repoPath, 'remote', 'add', 'origin', repoPath);

    const env = await provider.create(ownedRequest('through-link'));

    expect(env.workingPath.startsWith(join(root, 'archon-home'))).toBe(true);
    expect(await registeredWorktrees()).toContain(resolve(env.workingPath));
    expect(env.id).toBe(env.workingPath);
  });

  test('a hook failure on a clean checkout rolls the add back', async () => {
    const attempt = newTaskAttempt();
    const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\necho ran >> "$(git rev-parse --git-common-dir)/hook-runs"\necho \'hook-failure already exists\' >&2\nexit 42\n',
      { mode: 0o755 }
    );

    await expect(provider.create(attempt)).rejects.toThrow('hook-failure already exists');
    expect(await registeredWorktrees()).toEqual([resolve(repoPath)]);
    expect(existsSync(path)).toBe(false);
    expect(await branchCommit('new-task')).toBeNull();
    // An add that got as far as its checkout is never tried again.
    expect(await readFile(join(repoPath, '.git', 'hook-runs'), 'utf8')).toBe('ran\n');
  });

  test('a path Git still lists after its directory was deleted is refused, and the printed command frees it', async () => {
    // A space and a `$`: the printed path has to be quoted, or a shell changes it.
    process.env.ARCHON_HOME = join(root, 'archon $HOME dir');
    const attempt = newTaskAttempt();
    const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
    await git(repoPath, 'worktree', 'add', '-q', '-b', 'earlier', path);
    await git(path, 'commit', '-q', '--allow-empty', '-m', 'earlier work');
    const earlier = await branchCommit('earlier');
    await rm(path, { recursive: true });

    const failure = await typedFailure(provider.create(attempt));

    expect(failure.kind).toBe('worktree_registered');
    // Nothing was created, so the refusal must not speak of a workspace left behind.
    expect(failure).not.toHaveProperty('cleanupFailure');
    expect(await registeredWorktrees()).toContain(resolve(path));
    expect(await branchCommit('new-task')).toBeNull();

    const [, command = ''] = /`([^`]+)`/.exec(failure.message) ?? [];
    await execFileAsync(resolveBashPath(), ['-c', command], { cwd: root });

    expect(await branchCommit('earlier')).toBe(earlier);
    expect((await provider.create(attempt)).workingPath).toBe(path);
  });

  test('a locked entry whose directory is gone is refused without advice to clear it', async () => {
    const attempt = newTaskAttempt();
    const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
    await git(repoPath, 'worktree', 'add', '-q', '-b', 'earlier', path);
    // No reason: Git lists such a lock with an empty one, which must not read as unlocked.
    await git(repoPath, 'worktree', 'lock', path);
    await rm(path, { recursive: true });

    const failure = await typedFailure(provider.create(attempt));

    expect(failure.kind).toBe('worktree_registered');
    expect(failure.message).not.toContain('worktree remove');
    expect(await lockReasonOf(path)).toBe('');
  });

  describe("a create that meets another start's half-written worktree entry", () => {
    /**
     * Empty another worktree's `commondir` while each of the first `times` runs of a git
     * command holding every word of `command` runs: the state `git worktree add` leaves between
     * creating that file and writing it. Returns how often the command ran.
     */
    const halfWriteDuring = async (
      times: number,
      ...command: string[]
    ): Promise<{ count: number }> => {
      await git(repoPath, 'worktree', 'add', '-q', '-b', 'other', join(root, 'other'));
      const commondir = join(repoPath, '.git', 'worktrees', 'other', 'commondir');
      const written = await readFile(commondir, 'utf8');
      const run = { count: 0 };
      const realExec = gitModule.execFileAsync;
      execSpy = spyOn(gitModule, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
        const matches = command.every(word => args.includes(word));
        if (!matches || ++run.count > times) return realExec(cmd, args, options);
        await writeFile(commondir, '');
        try {
          return await realExec(cmd, args, options);
        } finally {
          await writeFile(commondir, written);
        }
      });
      return run;
    };
    let execSpy: { mockRestore: () => void } | undefined;
    afterEach(() => {
      execSpy?.mockRestore();
      execSpy = undefined;
    });

    test('waits it out and gets its worktree', async () => {
      const adds = await halfWriteDuring(1, 'worktree', 'add');

      const created = await provider.create(newTaskAttempt());

      expect(adds.count).toBe(2);
      expect(await registeredWorktrees()).toContain(resolve(created.workingPath));
      expect((await git(created.workingPath, 'branch', '--show-current')).trim()).toBe('new-task');
    });

    test('waits it out while it brings a local branch level with the remote', async () => {
      const remotePath = join(root, 'remote.git');
      await git(root, 'init', '--bare', '-q', remotePath);
      await git(repoPath, 'remote', 'add', 'origin', remotePath);
      await git(repoPath, 'push', '-q', 'origin', 'main');
      const ahead = await git(
        repoPath,
        'commit-tree',
        '-p',
        TASK_BRANCH,
        '-m',
        'ahead',
        'main^{tree}'
      );
      await git(repoPath, 'push', '-q', 'origin', `${ahead.trim()}:refs/heads/${TASK_BRANCH}`);
      // The fetch from `.` is the one that writes the local branch.
      const fetches = await halfWriteDuring(1, 'fetch', '.');

      await provider.create({
        ...request,
        workflowType: 'task',
        baseBranch: toBranchName('main'),
        taskBranch: { kind: 'new', branch: toBranchName(TASK_BRANCH) },
      });

      expect(fetches.count).toBe(2);
      expect(await branchCommit(TASK_BRANCH)).toBe(ahead.trim());
    });

    test('fails without its branch or a worktree when the entry stays unreadable', async () => {
      const attempt = newTaskAttempt();
      const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
      const adds = await halfWriteDuring(Infinity, 'worktree', 'add');

      await expect(provider.create(attempt)).rejects.toThrow('worktree add');

      expect(adds.count).toBeGreaterThan(1);
      expect(await branchCommit('new-task')).toBeNull();
      expect(existsSync(path)).toBe(false);
      expect(await registeredWorktrees()).not.toContain(resolve(path));
    });

    test('keeps a branch that existed before the start', async () => {
      const before = await branchCommit(TASK_BRANCH);
      expect(before).not.toBeNull();
      await halfWriteDuring(Infinity, 'worktree', 'add');

      // Once adopted by name, once met by a start that would have cut it.
      await expect(provider.create(request)).rejects.toThrow('worktree add');
      await expect(
        provider.create({
          ...newTaskAttempt(),
          taskBranch: { kind: 'new', branch: toBranchName(TASK_BRANCH) },
        } as IsolationRequest)
      ).rejects.toThrow('worktree add');

      expect(await branchCommit(TASK_BRANCH)).toBe(before);
    });
  });

  test('a branch kept for its commits comes with commands that show and delete it', async () => {
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\ngit commit -q --allow-empty -m hook-work\nexit 42\n',
      { mode: 0o755 }
    );

    const error = await provider.create(newTaskAttempt()).catch((error: unknown) => error);
    if (!(error instanceof Error)) throw new Error('expected the create to fail');
    expect(await branchCommit('new-task')).not.toBeNull();

    const commands = [...classifyIsolationError(error).matchAll(/`(git -C [^`]+)`/g)].map(
      ([, command = '']) => command
    );
    expect(commands).toHaveLength(2);
    const [show = '', remove = ''] = commands;
    // Run as printed, from a directory that is not the repository.
    const run = (command: string) =>
      execFileAsync(resolveBashPath(), ['-c', command], { cwd: root });
    expect((await run(show)).stdout).toContain('hook-work');
    await run(remove);
    expect(await branchCommit('new-task')).toBeNull();
  });

  test('a worktree left locked says so with a command that unlocks it as printed', async () => {
    // A space and a `$`: the printed path has to be quoted, or a shell changes it.
    process.env.ARCHON_HOME = join(root, 'archon $HOME dir');
    const unlock = spyOn(gitModule, 'unlockWorktree').mockRejectedValueOnce(
      new Error('fatal: unable to write lock file')
    );
    try {
      const env = await provider.create(newTaskAttempt());
      expect(await lockReasonOf(env.workingPath)).toMatch(/^archon: worktree setup in progress/);
      expect((await typedFailure(provider.create(newTaskAttempt()))).kind).toBe('setup_unfinished');

      expect(env.warnings).toHaveLength(1);
      const [, command = ''] = /`([^`]+)`/.exec(env.warnings?.[0] ?? '') ?? [];
      await execFileAsync(resolveBashPath(), ['-c', command], { cwd: root });

      expect(await lockReasonOf(env.workingPath)).toBeNull();
      expect((await provider.create(newTaskAttempt())).metadata.adopted).toBe(true);
    } finally {
      unlock.mockRestore();
    }
  });

  test('a failed add keeps changes git cannot see and the lock that claims them', async () => {
    const attempt = newTaskAttempt();
    const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
    // The hook edits a file git was told to ignore, then fails: the edit stays.
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\ngit update-index --assume-unchanged README.md\nprintf hidden-work > README.md\necho hidden-hook-failure >&2\nexit 42\n',
      { mode: 0o755 }
    );

    await expect(provider.create(attempt)).rejects.toThrow('hidden-hook-failure');
    expect(await readFile(join(path, 'README.md'), 'utf-8')).toBe('hidden-work');
    expect(await registeredWorktrees()).toContain(resolve(path));
    expect(await lockReasonOf(path)).toMatch(/^archon: worktree setup in progress: .+/);
    // The kept checkout is on the branch, so the branch stays with it.
    expect(await branchCommit('new-task')).not.toBeNull();
  });

  test('preserves hook output when the hook removes the index', async () => {
    const worktreePath = provider.getWorktreePath(request, TASK_BRANCH);
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\ngd=$(git rev-parse --absolute-git-dir)\nrm "$gd/index"\nprintf hook-work > notes.txt\necho missing-index-hook-failure >&2\nexit 42\n',
      { mode: 0o755 }
    );

    const error = await provider.create(request).catch((error: unknown) => error);
    if (!(error instanceof Error)) throw new Error('Expected hook failure');
    expect(error.message).toContain('missing-index-hook-failure');
    expect(await readFile(join(worktreePath, 'notes.txt'), 'utf8')).toBe('hook-work');
    expect(await registeredWorktrees()).toContain(resolve(worktreePath));
  });

  // An older git never runs a hook defined in config, so there is nothing to preserve.
  test.skipIf(!gitListsConfiguredHooks)(
    'preserves output when a configured hook removes the index',
    async () => {
      const worktreePath = provider.getWorktreePath(request, TASK_BRANCH);
      await git(repoPath, 'config', 'hook.provider.event', 'post-checkout');
      await git(
        repoPath,
        'config',
        'hook.provider.command',
        'gd=$(git rev-parse --absolute-git-dir); rm "$gd/index"; printf configured-work > notes.txt; echo configured-hook-failure >&2; exit 42'
      );

      const error = await provider.create(request).catch((error: unknown) => error);
      if (!(error instanceof Error)) throw new Error('Expected configured hook failure');
      expect(error.message).toContain('configured-hook-failure');
      expect(await readFile(join(worktreePath, 'notes.txt'), 'utf8')).toBe('configured-work');
      expect(await registeredWorktrees()).toContain(resolve(worktreePath));
    }
  );

  test.skipIf(process.platform === 'win32')(
    'allows worktree creation when the hook probe is inconclusive',
    async () => {
      await git(repoPath, 'config', 'core.hooksPath', '/dev/null');
      expect(await postCheckoutHookExists(repoPath)).toBe(true);

      const created = await provider.create(request);
      expect(await readFile(join(created.workingPath, 'README.md'), 'utf8')).toBe('# fixture\n');
      expect(await registeredWorktrees()).toContain(resolve(created.workingPath));
    }
  );

  test.each(['staged', 'renamed'])('preserves %s work left by a failing hook', async kind => {
    const worktreePath = provider.getWorktreePath(request, TASK_BRANCH);
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      kind === 'staged'
        ? '#!/bin/sh\nprintf staged-work > README.md\ngit add README.md\necho staged-hook-failure >&2\nexit 42\n'
        : '#!/bin/sh\ngit mv README.md renamed.md\necho rename-hook-failure >&2\nexit 42\n',
      { mode: 0o755 }
    );

    const error = await provider.create(request).catch((error: unknown) => error);
    if (!(error instanceof Error)) throw new Error('Expected hook failure');
    expect(existsSync(worktreePath)).toBe(true);
    expect(await registeredWorktrees()).toContain(resolve(worktreePath));
    if (kind === 'staged') {
      expect(await readFile(join(worktreePath, 'README.md'), 'utf8')).toBe('staged-work');
    } else {
      expect(existsSync(join(worktreePath, 'renamed.md'))).toBe(true);
    }
  });

  test('does not let a safe tracked deletion hide a later modification', async () => {
    const worktreePath = provider.getWorktreePath(request, TASK_BRANCH);
    await git(repoPath, 'checkout', '-q', TASK_BRANCH);
    await writeFile(join(repoPath, '0-delete-me'), 'tracked\n');
    await git(repoPath, 'add', '0-delete-me');
    await git(repoPath, 'commit', '-qm', 'add deletion fixture');
    await git(repoPath, 'checkout', '-q', 'main');
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\nrm 0-delete-me\nprintf modified > README.md\necho mixed-status-hook-failure >&2\nexit 42\n',
      { mode: 0o755 }
    );

    const error = await provider.create(request).catch((error: unknown) => error);
    if (!(error instanceof Error)) throw new Error('Expected hook failure');
    const status = await git(worktreePath, 'status', '--porcelain', '-z');
    const records = status.split('\0');
    const deletion = records.findIndex(record => record === ' D 0-delete-me');
    const modification = records.findIndex(record => record === ' M README.md');
    expect(deletion).toBeGreaterThanOrEqual(0);
    expect(modification).toBeGreaterThan(deletion);
    expect(await readFile(join(worktreePath, 'README.md'), 'utf8')).toBe('modified');
    expect(await registeredWorktrees()).toContain(resolve(worktreePath));
  });

  test('a failed setup keeps what it wrote and refuses to reuse the checkout', async () => {
    provider = new WorktreeProvider(
      async () => ({ postCreate: ['echo valuable > installer-output; exit 7'] }),
      async input => {
        await execFileAsync(resolveBashPath(), ['-c', input.commands[0]], {
          cwd: input.workingPath,
        });
      }
    );
    const worktreePath = provider.getWorktreePath(request, TASK_BRANCH);
    await expect(provider.create(request)).rejects.toThrow();
    expect(await readFile(join(worktreePath, 'installer-output'), 'utf8')).toBe('valuable\n');
    expect(await lockReasonOf(worktreePath)).toContain('setup in progress');
    const failure = await typedFailure(provider.create(request));
    expect(failure.kind).toBe('setup_unfinished');
  });

  test('diverged local and remote fail before any checkout', async () => {
    const remotePath = join(root, 'remote.git');
    await git(root, 'init', '--bare', '-q', remotePath);
    await git(repoPath, 'remote', 'add', 'origin', remotePath);
    await git(repoPath, 'push', '-q', 'origin', 'main', `main:refs/heads/${TASK_BRANCH}`);
    await git(repoPath, 'checkout', '-q', 'main');
    // The remote branch moves on without the local one, and the local one gains its own work.
    await git(repoPath, 'commit', '-q', '--allow-empty', '-m', 'remote-only');
    await git(repoPath, 'push', '-q', 'origin', `HEAD:refs/heads/${TASK_BRANCH}`);
    await git(repoPath, 'reset', '-q', '--hard', 'HEAD~1');
    await git(repoPath, 'checkout', '-q', TASK_BRANCH);
    await git(repoPath, 'commit', '-q', '--allow-empty', '-m', 'local-only');
    const localTip = (await git(repoPath, 'rev-parse', 'HEAD')).trim();
    await git(repoPath, 'checkout', '-q', 'main');

    const error = await provider
      .create({
        ...request,
        workflowType: 'task',
        baseBranch: toBranchName('main'),
        taskBranch: { kind: 'new', branch: toBranchName(TASK_BRANCH) },
      })
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(ExistingBranchDivergedError);
    expect(await registeredWorktrees()).toEqual([resolve(repoPath)]);
    expect((await git(repoPath, 'rev-parse', `refs/heads/${TASK_BRANCH}`)).trim()).toBe(localTip);
  });

  describe('a worktree holding an untracked copyFiles copy', () => {
    /** Create an owned worktree that copies the main checkout's untracked `settings.json`. */
    const createWithCopy = async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      await writeFile(join(repoPath, 'settings.json'), '{"a":1}\n');
      provider = new WorktreeProvider(async () => ({ copyFiles: ['settings.json'] }));
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
      const options = {
        canonicalRepoPath: request.canonicalRepoPath,
        creationId: created.metadata.creationId,
        branchName: created.branchName,
        removeUntouchedCopies: true,
      };
      return { created, options };
    };

    test('records the copy beside the creation marker', async () => {
      const { created } = await createWithCopy();
      const gitDir = (await git(created.workingPath, 'rev-parse', '--absolute-git-dir')).trim();
      expect(existsSync(join(gitDir, 'archon-creation-id'))).toBe(true);
      expect(existsSync(join(gitDir, 'archon-copied-files.json'))).toBe(true);
      expect(await readUncommittedWork(toWorktreePath(created.workingPath))).toBe(
        'untouched-copies'
      );
    });

    test('removal takes untouched copies only when the caller allows them', async () => {
      const { created, options } = await createWithCopy();

      await expect(
        provider.destroy(created.workingPath, { ...options, removeUntouchedCopies: false })
      ).rejects.toBeInstanceOf(WorktreeUncommittedChangesError);
      const result = await provider.destroy(created.workingPath, options);

      expect(result.worktreeRemoved).toBe(true);
      expect(existsSync(created.workingPath)).toBe(false);
    });

    // POSIX permissions: Windows has no mode that makes a file unreadable this way.
    test.skipIf(process.platform === 'win32')(
      'without the opt-in, removal never opens a copy: an unreadable one is still just work',
      async () => {
        const { created, options } = await createWithCopy();
        await chmod(join(created.workingPath, 'settings.json'), 0o000);

        await expect(
          provider.destroy(created.workingPath, { ...options, removeUntouchedCopies: false })
        ).rejects.toBeInstanceOf(WorktreeUncommittedChangesError);
      }
    );

    test('work written while a removal waits is refused, not discarded', async () => {
      const { created, options } = await createWithCopy();
      const newFile = join(created.workingPath, 'new-file');
      const realExec = gitModule.execFileAsync;
      let removals = 0;
      const execSpy = spyOn(gitModule, 'execFileAsync').mockImplementation(
        async (cmd, args, options) => {
          if (!args.includes('worktree') || !args.includes('remove'))
            return realExec(cmd, args, options);
          removals++;
          await writeFile(newFile, 'valuable work');
          throw Object.assign(new Error('half-written entry'), { code: 128 });
        }
      );
      try {
        await expect(provider.destroy(created.workingPath, options)).rejects.toBeInstanceOf(
          WorktreeUncommittedChangesError
        );
      } finally {
        execSpy.mockRestore();
      }
      expect(removals).toBe(1);
      expect(await readFile(newFile, 'utf8')).toBe('valuable work');
    });

    test('an edited copy is work, even when untouched copies may go', async () => {
      const { created, options } = await createWithCopy();
      await writeFile(join(created.workingPath, 'settings.json'), '{"a":2}\n');

      await expect(provider.destroy(created.workingPath, options)).rejects.toBeInstanceOf(
        WorktreeUncommittedChangesError
      );
      expect(await readFile(join(created.workingPath, 'settings.json'), 'utf8')).toBe('{"a":2}\n');
    });

    test('Git refuses a locked worktree and the copy stays', async () => {
      const { created, options } = await createWithCopy();
      await git(repoPath, 'worktree', 'lock', created.workingPath);

      await expect(provider.destroy(created.workingPath, options)).rejects.toThrow('locked');

      expect(await readFile(join(created.workingPath, 'settings.json'), 'utf8')).toBe('{"a":1}\n');
      expect(await registeredWorktrees()).toContain(resolve(created.workingPath));
    });

    test('a copy made through a symlinked source is recorded', async () => {
      await writeFile(join(repoPath, 'settings.real.json'), '{"real":1}\n');
      await symlink(join(repoPath, 'settings.real.json'), join(repoPath, 'linked.json'));
      provider = new WorktreeProvider(async () => ({ copyFiles: ['linked.json'] }));
      const created = await provider.create(ownedRequest('linked'));
      const copy = join(created.workingPath, 'linked.json');

      expect(await readFile(copy, 'utf8')).toBe('{"real":1}\n');
      expect(await readUncommittedWork(toWorktreePath(created.workingPath))).toBe(
        'untouched-copies'
      );
      await writeFile(copy, '{"real":2}\n');
      expect(await readUncommittedWork(toWorktreePath(created.workingPath))).toBe('status');
    });

    test('a record that cannot be written fails the creation', async () => {
      const failure = spyOn(gitModule, 'recordUntrackedCopies').mockRejectedValue(
        new Error('record write failed')
      );
      try {
        await expect(createWithCopy()).rejects.toThrow('record write failed');
        // Rollback keeps a checkout holding an untracked file, still marked unfinished.
        const path = provider.getWorktreePath(ownedRequest('owned'), 'owned');
        expect(await lockReasonOf(path)).toMatch(/^archon: worktree setup in progress: .+/);
      } finally {
        failure.mockRestore();
      }
    });
  });

  describe('edits hidden by an index flag', () => {
    const createOwned = async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
      const options = {
        canonicalRepoPath: request.canonicalRepoPath,
        creationId: created.metadata.creationId,
        branchName: created.branchName,
      };
      return { created, options };
    };

    test('an edited skip-worktree file keeps the worktree, merged cleanup or not', async () => {
      const { created, options } = await createOwned();
      const readme = join(created.workingPath, 'README.md');
      await git(created.workingPath, 'update-index', '--skip-worktree', 'README.md');
      await writeFile(readme, 'valuable work');
      expect(await git(created.workingPath, 'status', '--porcelain')).toBe('');

      for (const removeUntouchedCopies of [false, true]) {
        const error = await provider
          .destroy(created.workingPath, { ...options, removeUntouchedCopies })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(WorktreeUncommittedChangesError);
        expect((error as WorktreeUncommittedChangesError).work).toBe('flagged_file');
        expect((error as Error).message).toContain('git ls-files -v');
      }
      expect(await readFile(readme, 'utf8')).toBe('valuable work');
      expect(await registeredWorktrees()).toContain(resolve(created.workingPath));
    });

    test("a sparse checkout's skipped files, absent from disk, keep nothing", async () => {
      const { created, options } = await createOwned();
      await git(created.workingPath, 'sparse-checkout', 'set', '--no-cone', '/nothing');
      expect(await git(created.workingPath, 'ls-files', '-v', 'README.md')).toStartWith('S ');
      expect(existsSync(join(created.workingPath, 'README.md'))).toBe(false);

      const result = await provider.destroy(created.workingPath, options);
      expect(result.worktreeRemoved).toBe(true);
      expect(existsSync(created.workingPath)).toBe(false);
    });
  });

  describe('ordinary destruction', () => {
    test('refuses changes git status hides, then removes the checkout once they are gone', async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
      const options = {
        canonicalRepoPath: request.canonicalRepoPath,
        creationId: created.metadata.creationId,
        branchName: created.branchName,
      };
      await writeFile(join(created.workingPath, 'new-file'), 'valuable work');
      await git(created.workingPath, 'config', 'status.showUntrackedFiles', 'no');
      expect(await readRemovalWork(toWorktreePath(created.workingPath))).toBe('status');

      await expect(provider.destroy(created.workingPath, options)).rejects.toBeInstanceOf(
        WorktreeUncommittedChangesError
      );
      expect(await readFile(join(created.workingPath, 'new-file'), 'utf8')).toBe('valuable work');
      expect(await registeredWorktrees()).toContain(resolve(created.workingPath));

      await rm(join(created.workingPath, 'new-file'));
      const result = await provider.destroy(created.workingPath, options);
      expect(result.worktreeRemoved).toBe(true);
      expect(existsSync(created.workingPath)).toBe(false);
      expect(await registeredWorktrees()).not.toContain(resolve(created.workingPath));
    });

    test('removes the safe.directory entry its creation added, and never one it did not add', async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      await git(root, 'config', '--global', '--add', 'safe.directory', repoPath);
      const grants = async (): Promise<string[]> =>
        (await git(root, 'config', '--global', '--get-all', 'safe.directory')).trim().split('\n');
      const previousOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      // Git refuses every path on ownership, as for a checkout in another user's folder.
      process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
      try {
        const destroyOwned = async (): Promise<string> => {
          const created = await provider.create(ownedRequest('owned'));
          if (created.metadata.provenance !== 'created') throw new Error('Expected creation');
          expect(await grants()).toContain(created.workingPath);
          await provider.destroy(created.workingPath, {
            canonicalRepoPath: request.canonicalRepoPath,
            creationId: created.metadata.creationId,
            branchName: created.branchName,
          });
          expect(existsSync(created.workingPath)).toBe(false);
          return created.workingPath;
        };

        const checkout = await destroyOwned();
        expect(await grants()).toEqual([repoPath]);

        // The operator's own entry for the same path is not Archon's to remove.
        await git(root, 'config', '--global', '--add', 'safe.directory', checkout);
        expect(await destroyOwned()).toBe(checkout);
        expect(await grants()).toEqual([repoPath, checkout]);
      } finally {
        if (previousOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
        else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = previousOwner;
      }
    });

    test('removes the safe.directory entry an adoption added', async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected creation');
      const grants = async (): Promise<string[]> =>
        (await git(root, 'config', '--global', '--get-all', 'safe.directory').catch(() => ''))
          .trim()
          .split('\n')
          .filter(Boolean);
      expect(await grants()).not.toContain(created.workingPath);
      await git(root, 'config', '--global', '--add', 'safe.directory', repoPath);
      const previousOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      // Git now refuses the checkout on ownership, so adopting it needs an entry.
      process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
      try {
        const adopted = await provider.create(ownedRequest('owned'));
        expect(adopted.metadata.provenance).toBe('adopted');
        expect(await grants()).toContain(created.workingPath);
        await provider.destroy(created.workingPath, {
          canonicalRepoPath: request.canonicalRepoPath,
          creationId: created.metadata.creationId,
          branchName: created.branchName,
        });
        expect(existsSync(created.workingPath)).toBe(false);
        expect(await grants()).toEqual([repoPath]);
      } finally {
        if (previousOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
        else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = previousOwner;
      }
    });

    test('refuses, even with force, a checkout another clone registered at the same path', async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
      await git(repoPath, 'worktree', 'remove', created.workingPath);
      const other = join(root, 'other');
      await git(root, 'clone', '-q', repoPath, other);
      await git(other, 'worktree', 'add', '-q', '--detach', created.workingPath);
      await writeFile(join(created.workingPath, 'operator-file'), 'keep me');

      const failure = await typedFailure(
        provider.destroy(created.workingPath, {
          canonicalRepoPath: request.canonicalRepoPath,
          creationId: created.metadata.creationId,
          branchName: created.branchName,
          force: true,
        })
      );

      expect(failure.kind).toBe('ownership_unverified');
      expect(await readFile(join(created.workingPath, 'operator-file'), 'utf8')).toBe('keep me');
      expect(await git(repoPath, 'branch', '--list', created.branchName)).toContain(
        created.branchName
      );
    });
  });

  describe("a pull request's head", () => {
    // The remote keeps each head only under a forge ref that no branch reaches, as
    // GitLab keeps `refs/merge-requests/<iid>/head`, so only fetching that ref brings it.
    let remotePath: string;
    const headCommit = async (message: string): Promise<string> => {
      await git(remotePath, 'commit', '-q', '--allow-empty', '-m', message);
      const commit = (await git(remotePath, 'rev-parse', 'HEAD')).trim();
      await git(remotePath, 'reset', '-q', '--hard', 'HEAD~1');
      return commit;
    };
    beforeEach(async () => {
      remotePath = join(root, 'remote');
      await cp(templateRepo, remotePath, { recursive: true });
      await git(repoPath, 'remote', 'add', 'origin', remotePath);
    });
    const prHeadTask = (commit: string): IsolationRequest => ({
      ...request,
      workflowType: 'task',
      identifier: 'inspect-run-1',
      taskBranch: { kind: 'new', fromBranch: toBranchName(commit) },
      prHead: { commit, ref: 'refs/merge-requests/3/head' },
    });

    test('a task checks out the head detached, on no branch to push from', async () => {
      const head = await headCommit('contributor work');
      await git(remotePath, 'update-ref', 'refs/merge-requests/3/head', head);

      const created = await provider.create(prHeadTask(head));

      expect((await git(created.workingPath, 'rev-parse', 'HEAD')).trim()).toBe(head);
      await expect(git(created.workingPath, 'symbolic-ref', '-q', 'HEAD')).rejects.toThrow();
      // The record's branch holds the head, so the fetched commit stays reachable.
      expect(created.branchName).toBe(toBranchName('archon/task-inspect-run-1'));
      expect((await git(repoPath, 'rev-parse', created.branchName)).trim()).toBe(head);
    });

    test('a head that moved since it was read is refused, not replaced', async () => {
      const read = await headCommit('first push');
      await git(
        remotePath,
        'update-ref',
        'refs/merge-requests/3/head',
        await headCommit('force push')
      );

      const failure = await typedFailure(provider.create(prHeadTask(read)));

      expect(failure.kind).toBe('pr_head_missing');
      expect(await registeredWorktrees()).toEqual([resolve(repoPath)]);
    });

    test('a fork review checks out the head through the ref the forge named', async () => {
      const head = await headCommit('fork work');
      await git(remotePath, 'update-ref', 'refs/merge-requests/3/head', head);

      const created = await provider.create({
        ...request,
        workflowType: 'pr',
        identifier: '3',
        prBranch: toBranchName('main'),
        isForkPR: true,
        head: { commit: head, ref: 'refs/merge-requests/3/head' },
      });

      expect((await git(created.workingPath, 'rev-parse', 'HEAD')).trim()).toBe(head);
    });
  });

  test('a cut reads a token-gated remote only through its remoteEnv', async () => {
    // The remote answers only a non-empty GH_TOKEN; this process has none, so every remote
    // read of the cut (the base fetch, the branch lookup, the catch-up fetch) must use
    // the request's env, whether or not the base is an item's landing branch.
    const remote = join(root, 'remote');
    await cp(templateRepo, remote, { recursive: true });
    await git(remote, 'checkout', '-q', '-b', 'landing');
    await writeFile(join(remote, 'on-landing'), '');
    await git(remote, 'add', 'on-landing');
    await git(remote, 'commit', '-qm', 'landing');
    await git(remote, 'branch', 'on-remote');
    await git(remote, 'checkout', '-q', 'main');
    await git(repoPath, 'config', 'protocol.ext.allow', 'always');
    await git(
      repoPath,
      'remote',
      'add',
      'origin',
      `ext::sh -c test% -n% "$GH_TOKEN"% &&% exec% %S% '${remote}'`
    );
    const previousToken = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    try {
      const landing = toBranchName('landing');
      const cut = (identifier: string, token: string, base: object, branch?: string) =>
        provider.create({
          codebaseId: request.codebaseId,
          project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
          canonicalRepoPath: toRepoPath(repoPath),
          workflowType: 'task',
          identifier,
          taskBranch: { kind: 'new', ...(branch ? { branch: toBranchName(branch) } : {}) },
          ...base,
          remoteEnv: { ...process.env, GH_TOKEN: token },
        });

      await expect(cut('no-token', '', { landing })).rejects.toThrow();
      for (const [name, base] of Object.entries({
        landing: { landing },
        base: { baseBranch: landing },
      })) {
        const fresh = await cut(`fresh-${name}`, 'synthetic-token', base);
        expect(existsSync(join(fresh.workingPath, 'on-landing'))).toBe(true);
      }
      // A branch the remote already has is caught up from it, with the same env.
      const existing = await cut('existing', 'synthetic-token', { landing }, 'on-remote');
      expect(existsSync(join(existing.workingPath, 'on-landing'))).toBe(true);
    } finally {
      if (previousToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousToken;
    }
  }, 30_000);

  describe('a clone Archon manages', () => {
    let remote: string;
    let clone: string;

    // The remote moves on after the clone is made, so each cut has a fast-forward to consider.
    beforeEach(async () => {
      ({ remote, clone } = await managedClone());
      await git(remote, 'commit', '-q', '--allow-empty', '-m', 'remote advance');
    });

    const head = async (cwd: string, rev = 'HEAD'): Promise<string> =>
      (await git(cwd, 'rev-parse', rev)).trim();
    const commitUnpushed = async (): Promise<string> => {
      await git(clone, 'commit', '-q', '--allow-empty', '-m', 'unpushed');
      return head(clone);
    };
    const edit = (): Promise<void> => writeFile(join(clone, 'README.md'), 'edited\n');
    const edited = async (): Promise<boolean> =>
      (await readFile(join(clone, 'README.md'), 'utf8')) === 'edited\n';

    const cut = (extra: Partial<TaskIsolationRequest> = {}) =>
      provider.create({
        codebaseId: request.codebaseId,
        project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
        canonicalRepoPath: toRepoPath(clone),
        workflowType: 'task',
        identifier: 'cut',
        baseBranch: toBranchName('main'),
        ...extra,
      });

    test('keeps an unpushed commit on its branch, and the start says where it is', async () => {
      const unpushed = await commitUnpushed();

      const env = await cut();

      expect(await head(env.workingPath)).toBe(await head(remote));
      expect(await head(clone, 'main')).toBe(unpushed);
      expect(env.warnings).toEqual([expect.stringContaining('1 commit ')]);
      expect(env.warnings?.[0]).toContain(`\`main\` at ${unpushed.slice(0, 8)}`);
    });

    test('says so too when the start commit is already here and nothing is fetched', async () => {
      const unpushed = await commitUnpushed();
      const startCommit = {
        commit: await head(clone, 'origin/main'),
        branch: toBranchName('main'),
      };

      const env = await cut({ startCommit });

      expect(await head(env.workingPath)).toBe(startCommit.commit);
      expect(env.warnings).toEqual([expect.stringContaining(unpushed.slice(0, 8))]);
    });

    test('keeps an uncommitted change to a tracked file, and the start says so', async () => {
      await edit();

      const env = await cut();

      expect(await head(env.workingPath)).toBe(await head(remote));
      expect(await edited()).toBe(true);
      expect(env.warnings).toEqual([expect.stringContaining('uncommitted changes')]);
    });

    test('names a commit on a detached HEAD and an uncommitted change together', async () => {
      await git(clone, 'checkout', '-q', '--detach');
      const unpushed = await commitUnpushed();
      await edit();

      const env = await cut();

      expect(await head(clone)).toBe(unpushed);
      expect(await edited()).toBe(true);
      expect(env.warnings).toEqual([
        expect.stringMatching(/1 commit .*uncommitted changes.*detached HEAD/),
      ]);
      expect(env.warnings?.[0]).toContain(unpushed.slice(0, 8));
    });

    test('is brought up to date without a word when it is clean and only behind', async () => {
      const env = await cut();

      expect(await head(clone, 'main')).toBe(await head(remote));
      expect(env.warnings).toBeUndefined();
    });

    test('stays on a pushed feature branch when --base names another', async () => {
      await git(clone, 'checkout', '-q', '-b', 'topic');
      const topic = await commitUnpushed();
      await git(clone, 'push', '-q', 'origin', 'topic');

      const env = await cut({ baseOverride: toBranchName('main') });

      expect(await head(env.workingPath)).toBe(await head(remote));
      expect((await git(clone, 'symbolic-ref', '--short', 'HEAD')).trim()).toBe('topic');
      expect(await head(clone)).toBe(topic);
      expect(env.warnings).toBeUndefined();
    });

    test('a fast-forward git refuses does not stop the start', async () => {
      await writeFile(join(remote, 'notes'), 'from the remote');
      await git(remote, 'add', 'notes');
      await git(remote, 'commit', '-qm', 'notes');
      await writeFile(join(clone, 'notes'), 'untracked');

      const env = await cut();

      expect(await head(env.workingPath)).toBe(await head(remote));
      expect(await readFile(join(clone, 'notes'), 'utf8')).toBe('untracked');
    });
  });

  test('a repository registered in place inside the workspaces is never moved or called a clone', async () => {
    const { remote, clone } = await managedClone();
    const inPlace = join(root, 'archon-home', 'workspaces', 'mine', 'repo');
    await mkdir(join(inPlace, '..'), { recursive: true });
    await rename(clone, inPlace);
    const before = await git(inPlace, 'rev-parse', 'HEAD');
    await git(remote, 'commit', '-q', '--allow-empty', '-m', 'remote advance');
    const cut = (identifier: string) =>
      provider.create({
        codebaseId: request.codebaseId,
        project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
        canonicalRepoPath: toRepoPath(inPlace),
        workflowType: 'task',
        identifier,
        baseBranch: toBranchName('main'),
      });

    const env = await cut('behind');
    expect(await git(env.workingPath, 'rev-parse', 'HEAD')).toBe(
      await git(remote, 'rev-parse', 'HEAD')
    );
    expect(await git(inPlace, 'rev-parse', 'HEAD')).toBe(before);

    await git(inPlace, 'commit', '-q', '--allow-empty', '-m', 'unpushed');
    expect((await cut('ahead')).warnings).toBeUndefined();
  });

  test('two creates on one managed clone at the same moment both get a worktree', async () => {
    // A clone Archon manages is fast-forwarded to its base before each cut, so
    // the two creates take the clone's index lock together. Git checks ownership, as on
    // Windows, so each new worktree's grant is also written to the one global config.
    const { remote, clone } = await managedClone();
    await git(root, 'config', '--global', '--add', 'safe.directory', clone);
    await git(root, 'config', '--global', '--add', 'safe.directory', remote);
    const previousOwnerCheck = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    try {
      for (let round = 0; round < 2; round++) {
        await git(remote, 'commit', '-q', '--allow-empty', '-m', 'remote advance');
        const starts = await Promise.allSettled(
          ['1', '2'].map(n =>
            provider.create({
              codebaseId: request.codebaseId,
              project: { name: CODEBASE_NAME, storage_key: null, repository_url: null },
              canonicalRepoPath: toRepoPath(clone),
              workflowType: 'issue',
              identifier: `${String(round)}${n}`,
              baseBranch: toBranchName('main'),
            })
          )
        );
        expect(
          starts.map(start =>
            start.status === 'rejected' ? start.reason : (start.value.warnings ?? 'no warnings')
          )
        ).toEqual(['no warnings', 'no warnings']);
        expect(await git(clone, 'rev-parse', 'HEAD')).toBe(await git(remote, 'rev-parse', 'HEAD'));
      }
    } finally {
      if (previousOwnerCheck === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = previousOwnerCheck;
    }
  }, 30_000);
});
