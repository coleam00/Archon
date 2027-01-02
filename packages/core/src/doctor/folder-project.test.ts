import { describe, it, expect, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdirSync, mkdtempSync, symlinkSync } from 'fs';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import { findRepoRoot } from '@archon/git';
import { createFileWorkflowHost } from '../workflows/file-host';
import { checkFolderProject } from './folder-project';

function gitInit(path: string): void {
  mkdirSync(path, { recursive: true });
  const result = spawnSync('git', ['init', '-q', path]);
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr.toString()}`);
}

// The real resolver runs against the records of a file store: which project a directory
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

  async function recordsOf(...projects: { name: string; path: string; kind: 'repo' | 'folder' }[]) {
    const { codebases } = (await createFileWorkflowHost(join(tempRoot(), 'store'))).records;
    for (const project of projects) {
      await codebases.createCodebase({
        name: project.name,
        default_cwd: await canonicalPath(project.path),
        kind: project.kind,
      });
    }
    return codebases;
  }

  it('reports a folder project and its contained repos, truncated at 10', async () => {
    const folder = tempRoot();
    const cwd = join(folder, 'sub');
    mkdirSync(cwd);
    const many = Array.from({ length: 14 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
    const records = await recordsOf({ name: 'platform', path: folder, kind: 'folder' });

    const result = await checkFolderProject(
      cwd,
      async () => records,
      async () => many
    );

    expect(result.status).toBe('pass');
    expect(result.message).toContain('"platform" (runs in place)');
    expect(result.message).toContain('14 contained repo(s): svc-00');
    expect(result.message).toContain('(+4 more)');
  });

  it('skips a registered repository project', async () => {
    const repo = join(tempRoot(), 'repo');
    gitInit(repo);
    const records = await recordsOf({ name: 'owner/repo', path: repo, kind: 'repo' });

    const result = await checkFolderProject(repo, async () => records);

    expect(result.status).toBe('skip');
    expect(result.message).toContain('not a registered folder project');
  });

  it('skips an unregistered directory outside any repository', async () => {
    const result = await checkFolderProject(tempRoot(), () => recordsOf());
    expect(result.status).toBe('skip');
  });

  it('fails with the error a run here would hit when the records cannot be read', async () => {
    const records = await recordsOf();
    records.findCodebaseByDefaultCwd = async () => {
      throw new Error('connection refused');
    };

    const result = await checkFolderProject(tempRoot(), async () => records);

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
    const records = await recordsOf({ name: 'platform', path: target, kind: 'folder' });

    const result = await checkFolderProject(link, async () => records);

    expect(result.status).toBe('pass');
    expect(result.message).toContain('"platform" (runs in place)');
  });

  it('names an unregistered repository nested in a folder project and registers nothing', async () => {
    const folder = tempRoot();
    const repo = join(folder, 'repoA');
    gitInit(repo);
    mkdirSync(join(repo, 'src'));
    const records = await recordsOf({ name: 'platform', path: folder, kind: 'folder' });
    const before = await records.listCodebaseClaims();

    const result = await checkFolderProject(join(repo, 'src'), async () => records);

    expect(result.status).toBe('pass');
    // Git's spelling of the root, which is what a run records (forward slashes on Windows).
    expect(result.message).toBe(
      `a run here will use ${await findRepoRoot(repo)} (not registered yet)`
    );
    expect(await records.listCodebaseClaims()).toEqual(before);
  });
});
