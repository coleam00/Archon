// @archon-test-windows
/** Branch names and worktree paths the provider derives from a request and repo config. */
import { TEST_ARCHON_HOME } from './worktree-test-fixture';
import { describe, test, expect } from 'bun:test';
import { join, resolve } from 'node:path';
import * as git from '@archon/git';
import type { IsolationRequest } from '../types';
import { WorktreeProvider } from './worktree';
import { generatedTaskBranch, isGeneratedTaskBranch } from './worktree/branches';

const provider = new WorktreeProvider();
const base = {
  codebaseId: 'cb-123',
  project: { name: 'repo', storage_key: null, repository_url: null },
  canonicalRepoPath: git.toRepoPath('/workspace/repo'),
};
const task = (canonicalRepoPath: string): IsolationRequest => ({
  ...base,
  canonicalRepoPath: git.toRepoPath(canonicalRepoPath),
  identifier: '42',
});

describe('generateBranchName', () => {
  test.each<[string, IsolationRequest, string]>([
    [
      'a slug of the task identifier',
      { ...base, identifier: 'Add Dark Mode!!!' },
      'archon/task-add-dark-mode',
    ],
    [
      'an explicit task branch verbatim',
      {
        ...base,
        identifier: 'archon/task-fix-2926',
        taskBranch: { kind: 'new', branch: git.toBranchName('archon/task-fix-2926') },
      },
      'archon/task-fix-2926',
    ],
  ])('generates %s', (_label, input, expected) => {
    expect(provider.generateBranchName(input)).toBe(expected);
  });

  test('long task identifiers retain their distinct identities in branches and paths', () => {
    const prefix = 'a'.repeat(50);
    expect(generatedTaskBranch(prefix)).toBe(`archon/task-${prefix}`);
    const identifiers = [`${prefix}-1000`, `${prefix}-2000`, `${prefix}-other-1000`];
    const branches = identifiers.map(generatedTaskBranch);
    expect(new Set(branches).size).toBe(identifiers.length);
    const paths = identifiers.map(identifier => {
      const request: IsolationRequest = { ...base, identifier };
      const branch = provider.generateBranchName(request);
      expect(branch).toBe(generatedTaskBranch(identifier));
      expect(branch.length).toBeLessThanOrEqual('archon/task-'.length + 50);
      expect(
        isGeneratedTaskBranch({
          workflow_type: 'task',
          workflow_id: identifier,
          branch_name: branch,
        })
      ).toBe(true);
      return provider.getWorktreePath(request, branch);
    });
    expect(new Set(paths).size).toBe(identifiers.length);
  });

  test('recognizes persisted truncated task branches without claiming named branches', () => {
    const identifier = `${'a'.repeat(50)}-1000`;
    expect(
      isGeneratedTaskBranch({
        workflow_type: 'task',
        workflow_id: identifier,
        branch_name: `archon/task-${'a'.repeat(50)}`,
      })
    ).toBe(true);
    for (const branch of [identifier, generatedTaskBranch(identifier)]) {
      expect(
        isGeneratedTaskBranch({ workflow_type: 'task', workflow_id: branch, branch_name: branch })
      ).toBe(false);
    }
  });
});

describe('getWorktreePath', () => {
  const pathFor = (input: IsolationRequest): string =>
    provider.getWorktreePath(input, provider.generateBranchName(input));
  const localPath = (repo: string, branch: string): string =>
    join(TEST_ARCHON_HOME, 'workspaces', '_local', repo, 'worktrees', branch);

  test('resolves a repo outside the workspaces tree to _local/<basename>', () => {
    expect(pathFor(task('/home/dev/projects/repo'))).toBe(localPath('repo', 'archon/task-42'));
    // A single-segment path resolves the same way.
    expect(pathFor(task('/repo'))).toBe(localPath('repo', 'archon/task-42'));
  });

  test.each([
    ['Windows-style', '\\owner\\repo'],
    ['mixed', '/owner\\repo'],
  ])('yields owner/repo for %s separators under workspaces/', (_label, suffix) => {
    const path = pathFor(task(`${join(TEST_ARCHON_HOME, 'workspaces')}${suffix}`));
    expect(path).toContain('owner');
    expect(path).toContain('repo');
    expect(path).toContain('task-42');
  });
});

