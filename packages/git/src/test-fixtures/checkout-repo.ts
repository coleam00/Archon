import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { readCheckoutState, type CheckoutState } from '../checkout-state';
import { toWorktreePath, type WorktreePath } from '../types';

/**
 * A real repository with every kind of open edit, for the checkout-state tests. Importing this
 * gives each test of the file a fresh copy at `root`, in the otherwise empty folder `home`.
 */
export let home: string;
export let root: WorktreePath;

export function gitIn(cwd: string, ...args: string[]): string {
  const as = [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    '-c',
    'protocol.file.allow=always',
  ];
  return execFileSync('git', [...as, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}
export const git = (...args: string[]): string => gitIn(root, ...args);
export const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
export const read = (path: string): string => readFileSync(join(root, path), 'utf8');
export const remove = (path: string): void =>
  rmSync(join(root, path), { recursive: true, force: true });
export const commit = (message: string): void => {
  git('add', '-A');
  git('commit', '-qm', message);
};

export function files(dir: string = root, prefix = ''): Record<string, string> {
  return Object.assign(
    {},
    ...readdirSync(dir)
      .filter(name => name !== '.git')
      .map(name => {
        const path = join(dir, name);
        const stat = lstatSync(path);
        if (stat.isDirectory()) return files(path, `${prefix}${name}/`);
        return {
          [prefix + name]: stat.isSymbolicLink()
            ? `-> ${readlinkSync(path)}`
            : readFileSync(path, 'utf8'),
        };
      })
  ) as Record<string, string>;
}

/** Everything a person or an agent would look at, read by plain Git and the filesystem. */
export function look() {
  return {
    // HEAD's commit and branch, then every open change.
    status: git('status', '--porcelain=v2', '--branch', '--untracked-files=all'),
    unstaged: git('diff'),
    staged: git('diff', '--cached'),
    files: files(),
  };
}

export async function state(since?: CheckoutState): Promise<CheckoutState> {
  const result = await readCheckoutState(root, { exclude: [], since });
  if (result.kind !== 'state') throw new Error(result.detail);
  return result.state;
}

const tempHome = (): string => realpathSync.native(mkdtempSync(join(tmpdir(), 'checkout-state-')));
let template: string;

beforeAll(() => {
  template = tempHome();
  root = toWorktreePath(join(template, 'repo'));
  mkdirSync(root);
  git('init', '-q', '-b', 'work');
  // Git for Windows converts by default; the test about it turns this on.
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', '.env\nbuild/\n');
  for (const name of [
    'both.txt',
    'staged.txt',
    'unstaged.txt',
    'kept.txt',
    'gone.txt',
    'dir/a.txt',
  ])
    write(name, `${name}\n`);
  commit('base');
  // What was open before the attempt: staged, unstaged, both in one file, a deletion,
  // a file only the index forgot, and an untracked one.
  write('staged.txt', 'staged before\n');
  write('both.txt', 'both, staged part\n');
  git('add', 'staged.txt', 'both.txt');
  write('both.txt', 'both, open part\n');
  write('unstaged.txt', 'unstaged before\n');
  remove('gone.txt');
  git('rm', '-q', '--cached', 'kept.txt');
  write('notes.txt', 'notes before\n');
  write('.env', 'SECRET=1\n');
  write('build/out.bin', 'built\n');
});
afterAll(() => removeTempTree(template));

beforeEach(() => {
  home = tempHome();
  root = toWorktreePath(join(home, 'repo'));
  cpSync(join(template, 'repo'), root, { recursive: true });
});
afterEach(() => removeTempTree(home));
