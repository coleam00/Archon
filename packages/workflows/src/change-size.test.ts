import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { measureChange, measureChangeSize, type RunCheckout } from './change-size';

const trackTempRoot = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index}\n`).join('');
}

/**
 * A repository whose `main` has one commit, the remote's `main` (modelled by its
 * remote-tracking ref, no remote repository needed) at the same commit, and the work
 * branch cut from it and checked out.
 */
function repo(): { dir: string; cutFrom: string; landing: RunCheckout } {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'change-size-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'moved.txt'), lines(30));
  writeFileSync(join(dir, 'old.txt'), lines(2));
  const cutFrom = commit(dir);
  git(dir, 'update-ref', 'refs/remotes/origin/main', cutFrom);
  git(dir, 'checkout', '-q', '-b', 'archon/task-1');
  return {
    dir,
    cutFrom,
    landing: {
      cwd: dir,
      baseBranch: 'main',
      config: { remote: 'origin' },
      mutatesCheckout: true,
      deps: { store: projectAt(dir) },
    },
  };
}

/** A store whose one project is registered at `dir`. */
function projectAt(dir: string): RunCheckout['deps']['store'] {
  return {
    getCodebase: async id => ({
      id,
      name: 'project',
      repository_url: null,
      default_cwd: dir,
      kind: 'repo',
      storage_key: null,
    }),
  };
}

function commit(dir: string, message = 'change'): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Land `file` on the remote's `main` only, leaving the local `main` behind it. */
function advanceRemoteMain(dir: string, file: string, count: number): string {
  const work = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'upstream', 'refs/remotes/origin/main');
  writeFileSync(join(dir, file), lines(count));
  const landed = commit(dir, `land ${file}`);
  git(dir, 'update-ref', 'refs/remotes/origin/main', landed);
  git(dir, 'checkout', '-q', work);
  git(dir, 'branch', '-q', '-D', 'upstream');
  return landed;
}

const run = { id: 'run-1', item_id: 'item-1', codebase_id: 'project-1' };

describe('measureChangeSize', () => {
  test('counts the change over its landing branch, with renames, deletions and binary files', async () => {
    const { dir, cutFrom, landing } = repo();
    git(dir, 'mv', 'moved.txt', 'renamed.txt');
    git(dir, 'rm', '-q', 'old.txt');
    writeFileSync(join(dir, 'a.txt'), lines(40));
    writeFileSync(join(dir, 'image.bin'), Buffer.from([0, 1, 2, 0, 255]));
    const head = commit(dir);
    // The landing branch moved on, unmerged: the change measures from its cut, as before.
    advanceRemoteMain(dir, 'upstream.txt', 10);

    expect(await measureChangeSize(run, landing, head)).toEqual({
      base: cutFrom,
      commit: head,
      // The rename is one file with no lines; the deletion removes two.
      files: 4,
      added: 40,
      removed: 2,
    });
  });

  test('a merge of the landing branch into the change adds nothing to it', async () => {
    const { dir, landing } = repo();
    writeFileSync(join(dir, 'a.txt'), lines(4));
    commit(dir);
    const landed = advanceRemoteMain(dir, 'upstream.txt', 100);
    git(dir, 'merge', '-q', '--no-edit', 'refs/remotes/origin/main');
    writeFileSync(join(dir, 'b.txt'), lines(3));
    const head = commit(dir);

    // The local `main` is still at the cut: the remote-tracking ref is the one measured against.
    expect(await measureChangeSize(run, landing, head)).toEqual({
      base: landed,
      commit: head,
      files: 2,
      added: 7,
      removed: 0,
    });
  });

  test('without a remote the change measures against the local landing branch', async () => {
    const { dir, landing } = repo();
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    writeFileSync(join(dir, 'a.txt'), lines(4));
    commit(dir);
    git(dir, 'checkout', '-q', 'main');
    writeFileSync(join(dir, 'upstream.txt'), lines(100));
    const landed = commit(dir);
    git(dir, 'checkout', '-q', 'archon/task-1');
    git(dir, 'merge', '-q', '--no-edit', 'main');
    const head = git(dir, 'rev-parse', 'HEAD');

    expect(await measureChangeSize(run, { ...landing, config: {} }, head)).toEqual({
      base: landed,
      commit: head,
      files: 1,
      added: 4,
      removed: 0,
    });
  });

  test('an end commit the landing branch already holds measures nothing', async () => {
    const { dir, landing } = repo();
    writeFileSync(join(dir, 'a.txt'), lines(4));
    const head = commit(dir);
    git(dir, 'update-ref', 'refs/remotes/origin/main', head);

    expect(await measureChangeSize(run, landing, head)).toEqual({
      base: head,
      commit: head,
      files: 0,
      added: 0,
      removed: 0,
    });
  });

  test('counts a submodule pointer when the repository ignores submodules', async () => {
    const { dir, landing } = repo();
    // A submodule pointer is an index entry of its own mode, so no submodule repository is needed.
    const pointTo = (digit: string): string => {
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${digit.repeat(40)},sub`);
      git(dir, 'commit', '-q', '-m', `point to ${digit}`);
      return git(dir, 'rev-parse', 'HEAD');
    };
    const withSubmodule = pointTo('1');
    git(dir, 'update-ref', 'refs/remotes/origin/main', withSubmodule);
    git(dir, 'config', 'diff.ignoreSubmodules', 'all');
    const pointerChange = pointTo('2');

    expect(await measureChangeSize(run, landing, pointerChange)).toEqual({
      base: withSubmodule,
      commit: pointerChange,
      files: 1,
      added: 1,
      removed: 1,
    });
  });

  test('a branch merged into the change counts as the change, beside a landing merge', async () => {
    const { dir, landing } = repo();
    writeFileSync(join(dir, 'parent.txt'), lines(5));
    const parent = commit(dir);
    // A child branch of the change, as a child run's work comes back, merged in.
    git(dir, 'checkout', '-q', '-b', 'child', parent);
    writeFileSync(join(dir, 'child.txt'), lines(5));
    commit(dir);
    git(dir, 'checkout', '-q', 'archon/task-1');
    git(dir, 'merge', '-q', '--no-edit', 'child');
    const landed = advanceRemoteMain(dir, 'upstream.txt', 100);
    git(dir, 'merge', '-q', '--no-edit', 'refs/remotes/origin/main');
    const head = git(dir, 'rev-parse', 'HEAD');

    expect(await measureChangeSize(run, landing, head)).toEqual({
      base: landed,
      commit: head,
      files: 2,
      added: 10,
      removed: 0,
    });
  });

  test("a read-only run in its project's own folder records no size; one elsewhere, or a mutating one, does", async () => {
    const { dir, landing } = repo();
    writeFileSync(join(dir, 'a.txt'), lines(4));
    const head = commit(dir);
    const readOnly = { ...landing, mutatesCheckout: false };

    expect(await measureChangeSize(run, readOnly, head)).toBeNull();
    const elsewhere = { ...readOnly, deps: { store: projectAt(join(dir, 'elsewhere')) } };
    expect(await measureChangeSize(run, elsewhere, head)).toMatchObject({ files: 1, added: 4 });
    expect(await measureChangeSize(run, landing, head)).toMatchObject({ files: 1, added: 4 });
  });

  test('records no size, not zero and not a size from the cut, and says why', async () => {
    const { dir, landing } = repo();
    writeFileSync(join(dir, 'a.txt'), lines(4));
    const head = commit(dir);

    expect(await measureChangeSize({ ...run, item_id: null }, landing, head)).toBeNull();
    expect(await measureChangeSize(run, landing, null)).toBeNull();
    expect(await measureChangeSize(run, { ...landing, baseBranch: '' }, head)).toBeNull();
    expect(await measureChange({ ...landing, baseBranch: '' }, head)).toEqual({
      kind: 'unmeasured',
      reason: 'no_landing_branch',
    });
    expect(await measureChange({ ...landing, baseBranch: 'missing' }, head)).toMatchObject({
      kind: 'unmeasured',
      reason: 'landing_ref',
    });
    // Several remotes and none configured: neither one nor the local branch is the landing ref.
    git(dir, 'remote', 'add', 'fork', 'https://example.invalid/fork.git');
    git(dir, 'remote', 'add', 'upstream', 'https://example.invalid/upstream.git');
    expect(await measureChange({ ...landing, config: {} }, head)).toEqual({
      kind: 'unmeasured',
      reason: 'ambiguous_remote',
    });
    // A landing branch that shares no commit with the change.
    const emptyTree = git(dir, 'hash-object', '-t', 'tree', '/dev/null');
    const orphan = git(dir, 'commit-tree', emptyTree, '-m', 'orphan');
    git(dir, 'update-ref', 'refs/remotes/origin/main', orphan);
    expect(await measureChange(landing, head)).toMatchObject({
      kind: 'unmeasured',
      reason: 'merge_base',
    });
  });
});
