// @archon-test-isolated
/**
 * Registering a local path: one rule on every surface, proved with real git
 * checkouts and the file store.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '../workflows/file-host';
import { clearRemoteAliasSource, setRemoteAliasSource } from '../services/remote-aliases';
import { cloneRepository, ProjectRegistrationError } from './clone';
import { inspectLocalProject, registerLocalProject } from './register-local-project';
import { moveProjectRemedy } from '../utils/codebase-path';
import { parseSlashCommand } from '../utils/command-args';

const trackTempRoot = trackTempRoots();
const initialArchonHome = process.env.ARCHON_HOME;
afterEach(() => {
  clearRemoteAliasSource();
  if (initialArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = initialArchonHome;
});

async function setup(): Promise<{ root: string; codebases: Awaited<ReturnType<typeof store>> }> {
  const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-register-'))));
  process.env.ARCHON_HOME = join(root, '.archon');
  return { root, codebases: await store(root) };
}

async function store(root: string) {
  return (await createFileWorkflowHost(join(root, 'store'))).records.codebases;
}

async function repository(path: string): Promise<string> {
  await mkdir(join(path, 'pkg'), { recursive: true });
  execFileSync('git', ['-C', path, 'init', '-q']);
  return path;
}

describe('registerLocalProject', () => {
  test('refuses a path in no repository unless the caller chose folder', async () => {
    const { root, codebases } = await setup();
    const notes = join(root, 'notes');
    await mkdir(notes);
    expect(await registerLocalProject(codebases, { path: notes })).toEqual({
      status: 'not_a_repository',
      path: notes,
    });
    expect(await codebases.listCodebaseClaims()).toEqual([]);

    const chosen = await registerLocalProject(codebases, { path: notes, folder: true });
    expect(chosen.status === 'registered' && chosen.result.defaultCwd).toBe(notes);
    expect((await codebases.listCodebaseClaims()).map(row => row.kind)).toEqual(['folder']);
  });

  test('registers a repository subdirectory at the repository root', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    const registered = await registerLocalProject(codebases, { path: join(repo, 'pkg') });
    expect(registered.status === 'registered' && registered.result.defaultCwd).toBe(repo);
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([repo]);

    const again = await registerLocalProject(codebases, { path: join(repo, 'pkg') });
    expect(again.status === 'registered' && again.result.alreadyExisted).toBe(true);
    expect(await codebases.listCodebaseClaims()).toHaveLength(1);
  });

  test('a subdirectory registered before keeps its row when registered again', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    const pkg = join(repo, 'pkg');
    const existing = await codebases.createCodebase({
      name: 'pkg',
      default_cwd: pkg,
      kind: 'repo',
    });
    const again = await registerLocalProject(codebases, { path: pkg });
    expect(again.status === 'registered' && again.result).toMatchObject({
      codebaseId: existing.id,
      alreadyExisted: true,
    });
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([pkg]);
  });

  test('the root or another directory of that checkout answers with the old subdirectory row', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    await mkdir(join(repo, 'docs'));
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git']);
    const existing = await codebases.createCodebase({
      name: 'acme/app',
      repository_url: 'https://github.com/acme/app',
      default_cwd: join(repo, 'pkg'),
      kind: 'repo',
    });
    for (const path of [repo, join(repo, 'docs')]) {
      const again = await registerLocalProject(codebases, { path });
      expect(again.status === 'registered' && again.result).toMatchObject({
        codebaseId: existing.id,
        alreadyExisted: true,
      });
    }
    expect(await codebases.listCodebaseClaims()).toHaveLength(1);
  });

  test('a local url registers the root as before, beside an old subdirectory row', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    const legacy = await codebases.createCodebase({
      name: 'pkg',
      default_cwd: join(repo, 'pkg'),
      kind: 'repo',
    });
    // Only an explicit local-path registration answers with the old row.
    const cloned = await cloneRepository(codebases, repo);
    expect(cloned).toMatchObject({ alreadyExisted: false, defaultCwd: repo });
    expect(cloned.codebaseId).not.toBe(legacy.id);
  });

  test('a root with two old subdirectory rows is refused as ambiguous', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    await mkdir(join(repo, 'docs'));
    for (const dir of ['pkg', 'docs'])
      await codebases.createCodebase({ name: dir, default_cwd: join(repo, dir), kind: 'repo' });
    await expect(registerLocalProject(codebases, { path: repo })).rejects.toThrow(
      'registered as several projects'
    );
    expect(await codebases.listCodebaseClaims()).toHaveLength(2);
  });

  test('an exact registration answers unchanged even when its checkout is unavailable', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    const first = await registerLocalProject(codebases, { path: repo });
    await rename(join(repo, '.git'), join(root, 'git-aside'));
    const again = await registerLocalProject(codebases, { path: repo });
    expect(again.status === 'registered' && again.result).toMatchObject({
      codebaseId: first.status === 'registered' ? first.result.codebaseId : '',
      alreadyExisted: true,
    });
    // A request that would change it is still refused.
    await expect(registerLocalProject(codebases, { path: repo, folder: true })).rejects.toThrow(
      'already registered as a repo'
    );
    await expect(
      registerLocalProject(codebases, { path: repo, baseBranch: 'dev' })
    ).rejects.toThrow('applies only to initial registration');
  });

  test('a subdirectory of a folder project is not answered with the folder as a repository', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    await registerLocalProject(codebases, { path: repo, folder: true });
    await expect(registerLocalProject(codebases, { path: join(repo, 'pkg') })).rejects.toThrow(
      'already registered as a folder project'
    );
    const own = await registerLocalProject(codebases, { path: join(repo, 'pkg'), folder: true });
    expect(own.status === 'registered' && own.result.defaultCwd).toBe(join(repo, 'pkg'));
  });
});

describe('registerLocalProject from linked worktrees', () => {
  const remote = 'https://github.com/repro/origin.git';

  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-C', cwd, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
  }

  /** A primary checkout with a remote and two linked worktrees beside it. */
  async function worktrees(root: string): Promise<{ repo: string; wt1: string; wt2: string }> {
    const repo = await repository(join(root, 'repo'));
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'commit', '--allow-empty', '-qm', 'Initial');
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repo, 'worktree', 'add', '-q', wt1);
    git(repo, 'worktree', 'add', '-q', wt2);
    return { repo, wt1, wt2 };
  }

  async function codebaseId(
    codebases: Awaited<ReturnType<typeof store>>,
    path: string
  ): Promise<string> {
    const result = await registerLocalProject(codebases, { path });
    if (result.status !== 'registered') throw new Error(`${path} was not registered`);
    return result.result.codebaseId;
  }

  test('a first run from one worktree is shared by its siblings, before and after it is removed', async () => {
    const { root, codebases } = await setup();
    const { repo, wt1, wt2 } = await worktrees(root);

    const first = await registerLocalProject(codebases, { path: wt1 });
    expect(first.status === 'registered' && first.result.defaultCwd).toBe(repo);
    const id = await codebaseId(codebases, wt1);
    expect(await codebaseId(codebases, wt2)).toBe(id);

    git(repo, 'worktree', 'remove', wt1);
    expect(await codebaseId(codebases, wt2)).toBe(id);
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([repo]);

    // A separate clone of the same remote has its own Git directory: still not this project.
    const clone = await repository(join(root, 'clone'));
    git(clone, 'remote', 'add', 'origin', remote);
    await expect(registerLocalProject(codebases, { path: clone })).rejects.toThrow(
      'a different clone of the same remote'
    );
  });

  test('a row an older version stored at a worktree serves its siblings while it exists', async () => {
    const { root, codebases } = await setup();
    const { repo, wt1, wt2 } = await worktrees(root);
    const old = await codebases.createCodebase({
      name: 'repro/origin',
      repository_url: remote,
      default_cwd: wt1,
      kind: 'repo',
    });

    expect(await codebaseId(codebases, wt2)).toBe(old.id);

    // Once it is gone the row is left as stored, and the refusal names the primary checkout.
    git(repo, 'worktree', 'remove', wt1);
    const refusal = registerLocalProject(codebases, { path: wt2 });
    await expectRemovedRowRefusal(refusal, 'repro/origin', repo);
    await expect(refusal).rejects.not.toThrow(wt2);
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([wt1]);
  });
  test('a worktree of a separate clone of the same remote is refused beside a live worktree row', async () => {
    const { root, codebases } = await setup();
    const { wt1 } = await worktrees(root);
    await codebases.createCodebase({
      name: 'repro/origin',
      repository_url: remote,
      default_cwd: wt1,
      kind: 'repo',
    });
    // Its own Git directory, so the shared-Git-directory step must not match it.
    const other = await repository(join(root, 'other'));
    git(other, 'remote', 'add', 'origin', remote);
    git(other, 'commit', '--allow-empty', '-qm', 'Initial');
    const otherWorktree = join(root, 'other-wt');
    git(other, 'worktree', 'add', '-q', otherWorktree);

    await expect(registerLocalProject(codebases, { path: otherWorktree })).rejects.toBeInstanceOf(
      ProjectRegistrationError
    );
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([wt1]);
  });

  test("registration from a worktree, and its preview, read the primary checkout's settings", async () => {
    const { root, codebases } = await setup();
    const bare = join(root, 'second.git');
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
    const repo = await repository(join(root, 'repo'));
    git(repo, 'remote', 'add', 'first', 'https://github.com/repro/first.git');
    git(repo, 'remote', 'add', 'second', bare);
    git(repo, 'commit', '--allow-empty', '-qm', 'Initial');
    git(repo, 'push', '-q', 'second', 'HEAD:main');
    const wt1 = join(root, 'wt1');
    git(repo, 'worktree', 'add', '-q', wt1);
    // Set at the primary only: the checkout the project is registered as.
    await mkdir(join(repo, '.archon'));
    await writeFile(join(repo, '.archon', 'config.yaml'), 'worktree:\n  remote: second\n');

    expect(await inspectLocalProject(codebases, wt1)).toEqual({
      kind: 'repo',
      defaultBranch: 'main',
      reason: null,
    });
    const registered = await registerLocalProject(codebases, { path: wt1, baseBranch: 'main' });
    expect(registered.status === 'registered' && registered.result).toMatchObject({
      defaultCwd: repo,
      repositoryUrl: expect.stringContaining('second.git'),
      defaultBranch: 'main',
    });

    // The remote is owned, so a separate clone of it is still told apart.
    const clone = join(root, 'clone');
    execFileSync('git', ['clone', '-q', bare, clone]);
    await expect(registerLocalProject(codebases, { path: clone })).rejects.toBeInstanceOf(
      ProjectRegistrationError
    );
  });

  test('a relative local remote is read from the primary, so a deeper sibling is accepted', async () => {
    const { root, codebases } = await setup();
    execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
    const repo = await repository(join(root, 'repo'));
    git(repo, 'remote', 'add', 'origin', '../origin.git');
    git(repo, 'commit', '--allow-empty', '-qm', 'Initial');
    // Deeper than the primary, so `../origin.git` names another path from here.
    const wt1 = join(root, 'tasks', 'wt1');
    const wt2 = join(root, 'tasks', 'wt2');
    git(repo, 'worktree', 'add', '-q', wt1);
    git(repo, 'worktree', 'add', '-q', wt2);

    const id = await codebaseId(codebases, wt1);
    expect(await codebaseId(codebases, wt2)).toBe(id);
  });

  test('a removed worktree row owning one of several unselected remotes names the primary', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    git(repo, 'remote', 'add', 'first', 'https://github.com/repro/first.git');
    git(repo, 'remote', 'add', 'second', remote);
    git(repo, 'commit', '--allow-empty', '-qm', 'Initial');
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repo, 'worktree', 'add', '-q', wt1);
    git(repo, 'worktree', 'add', '-q', wt2);
    await codebases.createCodebase({
      name: 'repro/origin',
      repository_url: remote,
      default_cwd: wt1,
      kind: 'repo',
    });
    git(repo, 'worktree', 'remove', wt1);

    await expectRemovedRowRefusal(
      registerLocalProject(codebases, { path: wt2 }),
      'repro/origin',
      repo
    );
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([wt1]);
  });

  /** A primary on `origin` with a sibling worktree that selected `fork`, as wt1. */
  async function forkWorktrees(root: string): Promise<{ repo: string; wt1: string; wt2: string }> {
    const { repo, wt1, wt2 } = await worktrees(root);
    git(repo, 'remote', 'add', 'fork', fork);
    await mkdir(join(wt1, '.archon'));
    await writeFile(join(wt1, '.archon', 'config.yaml'), 'worktree:\n  remote: fork\n');
    return { repo, wt1, wt2 };
  }
  const fork = 'https://github.com/repro/fork.git';

  for (const [removal, remove] of [
    [
      'git worktree remove',
      (repo: string, wt: string) => git(repo, 'worktree', 'remove', '--force', wt),
    ],
    ['rm -rf without a prune', (_repo: string, wt: string) => rmSync(wt, { recursive: true })],
  ] as const) {
    test(`a removed worktree row on another remote than the primary names the primary (${removal})`, async () => {
      const { root, codebases } = await setup();
      const { repo, wt1, wt2 } = await forkWorktrees(root);
      const legacy = await codebases.createCodebase({
        name: 'repro/fork',
        repository_url: fork,
        default_cwd: wt1,
        kind: 'repo',
      });
      remove(repo, wt1);

      await expectRemovedRowRefusal(
        registerLocalProject(codebases, { path: wt2 }),
        'repro/fork',
        repo
      );
      expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([wt1]);

      // The way out the file store has, which offers neither slash command: restore the checkout.
      git(repo, 'worktree', 'prune');
      git(repo, 'worktree', 'add', '-q', wt1, 'wt1');
      expect(await codebaseId(codebases, wt2)).toBe(legacy.id);
    });
  }

  test('a clone owning only an unselected remote refuses while it cannot be found, and registers separately once found', async () => {
    const { root, codebases } = await setup();
    const { repo } = await forkWorktrees(root);
    const volume = join(root, 'volume');
    const clone = await repository(join(volume, 'fork-clone'));
    git(clone, 'remote', 'add', 'origin', fork);
    await codebaseId(codebases, clone);

    // Its volume unmounted, the mount point left behind empty.
    await rename(volume, join(root, 'offline'));
    await mkdir(volume);
    const refusal = registerLocalProject(codebases, { path: repo });
    await expect(refusal).rejects.toThrow('mount it and retry');
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([clone]);

    await rm(volume, { recursive: true });
    await rename(join(root, 'offline'), volume);
    const registered = await registerLocalProject(codebases, { path: repo });
    expect(registered.status === 'registered' && registered.result).toMatchObject({
      alreadyExisted: false,
      defaultCwd: repo,
    });
  });
});

