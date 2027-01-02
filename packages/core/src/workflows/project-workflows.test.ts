import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { loadRepoConfig } from '../config/config-loader';
import type { DefinitionsProject } from './definition-source';
import { type ProjectWorkflows, readProjectWorkflows } from './project-workflows';

const track = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const file = (name: string): string => `.archon/workflows/${name}.yaml`;
/** A workflow whose description says which copy of it was read. */
const workflow = (name: string, copy: string, more = ''): string =>
  `name: ${name}\ndescription: ${copy}\n${more}nodes:\n  - id: run\n    bash: "true"\n`;
const IN_PLACE = 'worktree: {enabled: false}\n';

function commitAll(repo: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'change');
}

/**
 * A project whose bundled workflows are off. Its base branch holds `demo`, `pinned` and `gone`.
 * The checkout's own branch changes the first two, removes the third and adds `only`.
 */
function buildProject(): { checkout: string; upstream: string } {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-project-workflows-'))));
  const remote = join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '--initial-branch=dev', remote);
  const clone = (name: string): string => {
    const path = join(root, name);
    git(root, 'clone', '-q', remote, path);
    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    return path;
  };
  const upstream = clone('upstream');
  write(upstream, '.archon/config.yaml', 'defaults: {loadDefaultWorkflows: false}\n');
  write(upstream, file('demo'), workflow('demo', 'base'));
  write(upstream, file('pinned'), workflow('pinned', 'base', IN_PLACE));
  write(upstream, file('gone'), workflow('gone', 'base'));
  commitAll(upstream);
  git(upstream, 'push', '-q', 'origin', 'HEAD:dev');
  const checkout = clone('checkout');
  git(checkout, 'checkout', '-qb', 'mine');
  write(checkout, file('demo'), workflow('demo', 'branch'));
  write(checkout, file('pinned'), workflow('pinned', 'branch', IN_PLACE));
  write(checkout, file('only'), workflow('only', 'branch'));
  rmSync(join(checkout, file('gone')));
  commitAll(checkout);
  return { checkout, upstream };
}

