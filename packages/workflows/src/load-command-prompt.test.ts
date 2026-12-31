// @archon-test-isolated
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from 'fs';
import { symlink as fsSymlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as realPaths from '@archon/paths';

// Windows only permits symlink creation for an elevated process or with Developer
// Mode enabled, so the symlink case below is a capability question, not a platform
// question. Probe by attempting the real operation: `process.platform === 'win32'`
// would ALSO skip on the CI windows-latest runner, which CAN create symlinks and
// currently covers this test — a platform guard would silently drop that coverage.
const canSymlink = (() => {
  // Cleaned up with a non-recursive unlink on a single path: a module-scope probe runs
  // before any test, so it cannot use trackTempRoots (which registers an afterEach), and
  // a recursive rmSync is what the cleanup-drift guard exists to refuse.
  const link = join(tmpdir(), `archon-symlink-probe-${process.pid}-${Date.now()}`);
  let created = false;
  try {
    symlinkSync(join(tmpdir(), 'archon-symlink-probe-target'), link);
    created = true;
    return true;
  } catch (error) {
    if (
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'EACCES' || error.code === 'EPERM')
    ) {
      return false;
    }
    throw error;
  } finally {
    if (created) {
      unlinkSync(link);
    }
  }
})();

// Mock only the logger so test output stays clean. All other @archon/paths
// exports (findCommandFiles, getHomeCommandsPath, etc.) use real
// implementations — loadCommandPrompt exercises them against a tmp dir set
// via ARCHON_HOME below.
const mockLogFn = mock(() => {});
const mockLogger = {
  info: mockLogFn,
  warn: mockLogFn,
  error: mockLogFn,
  debug: mockLogFn,
  trace: mockLogFn,
  fatal: mockLogFn,
  child: mock(() => mockLogger),
  bindings: mock(() => ({ module: 'test' })),
  isLevelEnabled: mock(() => true),
  level: 'info',
};
mock.module('@archon/paths', () => ({
  ...realPaths,
  createLogger: mock(() => mockLogger),
}));

import { loadCommandPrompt } from './load-command-prompt';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';
import { formatPackagedResourceReference } from './packaged-workflow';

describe('loadCommandPrompt — home-scope resolution', () => {
  let archonHome: string;
  let repoRoot: string;
  let prevArchonHome: string | undefined;

  beforeEach(() => {
    prevArchonHome = process.env.ARCHON_HOME;
    // Separate tmp dirs for home and repo so they don't collide.
    archonHome = mkdtempSync(join(tmpdir(), 'archon-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'archon-repo-'));
    process.env.ARCHON_HOME = archonHome;
    mkdirSync(join(archonHome, 'commands'), { recursive: true });
    mkdirSync(join(repoRoot, '.archon', 'commands'), { recursive: true });
  });

  afterEach(() => {
    if (prevArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = prevArchonHome;
    rmSync(archonHome, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('resolves a command from ~/.archon/commands/ when repo has none', async () => {
    writeFileSync(join(archonHome, 'commands', 'personal-helper.md'), 'Personal helper body');

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'personal-helper'
    );

    expect(result.success).toBe(true);
    if (result.success) expect(result.content).toBe('Personal helper body');
  });

  it.skipIf(!canSymlink)('resolves a symlinked home command and reads target content', async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), 'archon-command-source-'));
    try {
      writeFileSync(join(sourceDir, 'linked.md'), 'Linked body');
      await fsSymlink(join(sourceDir, 'linked.md'), join(archonHome, 'commands', 'linked.md'));

      const result = await loadCommandPrompt(
        liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
        'linked'
      );

      expect(result.success).toBe(true);
      if (result.success) expect(result.content).toBe('Linked body');
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it('repo command shadows home command with the same name', async () => {
    writeFileSync(join(archonHome, 'commands', 'shared.md'), 'HOME version');
    writeFileSync(join(repoRoot, '.archon', 'commands', 'shared.md'), 'REPO version');

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'shared'
    );

    expect(result.success).toBe(true);
    if (result.success) expect(result.content).toBe('REPO version');
  });

  it('resolves a home command inside a 1-level subfolder by basename', async () => {
    mkdirSync(join(archonHome, 'commands', 'triage'), { recursive: true });
    writeFileSync(join(archonHome, 'commands', 'triage', 'review.md'), 'Review body');

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'review'
    );

    expect(result.success).toBe(true);
    if (result.success) expect(result.content).toBe('Review body');
  });

  it('loads the first command in discovery order when basenames collide', async () => {
    for (const folder of ['zeta', 'alpha']) {
      const dir = join(repoRoot, '.archon', 'commands', folder);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'review.md'), folder);
    }

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'review'
    );

    expect(result).toEqual({ success: true, content: 'alpha' });
  });

  it('does NOT resolve home commands buried >1 level deep', async () => {
    mkdirSync(join(archonHome, 'commands', 'a', 'b'), { recursive: true });
    writeFileSync(join(archonHome, 'commands', 'a', 'b', 'too-deep.md'), 'too deep');

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'too-deep'
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe('not_found');
  });

  it('returns not_found when neither repo nor home has the command', async () => {
    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'missing'
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe('not_found');
  });

  it('surfaces empty_file for a zero-byte home command', async () => {
    writeFileSync(join(archonHome, 'commands', 'blank.md'), '');

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      'blank'
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe('empty_file');
  });

  it('resolves repo and home packaged commands with the same local basename', async () => {
    const repoCommandDir = join(
      repoRoot,
      '.archon',
      'workflows',
      'team-pack',
      'release',
      'commands'
    );
    const homeCommandDir = join(archonHome, 'workflows', 'personal-pack', 'daily', 'commands');
    mkdirSync(repoCommandDir, { recursive: true });
    mkdirSync(homeCommandDir, { recursive: true });
    writeFileSync(join(repoCommandDir, 'shared.md'), 'REPO PACKAGED');
    writeFileSync(join(homeCommandDir, 'shared.md'), 'HOME PACKAGED');

    const repoName = formatPackagedResourceReference(
      { source: 'project', pack: 'team-pack', workflow: 'release' },
      'shared'
    );
    const homeName = formatPackagedResourceReference(
      { source: 'global', pack: 'personal-pack', workflow: 'daily' },
      'shared'
    );
    const repoResult = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      repoName
    );
    const homeResult = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      homeName
    );

    expect(repoResult.success && repoResult.content).toBe('REPO PACKAGED');
    expect(homeResult.success && homeResult.content).toBe('HOME PACKAGED');
  });

  it('does not fall through when the owning packaged command is missing', async () => {
    const otherCommandDir = join(archonHome, 'workflows', 'same-pack', 'same-workflow', 'commands');
    mkdirSync(otherCommandDir, { recursive: true });
    writeFileSync(join(otherCommandDir, 'shared.md'), 'WRONG SCOPE');
    const projectName = formatPackagedResourceReference(
      { source: 'project', pack: 'same-pack', workflow: 'same-workflow' },
      'shared'
    );

    const result = await loadCommandPrompt(
      liveSourceRoots(repoRoot, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      projectName
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe('not_found');
  });
});
