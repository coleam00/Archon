// @archon-test-windows
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addCheckoutCopy,
  putCheckoutBack,
  readCheckoutState,
  sameCheckout,
  saveCheckoutState,
} from './checkout-state';
import {
  commit,
  files,
  git,
  gitIn,
  home,
  look,
  remove,
  root,
  state,
  write,
} from './test-fixtures/checkout-repo';

const windows = process.platform === 'win32';
const RECOVERY = 'archon/recovered/test';

const symlinkCases: [string, () => void][] = windows
  ? []
  : [
      [
        'a folder replaced by a symlink',
        () => (remove('dir'), symlinkSync(home, join(root, 'dir'))),
      ],
      [
        'a file replaced by a symlink',
        () => (remove('notes.txt'), symlinkSync('.env', join(root, 'notes.txt'))),
      ],
    ];

const attempts: [string, () => void][] = [
  [
    'a commit, and staged, unstaged and new files',
    () => {
      write('committed.txt', 'committed\n');
      commit('attempt');
      write('both.txt', 'attempt staged\n');
      git('add', 'both.txt');
      write('both.txt', 'attempt unstaged\n');
      write('new/deep.txt', 'new\n');
      remove('notes.txt');
    },
  ],
  ['another branch with a commit', () => (git('switch', '-qc', 'other'), commit('on other'))],
  [
    'a commit on the branch, then another branch',
    () => {
      commit('left behind');
      git('switch', '-q', '--orphan', 'else');
      write('else.txt', 'else\n');
      commit('unrelated');
    },
  ],
  ['a deleted branch', () => (git('switch', '-qc', 'other'), git('branch', '-qD', 'work'))],
  ['a detached HEAD', () => (commit('detached'), git('checkout', '-q', '--detach'))],
  ['a folder replaced by a file', () => (remove('dir'), write('dir', 'now a file\n'))],
  ['a file replaced by a folder', () => (remove('notes.txt'), write('notes.txt/x.txt', 'x\n'))],
  [
    'an ignore rule that hides an open file',
    () => (write('.gitignore', '*.txt\n'), write('notes.txt', 'hidden edit\n')),
  ],
  ['an ignore rule taken away', () => (write('.gitignore', ''), commit('everything'))],
  [
    'an ignored file committed by force',
    () => (git('add', '-f', '.env'), git('commit', '-qm', 'env')),
  ],
  ['a hard reset', () => git('reset', '-q', '--hard')],
  ...symlinkCases,
];