/** The refusal for a row whose checkout cannot be found: every way out, and no live-clone story. */
async function expectRemovedRowRefusal(
  refusal: Promise<unknown>,
  name: string,
  primary: string
): Promise<void> {
  const error = await refusal.then(
    () => {
      throw new Error('registration was not refused');
    },
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(ProjectRegistrationError);
  const message = (error as Error).message;
  // The move names the checkout that repairs the row; the removal command, pasted as shown,
  // parses to the project it removes.
  expect(message).toContain(moveProjectRemedy(name, primary));
  const commands = message
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('/'))
    .map(parseSlashCommand);
  expect(commands).toEqual([{ command: 'remove-project', args: [name] }]);
  expect(message).toContain('restore a checkout of that project');
  expect(message).toContain('cannot be found');
  expect(message).toContain('mount it and retry');
  expect(message).not.toContain('a different clone');
  expect(message).not.toContain('git worktree add');
}

describe('a remote written with an address the forge declares as an alias', () => {
  const canonical = 'https://github.com/acme/widgets.git';
  const alternate = 'ssh://git@ssh.github.com:443/acme/widgets.git';

  async function clone(path: string, remoteUrl: string): Promise<string> {
    await repository(path);
    execFileSync('git', ['-C', path, 'remote', 'add', 'origin', remoteUrl]);
    return path;
  }

  test.each([
    [alternate, canonical],
    [canonical, alternate],
  ])('registered from %s, a clone of %s is refused as a second clone', async (first, second) => {
    const { root, codebases } = await setup();
    setRemoteAliasSource(async () => ({ 'ssh.github.com:443': 'github.com' }));
    const registered = await clone(join(root, 'first'), first);
    await registerLocalProject(codebases, { path: registered });

    const refusal = registerLocalProject(codebases, {
      path: await clone(join(root, 'second'), second),
    });
    await expect(refusal).rejects.toThrow('a different clone of the same remote');
    expect((await codebases.listCodebaseClaims()).map(row => row.default_cwd)).toEqual([
      registered,
    ]);

    // A port no plugin declares is another server.
    const undeclared = await clone(join(root, 'third'), alternate.replace(':443', ':2222'));
    expect((await registerLocalProject(codebases, { path: undeclared })).status).toBe('registered');
    expect(await codebases.listCodebaseClaims()).toHaveLength(2);
  });

  test('forge plugins that cannot be read refuse a repository, and not a folder', async () => {
    const { root, codebases } = await setup();
    setRemoteAliasSource(async () => {
      throw new Error('duplicate host github.com');
    });
    const repo = await clone(join(root, 'repo'), canonical);
    await expect(registerLocalProject(codebases, { path: repo })).rejects.toThrow(
      /the forge plugins could not be read: duplicate host github\.com/
    );
    expect(await codebases.listCodebaseClaims()).toEqual([]);

    const notes = join(root, 'notes');
    await mkdir(notes);
    const folder = await registerLocalProject(codebases, { path: notes, folder: true });
    expect(folder.status).toBe('registered');
  });
});
