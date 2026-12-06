// @archon-test-isolated
/**
 * Registering a local path: one rule on every surface, proved with real git
 * checkouts and the file store.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '../workflows/file-host';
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
});
