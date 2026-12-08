import { describe, it, expect, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdirSync, mkdtempSync, symlinkSync } from 'fs';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import { createInMemoryWorkflowHostStore } from '../test-support/workflow-store';
import { checkFolderProject, type FolderProjectDeps } from './doctor-folder-project';

// The real resolver runs against in-memory records: which project a directory
// resolves to is the decision under test, so it is not stubbed.
describe('checkFolderProject', () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => removeTempTree(root)));
  });

  function tempRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'archon-doctor-folder-'));
    roots.push(root);
    return root;
  }

  function gitInit(path: string): void {
    mkdirSync(path, { recursive: true });
    const result = spawnSync('git', ['init', '-q', path]);
    if (result.status !== 0) throw new Error(`git init failed: ${result.stderr.toString()}`);
  }

  async function makeDeps(
    projects: { name: string; path: string; kind: 'repo' | 'folder' }[],
    childRepos: string[] = []
  ): Promise<FolderProjectDeps> {
    const { codebases } = createInMemoryWorkflowHostStore();
    for (const project of projects) {
      await codebases.createCodebase({
        name: project.name,
        default_cwd: await canonicalPath(project.path),
        kind: project.kind,
      });
    }
    return { codebases, listChildRepos: async () => childRepos };
  }

  it('names an unregistered repository nested in a folder project, not the folder', async () => {
    const folder = tempRoot();
    gitInit(join(folder, 'repoA'));
    const cwd = join(folder, 'repoA', 'src');
    mkdirSync(cwd);
    const deps = await makeDeps([{ name: 'myfolder', path: folder, kind: 'folder' }]);

    const result = await checkFolderProject(cwd, async () => deps);

    expect(result.status).toBe('pass');
    expect(result.message).toContain(await canonicalPath(join(folder, 'repoA')));
    expect(result.message).toContain('not registered yet');
    expect(result.message).not.toContain('myfolder');
  });

  it('reports a folder project and its contained repos, truncated at 10', async () => {
    const folder = tempRoot();
    const cwd = join(folder, 'sub');
    mkdirSync(cwd);
    const many = Array.from({ length: 14 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
    const deps = await makeDeps([{ name: 'platform', path: folder, kind: 'folder' }], many);

    const result = await checkFolderProject(cwd, async () => deps);

    expect(result.status).toBe('pass');
    expect(result.message).toContain('"platform" (runs in place)');
    expect(result.message).toContain('14 contained repo(s): svc-00');
    expect(result.message).toContain('(+4 more)');
  });

  it('skips a registered repository project', async () => {
    const repo = join(tempRoot(), 'repo');
    gitInit(repo);
    const deps = await makeDeps([{ name: 'owner/repo', path: repo, kind: 'repo' }]);

    const result = await checkFolderProject(repo, async () => deps);

    expect(result.status).toBe('skip');
    expect(result.message).toContain('not a registered folder project');
  });

  it('skips an unregistered directory outside any repository', async () => {
    const result = await checkFolderProject(tempRoot(), async () => makeDeps([]));
    expect(result.status).toBe('skip');
  });

  it('fails with the error a run here would hit when the records cannot be read', async () => {
    const deps = await makeDeps([]);
    deps.codebases.findCodebaseByDefaultCwd = async () => {
      throw new Error('connection refused');
    };

    const result = await checkFolderProject(tempRoot(), async () => deps);

    expect(result.status).toBe('fail');
    expect(result.message).toContain('connection refused');
  });

  // #2927: a directory reached through a link, or through a Windows 8.3 short
  // path, must resolve to the folder project registered at its canonical path.
  it('resolves a registered folder reached through a link', async () => {
    const root = tempRoot();
    const target = join(root, 'platform');
    const link = join(root, 'platform-link');
    mkdirSync(target);
    // 'junction' is ignored on POSIX and needs no elevated privileges on Windows.
    symlinkSync(target, link, 'junction');
    const deps = await makeDeps([{ name: 'platform', path: target, kind: 'folder' }]);

    const result = await checkFolderProject(link, async () => deps);

    expect(result.status).toBe('pass');
    expect(result.message).toContain('"platform" (runs in place)');
  });
});