describe('worktree.path repo-local override', () => {
  const baseRequest: IsolationRequest = {
    codebaseId: 'cb-local-1',
    project: { name: 'owner/myapp', storage_key: null, repository_url: null },
    canonicalRepoPath: git.toRepoPath('/Users/dev/Projects/myapp'),
    identifier: 'add-feature',
  };
  const branch = provider.generateBranchName(baseRequest);
  const defaultPath = join(TEST_ARCHON_HOME, 'workspaces', 'owner', 'myapp', 'worktrees', branch);

  test('uses <repoRoot>/<path>/<branch> when worktree.path is set', () => {
    expect(provider.getWorktreePath(baseRequest, branch, { path: '.worktrees' })).toBe(
      join('/Users/dev/Projects/myapp', '.worktrees', branch)
    );
    expect(provider.getWorktreePath(baseRequest, branch, { path: '.archon/worktrees' })).toBe(
      join('/Users/dev/Projects/myapp', '.archon/worktrees', branch)
    );
  });

  test('an absent path keeps the workspace-scoped default', () => {
    for (const config of [undefined, null, {}]) {
      expect(provider.getWorktreePath(baseRequest, branch, config)).toBe(defaultPath);
    }
    expect(provider.getWorktreePath(baseRequest, branch)).toBe(defaultPath);
  });

  test('override wins even when repo lives under ~/.archon/workspaces/', () => {
    const managed: IsolationRequest = {
      codebaseId: 'cb-local-2',
      project: { name: 'owner/repo', storage_key: null, repository_url: null },
      canonicalRepoPath: git.toRepoPath(join(TEST_ARCHON_HOME, 'workspaces', 'owner', 'repo')),
      identifier: 'my-task',
    };
    const managedBranch = provider.generateBranchName(managed);
    expect(provider.getWorktreePath(managed, managedBranch, { path: 'worktrees-local' })).toBe(
      join(TEST_ARCHON_HOME, 'workspaces', 'owner', 'repo', 'worktrees-local', managedBranch)
    );
  });

  test('rejects an absolute worktree.path with a clear error', () => {
    const absolute = (): string =>
      provider.getWorktreePath(baseRequest, branch, { path: '/tmp/worktrees' });
    expect(absolute).toThrow(/must be relative to the repo root/);
    expect(absolute).toThrow(/omit worktree.path/);
  });

  test.each(['../worktrees', '..', 'nested/../../escape'])(
    'rejects %s for escaping the repo root',
    path => {
      expect(() => provider.getWorktreePath(baseRequest, branch, { path })).toThrow(
        /must stay within the repo/
      );
    }
  );

  // A drive-relative path such as `Z:worktrees` is not absolute on Windows and has
  // no `..` segment, so only the resolved containment check sees it leave the repo.
  // On POSIX the same string is an ordinary directory name inside the repo.
  test('a drive-relative worktree.path on another drive resolves outside the repo on Windows', () => {
    const repoDrive = resolve('/').slice(0, 1).toUpperCase();
    const otherDrive = repoDrive === 'Z' ? 'Y' : 'Z';
    const config = { path: `${otherDrive}:worktrees` };
    if (process.platform === 'win32') {
      expect(() => provider.getWorktreePath(baseRequest, branch, config)).toThrow(
        /resolves outside the repo root/
      );
    } else {
      expect(provider.getWorktreePath(baseRequest, branch, config)).toBe(
        join('/Users/dev/Projects/myapp', `${otherDrive}:worktrees`, branch)
      );
    }
  });
});
