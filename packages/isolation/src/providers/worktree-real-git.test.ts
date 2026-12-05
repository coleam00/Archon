/**
 * Worktree creation and destruction against a real git repository.
 *
 * Only what real git itself decides is proved here, each once: a failed add keeps the
 * operator's changes, destruction proves ownership before it removes anything, and a
 * create recovers once another git process releases its lock. The logic around those calls
 * (base selection, adoption, rollback order, the setup lock) is proved fast in
 * worktree-create.test.ts and worktree-destroy.test.ts.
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
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  execFileAsync,
  resolveBashPath,
  toBranchName,
  toRepoPath,
  toWorktreePath,
} from '@archon/git';
import { setLogLevel } from '@archon/paths';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';

import * as gitModule from '@archon/git';

import { WorktreeProvider } from './worktree';
import { readUncommittedWork } from '../uncommitted-work';
import { postCheckoutHookExists } from './worktree/setup-lock';
import { gitListsConfiguredHooks } from './git-hook-support';
import type { IsolationRequest } from '../types';
import {
  isKnownIsolationError,
  IsolationFailure,
  ExistingBranchDivergedError,
  MissingProjectDirectoryError,
  WorktreeUncommittedChangesError,
} from '../errors';

// The provider logs a full setup failure and its rollback. Both are expected here,
// and a child logger takes the level set before it is created.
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
          codebaseName: CODEBASE_NAME,
          canonicalRepoPath: toRepoPath(repoPath),
          workflowType: 'issue',
          identifier: '1778',
        })
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(MissingProjectDirectoryError);
      if (!(error instanceof MissingProjectDirectoryError)) {
        throw new Error('expected a missing-directory error');
      }
      expect(error.message).toContain(repoPath);
      expect(error.message).toContain(CODEBASE_NAME);
      expect(error.message).toContain('Restore');
      expect(error.message).toContain('re-register');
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
        codebaseName: CODEBASE_NAME,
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

  /** A task request on a new branch cut from main, with the repository as its own remote. */
  const ownedRequest = (branch: string): IsolationRequest => ({
    ...request,
    workflowType: 'task',
    taskBranch: { kind: 'new', branch: toBranchName(branch), fromBranch: toBranchName('main') },
  });

  let templateRepo: string;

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
    // `canonicalizeProjectPath` in @archon/paths.
    root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-worktree-'))));
    process.env.ARCHON_HOME = join(root, 'archon-home');

    repoPath = join(root, 'repo');
    await cp(templateRepo, repoPath, { recursive: true });

    provider = new WorktreeProvider();
    request = {
      codebaseId: 'cb-1',
      codebaseName: CODEBASE_NAME,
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

  test('a failed add keeps changes git cannot see and the lock that claims them', async () => {
    const remotePath = join(root, 'remote.git');
    await git(root, 'init', '--bare', '-q', remotePath);
    await git(repoPath, 'remote', 'add', 'origin', remotePath);
    await git(repoPath, 'push', '-q', 'origin', 'main');
    const attempt: IsolationRequest = {
      ...request,
      workflowType: 'task',
      baseBranch: toBranchName('main'),
      taskBranch: { kind: 'new', branch: toBranchName('new-task') },
    };
    const path = provider.getWorktreePath(attempt, provider.generateBranchName(attempt));
    const marker = join(repoPath, '.git', 'hook-failed');
    // A hook that fails on a clean checkout: the add is rolled back.
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\nif test ! -f "${marker}"; then touch "${marker}"; echo 'hook-failure already exists' >&2; exit 42; fi\n`,
      { mode: 0o755 }
    );
    await expect(provider.create(attempt)).rejects.toThrow('hook-failure already exists');
    expect(await registeredWorktrees()).toEqual([resolve(repoPath)]);
    expect(existsSync(path)).toBe(false);

    // A hook that edits a file git was told to ignore, then fails: the edit stays.
    await writeFile(
      join(repoPath, '.git', 'hooks', 'post-checkout'),
      '#!/bin/sh\ngit update-index --assume-unchanged README.md\nprintf hidden-work > README.md\necho hidden-hook-failure >&2\nexit 42\n',
      { mode: 0o755 }
    );
    await expect(provider.create(attempt)).rejects.toThrow('hidden-hook-failure');
    expect(await readFile(join(path, 'README.md'), 'utf-8')).toBe('hidden-work');
    expect(await registeredWorktrees()).toContain(resolve(path));
    expect(await lockReasonOf(path)).toMatch(/^archon: worktree setup in progress: .+/);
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
      expect(await readUncommittedWork(toWorktreePath(created.workingPath))).toEqual({
        work: true,
        placed: [],
      });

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

    test('deletes copies of canonical files and removes the checkout; any other change refuses', async () => {
      await git(repoPath, 'remote', 'add', 'origin', repoPath);
      // An untracked, unignored settings file in the canonical checkout, as copyFiles copies it.
      await mkdir(join(repoPath, '.archon', 'packs'), { recursive: true });
      await writeFile(join(repoPath, '.archon', 'packs', 'pack.yaml'), 'settings: 1\n');
      const created = await provider.create(ownedRequest('owned'));
      if (created.metadata.provenance !== 'created') throw new Error('Expected fresh creation');
      const options = {
        canonicalRepoPath: request.canonicalRepoPath,
        creationId: created.metadata.creationId,
        branchName: created.branchName,
      };
      const copy = join(created.workingPath, '.archon', 'packs', 'pack.yaml');
      await mkdir(join(created.workingPath, '.archon', 'packs'), { recursive: true });
      const worktree = toWorktreePath(created.workingPath);

      for (const [content, extra] of [
        ['settings: 2\n', undefined],
        ['settings: 1\n', 'agent notes'],
      ] as const) {
        await writeFile(copy, content);
        if (extra) await writeFile(join(created.workingPath, 'notes.md'), extra);
        expect((await readUncommittedWork(worktree, request.canonicalRepoPath)).work).toBe(true);
        await expect(provider.destroy(created.workingPath, options)).rejects.toBeInstanceOf(
          WorktreeUncommittedChangesError
        );
        expect(await readFile(copy, 'utf8')).toBe(content);
      }
      await rm(join(created.workingPath, 'notes.md'));
      // Same bytes, made executable: a mode edit is work too.
      await chmod(copy, 0o755);
      expect((await readUncommittedWork(worktree, request.canonicalRepoPath)).work).toBe(true);
      await expect(provider.destroy(created.workingPath, options)).rejects.toBeInstanceOf(
        WorktreeUncommittedChangesError
      );
      await chmod(copy, (await stat(join(repoPath, '.archon', 'packs', 'pack.yaml'))).mode);
      // Without the canonical checkout to compare with, nothing counts as a copy.
      expect(await readUncommittedWork(worktree)).toEqual({ work: true, placed: [] });
      expect(await readUncommittedWork(worktree, request.canonicalRepoPath)).toEqual({
        work: false,
        placed: ['.archon/packs/pack.yaml'],
      });

      const result = await provider.destroy(created.workingPath, options);
      expect(result.worktreeRemoved).toBe(true);
      expect(existsSync(created.workingPath)).toBe(false);
      expect(await readFile(join(repoPath, '.archon', 'packs', 'pack.yaml'), 'utf8')).toBe(
        'settings: 1\n'
      );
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

  test('a fork PR fetch recovers once another git process releases its ref lock', async () => {
    const remotePath = join(root, 'remote');
    await cp(templateRepo, remotePath, { recursive: true });
    await git(repoPath, 'remote', 'add', 'origin', remotePath);
    await git(remotePath, 'update-ref', 'refs/pull/42/head', 'HEAD');
    const lock = join(repoPath, '.git', 'refs', 'heads', 'pr-42-review.lock');
    await mkdir(join(lock, '..'), { recursive: true });
    await writeFile(lock, '');
    const exec = gitModule.execFileAsync;
    let collisions = 0;
    const spy = spyOn(gitModule, 'execFileAsync').mockImplementation(async (cmd, args, options) => {
      try {
        return await exec(cmd, args, options);
      } catch (error) {
        // The other process finishes: its lock goes away after the first collision.
        if (args.includes('fetch') && existsSync(lock)) {
          collisions++;
          await rm(lock);
        }
        throw error;
      }
    });
    try {
      await provider.create({
        ...request,
        workflowType: 'pr',
        identifier: '42',
        prBranch: toBranchName(TASK_BRANCH),
        isForkPR: true,
      });
      expect(collisions).toBe(1);
      expect(
        (await git(repoPath, 'show-ref', '--verify', 'refs/heads/pr-42-review')).trim()
      ).not.toBe('');
    } finally {
      spy.mockRestore();
    }
  });

  test('two creates on one managed clone at the same moment both get a worktree', async () => {
    // A clone under the Archon workspaces is reset to its base before each cut, so the
    // two creates take the clone's index lock together. Git checks ownership, as on
    // Windows, so each new worktree's grant is also written to the one global config.
    const remote = join(root, 'remote');
    await cp(templateRepo, remote, { recursive: true });
    const clone = join(root, 'archon-home', 'workspaces', 'acme', 'widgets', 'source');
    await mkdir(join(clone, '..'), { recursive: true });
    await git(root, 'clone', '-q', remote, clone);
    await git(root, 'config', '--global', '--add', 'safe.directory', clone);
    const previousOwnerCheck = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    try {
      for (let round = 0; round < 2; round++) {
        const starts = await Promise.allSettled(
          ['1', '2'].map(n =>
            provider.create({
              codebaseId: request.codebaseId,
              codebaseName: CODEBASE_NAME,
              canonicalRepoPath: toRepoPath(clone),
              workflowType: 'issue',
              identifier: `${String(round)}${n}`,
              baseBranch: toBranchName('main'),
            })
          )
        );
        expect(starts.map(start => (start.status === 'rejected' ? start.reason : 'ok'))).toEqual([
          'ok',
          'ok',
        ]);
      }
    } finally {
      if (previousOwnerCheck === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = previousOwnerCheck;
    }
  }, 30_000);
});
