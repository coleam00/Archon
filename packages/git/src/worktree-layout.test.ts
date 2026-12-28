import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { homedir } from 'os';
import { join, resolve } from 'path';

// Resolved like getArchonHome resolves it, so the expectations hold on Windows too.
const CUSTOM_HOME = resolve('/custom/archon');
import { saveEnvironment } from './test-fixtures/environment';
import { clearLogger, git, mockLogger, repo } from './test-fixtures/git-harness';

describe('git utilities', () => {
  beforeEach(clearLogger);
  let restoreEnvironment: () => void;
  beforeEach(() => {
    restoreEnvironment = saveEnvironment(
      'WORKTREE_BASE',
      'WORKSPACE_PATH',
      'HOME',
      'ARCHON_HOME',
      'ARCHON_DOCKER'
    );
    delete process.env.WORKTREE_BASE;
    delete process.env.WORKSPACE_PATH;
    delete process.env.ARCHON_HOME;
    delete process.env.ARCHON_DOCKER;
  });
  afterEach(() => restoreEnvironment());
  describe('getWorktreeBase', () => {
    // A row an older version registered under its directory's name.
    const legacy = { name: 'my-project', storage_key: null };

    test('returns workspace-scoped base for a local non-workspace repo (via path fallback)', () => {
      const result = git.getWorktreeBase(repo('/workspace/my-repo'), legacy);
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', '_local', 'my-repo', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('uses ARCHON_HOME for the workspace-scoped base (local non-Docker)', () => {
      process.env.ARCHON_HOME = CUSTOM_HOME;
      const result = git.getWorktreeBase(repo('/workspace/my-repo'), legacy);
      expect(result).toEqual({
        base: join(CUSTOM_HOME, 'workspaces', '_local', 'my-repo', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('uses the Docker archon home for the workspace-scoped base', () => {
      process.env.ARCHON_DOCKER = 'true';
      const result = git.getWorktreeBase(repo('/workspace/my-repo'), legacy);
      expect(result).toEqual({
        base: join('/', '.archon', 'workspaces', '_local', 'my-repo', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('returns workspace-scoped path when repo is already under workspaces/', () => {
      const workspacesPath = join(homedir(), '.archon', 'workspaces');
      const repoPath = join(workspacesPath, 'acme', 'widget', 'source');
      const result = git.getWorktreeBase(repo(repoPath), legacy);
      expect(result).toEqual({
        base: join(workspacesPath, 'acme', 'widget', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('does not read owner/repo from a sibling that only shares the workspaces prefix', () => {
      const lookalike = join(homedir(), '.archon', 'workspaces-old', 'acme', 'widget', 'source');
      const result = git.getWorktreeBase(repo(lookalike), legacy);
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', '_local', 'source', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('workspace-scoped path honors ARCHON_HOME override', () => {
      process.env.ARCHON_HOME = CUSTOM_HOME;
      const repoPath = join(CUSTOM_HOME, 'workspaces', 'acme', 'widget', 'source');
      const result = git.getWorktreeBase(repo(repoPath), legacy);
      expect(result).toEqual({
        base: join(CUSTOM_HOME, 'workspaces', 'acme', 'widget', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('uses an owner/repo name to resolve workspace-scoped path for a local repo', () => {
      const localRepoPath = '/Users/rasmus/Projects/sasha-demo';
      const result = git.getWorktreeBase(repo(localRepoPath), {
        name: 'Widinglabs/sasha-demo',
        storage_key: null,
      });
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', 'Widinglabs', 'sasha-demo', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('an owner/repo name takes priority over workspaces path detection', () => {
      const workspacesPath = join(homedir(), '.archon', 'workspaces');
      const repoPath = join(workspacesPath, 'old-owner', 'old-repo', 'source');
      const result = git.getWorktreeBase(repo(repoPath), {
        name: 'new-owner/new-repo',
        storage_key: null,
      });
      expect(result).toEqual({
        base: join(workspacesPath, 'new-owner', 'new-repo', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('a recorded storage identity decides over the name and the path', () => {
      const workspacesPath = join(homedir(), '.archon', 'workspaces');
      const repoPath = join(workspacesPath, 'other', 'place', 'source');
      for (const name of ['sasharec/sasha', 'plain']) {
        const project = { name, storage_key: 'Widinglabs/sasha-demo' };
        expect(git.getWorktreeBase(repo(repoPath), project).base).toBe(
          join(workspacesPath, 'Widinglabs', 'sasha-demo', 'worktrees')
        );
      }
    });

    test('a bare name falls back to _local/<basename> without a warning', () => {
      const result = git.getWorktreeBase(repo('/local/repo'), {
        name: 'invalid-no-slash',
        storage_key: null,
      });
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', '_local', 'repo', 'worktrees'),
        layout: 'workspace-scoped',
      });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('ignores an SSH-URL-shaped name (contains ":" / "@") and falls back to _local', () => {
      const result = git.getWorktreeBase(repo('/srv/projects/widget-app'), {
        name: 'git@git.example.net:acme/widget-app',
        storage_key: null,
      });
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', '_local', 'widget-app', 'worktrees'),
        layout: 'workspace-scoped',
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { codebaseName: 'git@git.example.net:acme/widget-app' },
        'worktree.invalid_codebase_name_format'
      );
      // Check only the path below homedir — on Windows the home directory
      // itself contains ":" in the drive letter (e.g. C:\Users\...).
      const relativeToHome = result.base.slice(homedir().length);
      expect(relativeToHome).not.toContain(':');
      expect(relativeToHome).not.toContain('@');
    });

    test('resolves single-segment checkout paths via _local fallback (no throw)', () => {
      const result = git.getWorktreeBase(repo('/workspace'), legacy);
      expect(result).toEqual({
        base: join(homedir(), '.archon', 'workspaces', '_local', 'workspace', 'worktrees'),
        layout: 'workspace-scoped',
      });
    });

    test('throws for a degenerate repo path with no usable basename', () => {
      expect(() => git.getWorktreeBase(repo('/'), legacy)).toThrow(
        'Cannot derive a project identity'
      );
    });

    test('repoLocal override wins over workspace-scoped default', () => {
      const repoPath = '/Users/rasmus/Projects/myapp';
      const result = git.getWorktreeBase(repo(repoPath), legacy, { repoLocal: '.worktrees' });
      expect(result).toEqual({
        base: join(repoPath, '.worktrees'),
        layout: 'repo-local',
      });
    });

    test('repoLocal override wins even for repos under workspaces/', () => {
      const workspacesPath = join(homedir(), '.archon', 'workspaces');
      const repoPath = join(workspacesPath, 'acme', 'widget', 'source');
      const result = git.getWorktreeBase(
        repo(repoPath),
        { name: 'acme/widget', storage_key: null },
        { repoLocal: '.wt' }
      );
      expect(result).toEqual({
        base: join(repoPath, '.wt'),
        layout: 'repo-local',
      });
    });
  });
});