describe('readProjectWorkflows', () => {
  let checkout: string;
  let upstream: string;
  let fetched: string;
  const read = (viewed?: string): Promise<ProjectWorkflows> => {
    const project: DefinitionsProject = {
      id: 'project',
      kind: 'repo',
      name: 'project',
      default_cwd: checkout,
      default_branch: 'dev',
      repository_url: null,
      storage_key: null,
    };
    return readProjectWorkflows(project, loadRepoConfig, viewed);
  };
  const copies = ({ workflows }: ProjectWorkflows): Record<string, string> =>
    Object.fromEntries(workflows.map(({ workflow: w }) => [w.name, w.description]));

  const landLater = (): void => {
    write(upstream, file('later'), workflow('later', 'base'));
    commitAll(upstream);
    git(upstream, 'push', '-q', 'origin', 'HEAD:dev');
  };

  beforeEach(() => {
    ({ checkout, upstream } = buildProject());
    fetched = git(checkout, 'rev-parse', 'origin/dev');
  });

  test('lists what a start reads from the base as last fetched, and names the rest apart', async () => {
    // Landed after the clone: a list that fetched would show it.
    landLater();

    const listed = await read();
    expect(copies(listed)).toEqual({ demo: 'base', gone: 'base', pinned: 'branch' });
    expect(listed.notStartable).toEqual([
      { name: 'only', reason: 'branch_only', message: expect.any(String) },
    ]);
    expect(listed.definitions).toEqual({
      checkout,
      base: 'origin/dev',
      remote: 'origin',
      commit: fetched,
      uncommitted: [],
      fetchedAt: expect.any(String),
    });
  });

  test('an uncommitted workflow is listed, and one only another worktree holds is not', async () => {
    const worktree = join(dirname(checkout), 'worktree');
    git(checkout, 'worktree', 'add', '-q', '-b', 'side', worktree, 'origin/dev');
    write(worktree, file('aside'), workflow('aside', 'worktree'));
    write(checkout, file('draft'), workflow('draft', 'uncommitted'));

    const listed = await read(worktree);
    expect(copies(listed)).toMatchObject({ demo: 'base', draft: 'uncommitted' });
    expect(listed.notStartable.map(({ name, reason }) => [name, reason])).toEqual([
      ['only', 'branch_only'],
      ['aside', 'branch_only'],
    ]);
  });

  test('a file that does not load and no start sees is named with its error, and hides no workflow of the base', async () => {
    const broken = (name: string): string =>
      workflow(name, 'broken', '').replace('id: run\n', 'id: run\n    depends_on: [absent]\n');
    // Not YAML, so its error has only the file's name. The base has this file.
    write(upstream, file('named-otherwise'), workflow('startable', 'base'));
    commitAll(upstream);
    git(upstream, 'push', '-q', 'origin', 'HEAD:dev');
    git(checkout, 'fetch', '-q');
    write(checkout, file('named-otherwise'), 'name: [');
    write(checkout, file('demo'), broken('demo'));
    write(checkout, file('mistake'), broken('mistake'));
    commitAll(checkout);
    const worktree = join(dirname(checkout), 'worktree');
    git(checkout, 'worktree', 'add', '-q', '-b', 'side', worktree, 'origin/dev');
    write(worktree, file('aside'), broken('aside'));

    const listed = await read(worktree);
    expect(copies(listed)).toMatchObject({ demo: 'base', startable: 'base' });
    expect(listed.errors).toEqual([]);
    const unloadable = {
      reason: 'branch_only' as const,
      message: expect.stringContaining('absent'),
    };
    expect(listed.notStartable).toEqual([
      { name: 'only', reason: 'branch_only', message: expect.any(String) },
      { name: 'mistake', ...unloadable },
      { name: 'aside', ...unloadable },
    ]);
  });

  test('a file that does not load is named also when its name or file name is taken', async () => {
    write(upstream, file('sub/twin'), workflow('twin', 'base'));
    commitAll(upstream);
    git(upstream, 'push', '-q', 'origin', 'HEAD:dev');
    git(checkout, 'fetch', '-q');
    // A copy of `demo` that keeps its name, and a file that shares its own with one of the base.
    write(checkout, file('demo2'), workflow('demo', 'copy'));
    write(checkout, file('other/twin'), 'name: twin2\ndescription: d\nnodes: 3\n');
    // Both names are those of the base's `sub/twin.yaml`, as after moving it.
    write(checkout, file('twin'), 'name: twin\ndescription: d\nnodes: 3\n');
    commitAll(checkout);

    const listed = await read();
    expect(copies(listed)).toMatchObject({ demo: 'base', twin: 'base' });
    expect(listed.errors).toEqual([]);
    expect(listed.notStartable).toEqual([
      { name: 'only', reason: 'branch_only', message: expect.any(String) },
      { name: 'twin2', reason: 'branch_only', message: expect.stringContaining('nodes') },
      { name: 'twin.yaml', reason: 'branch_only', message: expect.stringContaining('nodes') },
      { name: 'demo2', reason: 'branch_only', message: expect.stringContaining("'demo'") },
    ]);
    const startable = Object.keys(copies(listed));
    expect(listed.notStartable.filter(({ name }) => startable.includes(name))).toEqual([]);
  });

  test('a bundled workflow the base switched off is on no branch, so it is not named', async () => {
    write(checkout, '.archon/config.yaml', 'docs: {path: docs}\n');
    commitAll(checkout);

    const listed = await read();
    expect(listed.workflows.filter(({ source }) => source === 'bundled')).toEqual([]);
    expect(listed.notStartable.map(({ name }) => name)).toEqual(['only']);
  });

  test('files that do not go together are said, with only what starts anyway listed', async () => {
    landLater();
    git(checkout, 'fetch', '-q', 'origin');
    write(checkout, file('later'), workflow('later', 'uncommitted'));

    const listed = await read();
    expect(copies(listed)).toEqual({ pinned: 'branch' });
    expect(listed.definitions).toMatchObject({
      base: 'origin/dev',
      commit: null,
      problem: expect.stringContaining(file('later')),
    });
    expect(listed.notStartable).toContainEqual({
      name: 'demo',
      reason: 'refused',
      message: expect.stringContaining(file('later')),
    });
  });
});
