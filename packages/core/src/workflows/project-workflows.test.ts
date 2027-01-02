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
