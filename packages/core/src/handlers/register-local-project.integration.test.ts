// @archon-test-isolated
/**
 * Registering a local path: one rule on every surface, proved with real git
 * checkouts and the file store.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '../workflows/file-host';
import { cloneRepository } from './clone';
import { registerLocalProject } from './register-local-project';

const trackTempRoot = trackTempRoots();
const initialArchonHome = process.env.ARCHON_HOME;
afterEach(() => {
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
    expect(await codebases.listCodebases()).toEqual([]);

    const chosen = await registerLocalProject(codebases, { path: notes, folder: true });
    expect(chosen.status === 'registered' && chosen.result.defaultCwd).toBe(notes);
    expect((await codebases.listCodebases()).map(row => row.kind)).toEqual(['folder']);
  });

  test('registers a repository subdirectory at the repository root', async () => {
    const { root, codebases } = await setup();
    const repo = await repository(join(root, 'repo'));
    const registered = await registerLocalProject(codebases, { path: join(repo, 'pkg') });
    expect(registered.status === 'registered' && registered.result.defaultCwd).toBe(repo);
    expect((await codebases.listCodebases()).map(row => row.default_cwd)).toEqual([repo]);

    const again = await registerLocalProject(codebases, { path: join(repo, 'pkg') });
    expect(again.status === 'registered' && again.result.alreadyExisted).toBe(true);
    expect(await codebases.listCodebases()).toHaveLength(1);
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
    expect((await codebases.listCodebases()).map(row => row.default_cwd)).toEqual([pkg]);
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
    expect(await codebases.listCodebases()).toHaveLength(1);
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
    expect(await codebases.listCodebases()).toHaveLength(2);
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