describe('putting a checkout back', () => {
  test.each(attempts)('after %s', async (_name, attempt) => {
    const before = look();
    const first = await state();
    expect(look()).toEqual(before);

    attempt();
    const left = look();
    const kept = Object.keys(left.files)
      .filter(path => path !== '.env' && !path.startsWith('build/'))
      .sort();
    const plain = kept.filter(path => !left.files[path].startsWith('-> '));
    const blobs = git('hash-object', ...plain)
      .trim()
      .split('\n');
    const now = await state(first);
    expect(sameCheckout(now, first)).toBe(false);
    await saveCheckoutState(root, now, RECOVERY);
    // Reading and saving touch neither the files nor the index.
    expect(look()).toEqual(left);

    expect(await putCheckoutBack(root, now, first, [])).toEqual({ put: true });
    expect(look()).toEqual(before);

    // The branch gives back every file the attempt left, and reaches its commits.
    for (const tip of [now.commit, now.branchTip ?? now.commit])
      git('merge-base', '--is-ancestor', tip, RECOVERY);
    const tree = new Map(
      git('ls-tree', '-r', RECOVERY)
        .trim()
        .split('\n')
        .map(line => [line.split('\t')[1], line.split(/\s/)[2]])
    );
    expect([...tree.keys()].sort()).toEqual(kept);
    expect(plain.map(path => tree.get(path))).toEqual(blobs);
  });

  test('from a detached HEAD, which stays detached', async () => {
    git('checkout', '-q', '--detach');
    const before = look();
    const first = await state();
    git('switch', '-qc', 'other');
    commit('on other');
    expect(await putCheckoutBack(root, await state(first), first, [])).toEqual({ put: true });
    expect(look()).toEqual(before);
  });

  test('gives an open edit back byte for byte where Git converts line endings', async () => {
    git('config', 'core.autocrlf', 'true');
    write('committed.txt', 'one\r\ntwo\r\n');
    commit('crlf');
    write('dir/a.txt', 'one\r\nopen\r\n');
    // What an agent or a script writes on Windows too. Git would check it out with CRLF.
    write('script.sh', 'echo one\necho two\n');
    const before = look();
    const first = await state();
    for (const path of ['committed.txt', 'dir/a.txt', 'script.sh']) write(path, 'attempt\r\n');
    expect(await putCheckoutBack(root, await state(first), first, [])).toEqual({ put: true });
    expect(look()).toEqual(before);
  });

  test('sees a same-size edit made in the second the index was written', async () => {
    const first = await state();
    const nextSecond = () => Bun.sleep(1000 - (Date.now() % 1000));
    await nextSecond();
    write('staged.txt', 'one\n');
    git('add', 'staged.txt');
    write('staged.txt', 'two\n');
    await nextSecond();
    const now = await state(first);
    expect(git('show', `${now.workTree}:staged.txt`)).toBe('two\n');
  });

  test('leaves excluded folders out of the state, ignored or not', async () => {
    write('artifacts/log', 'one\n');
    const exclude = [join(root, 'artifacts'), join(root, 'build')];
    const first = await readCheckoutState(root, { exclude });
    write('artifacts/log', 'two\n');
    write('build/out.bin', 'two\n');
    const now = await readCheckoutState(root, { exclude });
    if (first.kind !== 'state' || now.kind !== 'state') throw new Error('not read');
    expect(sameCheckout(first.state, now.state)).toBe(true);
    expect(git('ls-tree', '-r', '--name-only', now.state.workTree)).not.toContain('artifacts');
  });

  test('a recovery branch that exists is never overwritten', async () => {
    const now = await state();
    await saveCheckoutState(root, now, RECOVERY);
    const tip = git('rev-parse', RECOVERY);
    await expect(saveCheckoutState(root, now, RECOVERY)).rejects.toThrow();
    expect(git('rev-parse', RECOVERY)).toBe(tip);
  });
});

describe('a copy of a checkout', () => {
  /** Names what is staged by blob, so with the files it says all that is open. */
  const status = (dir: string): string =>
    gitIn(dir, 'status', '--porcelain=v2', '--untracked-files=all');
  const visible = (dir: string): Record<string, string> => {
    const ignored = gitIn(dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard');
    const all = files(dir);
    for (const path of ignored.split('\0')) delete all[path];
    return all;
  };

  test.each<[string, () => void]>([
    ['the open changes it starts with', () => undefined],
    ...attempts,
  ])('holds %s, and the checkout stays as it was', async (_name, change) => {
    change();
    const before = look();
    const copy = await addCheckoutCopy(root, await state(), join(home, 'copy'));
    expect(status(copy.path)).toBe(status(root));
    expect(visible(copy.path)).toEqual(visible(root));
    expect(look()).toEqual(before);
  });

  test.skipIf(windows)(
    'leaves the files of a folder outside alone that a staged symlink points to',
    async () => {
      const outside = join(home, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'a.txt'), 'outside\n');
      git('add', '-A');
      git('commit', '-qm', 'all');
      remove('dir');
      symlinkSync(outside, join(root, 'dir'));
      git('add', 'dir');
      const copy = await addCheckoutCopy(root, await state(), join(home, 'copy'));
      expect(status(copy.path)).toBe(status(root));
      expect(readFileSync(join(outside, 'a.txt'), 'utf8')).toBe('outside\n');
    }
  );
});
