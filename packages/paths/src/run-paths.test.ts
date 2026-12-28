import { describe, test, expect, beforeEach } from 'bun:test';
import { homedir } from 'os';
import { join, resolve, sep } from 'path';

// Resolved like getArchonHome resolves it, so the expectations hold on Windows too.
const CUSTOM_HOME = resolve('/custom/archon');
import { createHash } from 'node:crypto';
import { getProjectRoot, getProjectStoragePaths, getStoragePathsForRoot } from './project-paths';
import {
  getScopeArtifactsPath,
  resolveRunStorageRoot,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
} from './run-paths';
import { usePathEnvSnapshot } from './test-utils';

const cwdDigest = (cwd: string): string => createHash('sha256').update(resolve(cwd)).digest('hex');

describe('run-paths', () => {
  usePathEnvSnapshot();

  describe('resolveRunStorageRoot', () => {
    beforeEach(() => {
      delete process.env.WORKSPACE_PATH;
      delete process.env.ARCHON_DOCKER;
      process.env.ARCHON_HOME = CUSTOM_HOME;
    });

    test('keeps a trusted persisted root when the codebase was renamed', () => {
      const root = join(CUSTOM_HOME, 'workspaces', 'acme', 'original');
      expect(
        resolveRunStorageRoot(
          { output_root: root },
          { kind: 'repo', name: 'acme/renamed', default_cwd: '/repos/renamed', storage_key: null }
        )
      ).toBe(root);
    });

    test('re-derives an out-of-tree persisted root under the current home', () => {
      expect(
        resolveRunStorageRoot(
          { output_root: '/previous/archon/home/workspaces/_local/workspace' },
          { kind: 'repo', name: 'workspace', default_cwd: '/home/u/workspace', storage_key: null }
        )
      ).toBe(join(CUSTOM_HOME, 'workspaces', '_local', 'workspace'));
    });

    test("derives nothing from a row stored as `.`, which would name this process's directory", () => {
      const dot = { kind: 'repo', name: 'dot', default_cwd: '.', storage_key: null };
      expect(resolveRunStorageRoot({}, dot)).toBeNull();
      const root = join(CUSTOM_HOME, 'workspaces', 'acme', 'dot');
      expect(resolveRunStorageRoot({ output_root: root }, dot)).toBe(root);
    });

    test('rejects an untrusted root when no codebase can re-derive it', () => {
      expect(resolveRunStorageRoot({ output_root: '/etc' }, null)).toBeNull();
    });
  });

  describe('getRunArtifactsDirForRoot', () => {
    beforeEach(() => {
      delete process.env.WORKSPACE_PATH;
      delete process.env.ARCHON_DOCKER;
      process.env.ARCHON_HOME = CUSTOM_HOME;
    });

    test('composes artifacts/runs/<id> under a project root', () => {
      expect(getRunArtifactsDirForRoot(getProjectRoot('acme', 'widget'), 'run-1')).toBe(
        join(CUSTOM_HOME, 'workspaces', 'acme', 'widget', 'artifacts', 'runs', 'run-1')
      );
    });

    test('resolves a cwd key under @cwd, separated by run id', () => {
      const root = getProjectStoragePaths({ kind: 'cwd', cwd: '/home/u/scratch' }).root;
      expect(getRunArtifactsDirForRoot(root, 'run-1')).toBe(
        join(
          CUSTOM_HOME,
          'workspaces',
          '@cwd',
          `scratch-${cwdDigest('/home/u/scratch')}`,
          'artifacts',
          'runs',
          'run-1'
        )
      );
    });
  });

  describe('getRunLogPathForRoot', () => {
    beforeEach(() => {
      delete process.env.WORKSPACE_PATH;
      delete process.env.ARCHON_DOCKER;
      process.env.ARCHON_HOME = CUSTOM_HOME;
    });

    test('composes a transcript path from a persisted project root', () => {
      const root = join(CUSTOM_HOME, 'workspaces', 'acme', 'widget');
      expect(getRunLogPathForRoot(root, 'run-1')).toBe(join(root, 'logs', 'run-1.jsonl'));
    });
  });

  describe('getRunWorkflowSourceDirForRoot', () => {
    beforeEach(() => {
      delete process.env.WORKSPACE_PATH;
      delete process.env.ARCHON_DOCKER;
      process.env.ARCHON_HOME = CUSTOM_HOME;
    });

    test('composes a run source path beside, not inside, the run artifacts', () => {
      const root = join(CUSTOM_HOME, 'workspaces', 'acme', 'widget');
      const source = getRunWorkflowSourceDirForRoot(root, 'run-1');
      expect(source).toBe(join(root, 'workflow-source', 'runs', 'run-1'));
      // The failure this guards: a capture placed under `$ARTIFACTS_DIR` is handed to
      // every node by path and listed as the run's output.
      expect(source.startsWith(getRunArtifactsDirForRoot(root, 'run-1') + sep)).toBe(false);
      expect(getStoragePathsForRoot(root).workflowSourceRoot).toBe(join(root, 'workflow-source'));
    });
  });

  describe('getScopeArtifactsPath', () => {
    test('returns scopes/<workflow>/<scope>/ under the given artifacts root', () => {
      expect(getScopeArtifactsPath('/root/artifacts', 'feature-dev', 'conv-uuid-1')).toBe(
        join('/root/artifacts', 'scopes', 'feature-dev', 'conv-uuid-1')
      );
    });

    test('sanitizes workflow name and scope key segments', () => {
      expect(getScopeArtifactsPath('/root/artifacts', 'wf/../evil', 'a b#c')).toBe(
        join('/root/artifacts', 'scopes', 'wf____evil', 'a_b_c')
      );
    });

    test('composes with run-artifact roots (sibling of runs/)', () => {
      delete process.env.WORKSPACE_PATH;
      delete process.env.ARCHON_HOME;
      delete process.env.ARCHON_DOCKER;
      const root = getStoragePathsForRoot(getProjectRoot('acme', 'widget')).artifactsRoot;
      expect(getScopeArtifactsPath(root, 'wf', 'scope')).toBe(
        join(
          homedir(),
          '.archon',
          'workspaces',
          'acme',
          'widget',
          'artifacts',
          'scopes',
          'wf',
          'scope'
        )
      );
    });
  });
});
