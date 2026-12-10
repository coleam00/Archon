import { describe, it, expect, afterEach, beforeEach } from 'bun:test';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import { getFileStoreRoot } from '@archon/paths/archon-paths';
import { findRepoRoot } from '@archon/git';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import { createInMemoryWorkflowHostStore } from '../test-support/workflow-store';
import { checkFolderProject, type FolderProjectDeps } from './doctor-folder-project';

function gitInit(path: string): void {
  mkdirSync(path, { recursive: true });
  const result = spawnSync('git', ['init', '-q', path]);
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr.toString()}`);
}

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

// Through doctor's own loader: it reads the project records of the store the install
// configures, the same records a run resolves against.
describe('checkFolderProject on the configured store', () => {
  let root: string;
  let saved: { home?: string; appId?: string };

  beforeEach(() => {
    saved = { home: process.env.ARCHON_HOME, appId: process.env.GITHUB_APP_ID };
    root = mkdtempSync(join(tmpdir(), 'archon-doctor-store-'));
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'config.yaml'), 'store: files\n');
    process.env.ARCHON_HOME = home;
    // An inherited per-user GitHub App setup makes the file store refuse to open.
    delete process.env.GITHUB_APP_ID;
  });

  afterEach(async () => {
    for (const [key, value] of [
      ['ARCHON_HOME', saved.home],
      ['GITHUB_APP_ID', saved.appId],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeTempTree(root);
  });

  async function registerFolder(path: string): Promise<() => Promise<unknown>> {
    const { codebases } = (await createFileWorkflowHost(getFileStoreRoot())).records;
    await codebases.createCodebase({
      name: 'myfolder',
      default_cwd: await canonicalPath(path),
      kind: 'folder',
    });
    return async () => codebases.listCodebases();
  }

  it('names the folder project registered in the store', async () => {
    const folder = join(root, 'f');
    mkdirSync(join(folder, 'sub'), { recursive: true });
    await registerFolder(folder);

    const result = await checkFolderProject(join(folder, 'sub'));

    expect(result.status).toBe('pass');
    expect(result.message).toContain('"myfolder" (runs in place)');
  });

  it('names an unregistered repository nested in a folder project and registers nothing', async () => {
    const folder = join(root, 'f');
    const repo = join(folder, 'repoA');
    gitInit(repo);
    mkdirSync(join(repo, 'src'));
    const listRecords = await registerFolder(folder);
    const before = await listRecords();

    const result = await checkFolderProject(join(repo, 'src'));

    expect(result.status).toBe('pass');
    // Git's spelling of the root, which is what a run records (forward slashes on Windows).
    expect(result.message).toBe(
      `a run here will use ${await findRepoRoot(repo)} (not registered yet)`
    );
    expect(await listRecords()).toEqual(before);
  });
});
