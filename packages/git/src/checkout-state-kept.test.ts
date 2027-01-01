// @archon-test-windows
import { beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attemptPushed,
  putCheckoutBack,
  readCheckoutState,
  type CheckoutState,
} from './checkout-state';
import {
  commit,
  files,
  git,
  gitIn,
  home,
  look,
  read,
  remove,
  root,
  state,
  write,
} from './test-fixtures/checkout-repo';

describe('a checkout that is not put back', () => {
  async function refused(attempt: () => void): Promise<string> {
    const first = await state();
    attempt();
    const left = look();
    const now = await state(first);
    const result = await putCheckoutBack(root, now, first, []);
    expect(look()).toEqual(left);
    if (result.put) throw new Error('it was put back');
    return result.reason;
  }

  test('an index lock another Git left behind', async () => {
    await refused(() => {
      commit('attempt');
      write('new.txt', 'new\n');
      writeFileSync(join(root, '.git/index.lock'), '');
    });
  });

  test('a branch that is now checked out in another worktree', async () => {
    const elsewhere = join(home, 'elsewhere');
    const reason = await refused(() => {
      git('switch', '-qc', 'other');
      git('worktree', 'add', '-q', elsewhere, 'work');
    });
    expect(reason).toContain('elsewhere');
  });

  test('a branch name that is now a folder of branches, after the files had moved', async () => {
    await refused(() => {
      commit('attempt');
      git('switch', '-qc', 'other');
      git('branch', '-qD', 'work');
      git('branch', 'work/part');
      write('open.txt', 'open\n');
    });
  });

  test('files the attempt ignored by a rule of its own, which are saved nowhere', async () => {
    const reason = await refused(() => {
      write('.gitignore', 'coverage/\n');
      write('coverage/report', 'expensive\n');
      commit('attempt');
    });
    expect(reason).toContain('did not come back');
  });

  test('a checkout that changed after it was read', async () => {
    const first = await state();
    write('new.txt', 'new\n');
    const now = await state(first);
    write('later.txt', 'later\n');
    expect((await putCheckoutBack(root, now, first, [])).put).toBe(false);
    expect([read('new.txt'), read('later.txt')]).toEqual(['new\n', 'later\n']);
  });
});

describe('a state that cannot be restored is refused', () => {
  const nested = (): void => {
    mkdirSync(join(root, 'nested'));
    gitIn(join(root, 'nested'), 'init', '-q');
    writeFileSync(join(root, 'nested/f'), 'f\n');
    gitIn(join(root, 'nested'), 'add', '-A');
    gitIn(join(root, 'nested'), 'commit', '-qm', 'nested');
  };
  const conflict = (command: string): void => {
    git('reset', '-q', '--hard');
    git('switch', '-qc', 'theirs');
    write('dir/a.txt', 'theirs\n');
    git('commit', '-qam', 'theirs');
    git('switch', '-q', 'work');
    write('dir/a.txt', 'ours\n');
    git('commit', '-qam', 'ours');
    expect(() => git(command, 'theirs')).toThrow();
  };
  const cases: [string, () => void][] = [
    ['operation_in_progress', () => conflict('merge')],
    ['operation_in_progress', () => conflict('rebase')],
    ['unmerged', () => (conflict('merge'), rmSync(join(root, '.git/MERGE_HEAD')))],
    ['intent_to_add', () => git('add', '-N', 'notes.txt')],
    ['nested_repository', nested],
    [
      'submodule',
      () => {
        nested();
        renameSync(join(root, 'nested'), join(home, 'nested'));
        git('submodule', '--quiet', 'add', join(home, 'nested'), 'sub');
        commit('submodule');
        write('sub/f', 'changed\n');
      },
    ],
    ['flagged_file', () => git('update-index', '--skip-worktree', 'dir/a.txt')],
    ['sparse_checkout', () => git('config', 'core.sparseCheckout', 'true')],
    ['no_commit', () => git('symbolic-ref', 'HEAD', 'refs/heads/unborn')],
  ];
  test.each(cases)('%s', async (code, arrange) => {
    arrange();
    const before = files();
    expect(await readCheckoutState(root, { exclude: [] })).toMatchObject({
      kind: 'unrestorable',
      code,
    });
    expect(files()).toEqual(before);
  });

  test('ignored files where a saved file was, which a restore would delete', async () => {
    const first = await state();
    remove('notes.txt');
    write('notes.txt/cache', 'expensive\n');
    write('.gitignore', 'cache\n');
    expect(await readCheckoutState(root, { exclude: [], since: first })).toMatchObject({
      code: 'ignored_file_in_the_way',
    });
    expect(existsSync(join(root, 'notes.txt/cache'))).toBe(true);
  });
});

describe('whether an attempt pushed', () => {
  let upstream: string;
  const pushed = async (first: CheckoutState) =>
    attemptPushed(root, first, await state(first), process.env);

  beforeEach(() => {
    upstream = join(home, 'upstream.git');
    gitIn(home, 'init', '-q', '--bare', upstream);
    git('remote', 'add', 'origin', upstream);
  });

  test('a pushed commit counts, also when no tracking ref shows it', async () => {
    const first = await state();
    commit('attempt');
    expect(await pushed(first)).toEqual({ pushed: false });
    git('push', '-q', 'origin', 'work');
    expect(await pushed(first)).toEqual({ pushed: true });
    git('update-ref', '-d', 'refs/remotes/origin/work');
    expect(await pushed(first)).toEqual({ pushed: true });
  });

  test('an older upstream commit the attempt merged does not', async () => {
    git('stash', '-qu');
    git('switch', '-qc', 'theirs');
    write('theirs.txt', 'theirs\n');
    git('add', '-A');
    const old = '2020-01-01T00:00:00Z';
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'old'],
      { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } }
    );
    git('push', '-q', 'origin', 'theirs');
    git('switch', '-q', 'work');
    const first = await state();
    git('merge', '-q', '--no-ff', '-m', 'merge', 'theirs');
    expect(await pushed(first)).toEqual({ pushed: false });
  });

  test('a remote that cannot be read leaves it unknown, and is not asked without commits', async () => {
    const first = await state();
    git('remote', 'set-url', 'origin', join(home, 'missing.git'));
    write('new.txt', 'new\n');
    expect(await pushed(first)).toEqual({ pushed: false });
    commit('attempt');
    expect(await pushed(first)).toEqual({ pushed: 'unknown', remote: 'origin' });
  });
});
