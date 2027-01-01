import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { ConfiguredBaseBranchNotFoundError } from '@archon/git';
import type { Codebase } from '../schemas/codebase';
import { ProjectRegistrationError } from '../handlers/clone';
import { setProjectBaseBranch } from './project-base-branch';

// Setting a branch the project's reachable remote has, or lacks, is proved end to end on both
// stores in packages/cli/src/commands/project.test.ts.
describe('setProjectBaseBranch', () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-set-base-branch-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  // A checkout with no remote: its local branches decide. It has one branch, main.
  git('init', '-qb', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  // Two remotes, none named origin or selected: the branch may live on either, so nothing refuses.
  const ambiguous = mkdtempSync(join(tmpdir(), 'archon-set-base-branch-remotes-'));
  execFileSync('git', ['init', '-q', ambiguous]);
  for (const name of ['upstream', 'fork'])
    execFileSync('git', ['-C', ambiguous, 'remote', 'add', name, join(ambiguous, 'missing', name)]);
  const unreachable = mkdtempSync(join(tmpdir(), 'archon-set-base-branch-unreachable-'));
  execFileSync('git', ['init', '-q', unreachable]);
  const missing = join(unreachable, 'missing');
  execFileSync('git', ['-C', unreachable, 'remote', 'add', 'origin', missing]);
  afterAll(() => {
    removeTempTree(root);
    removeTempTree(unreachable);
    removeTempTree(ambiguous);
  });

  function store(row: Codebase) {
    const writes: unknown[] = [];
    return {
      writes,
      codebases: {
        updateCodebase: async (_target: unknown, data: Partial<Codebase>) => {
          writes.push(data);
          Object.assign(row, data);
        },
        getCodebase: async () => ({ ...row }),
      },
    };
  }

  function row(
    kind: Codebase['kind'],
    default_branch: string | null = 'main',
    default_cwd = root
  ): Codebase {
    return {
      id: 'cb-1',
      name: 'acme/widget',
      kind,
      default_cwd,
      storage_key: null,
      default_branch,
      repository_url: null,
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
  }

  test('with no remote, pins a local branch and null clears it', async () => {
    const project = row('repo', null);
    const { codebases } = store(project);
    const pinned = await setProjectBaseBranch(codebases, project, 'main');
    expect(pinned.codebase.default_branch).toBe('main');
    expect(pinned.unchecked).toBeUndefined();
    const cleared = await setProjectBaseBranch(codebases, project, null);
    expect(cleared.codebase.default_branch).toBeNull();
  });

  test('with no remote, refuses a branch the checkout lacks, writing nothing', async () => {
    const project = row('repo');
    const { codebases, writes } = store(project);
    const refused = setProjectBaseBranch(codebases, project, 'nobranch');
    await expect(refused).rejects.toBeInstanceOf(ConfiguredBaseBranchNotFoundError);
    await expect(refused).rejects.toMatchObject({ remote: null });
    expect(writes).toEqual([]);
  });

  test.each([
    ['several remotes and none selected', ambiguous, 'ambiguous_remote'],
    ['a remote that cannot be read', unreachable, 'remote_unavailable'],
  ] as const)('with %s, pins the branch and says it was not checked', async (_, path, kind) => {
    const project = row('repo', null, path);
    const { codebases } = store(project);
    const { codebase, unchecked } = await setProjectBaseBranch(codebases, project, 'nobranch');
    expect(codebase.default_branch).toBe('nobranch');
    expect(unchecked?.kind).toBe(kind);
  });

  test('refuses a folder project and an invalid branch name, writing nothing', async () => {
    for (const [project, branch] of [
      [row('folder', null), 'main'],
      [row('repo'), 'bad..name'],
    ] as const) {
      const { codebases, writes } = store(project);
      await expect(setProjectBaseBranch(codebases, project, branch)).rejects.toBeInstanceOf(
        ProjectRegistrationError
      );
      expect(writes).toEqual([]);
    }
  });
});
