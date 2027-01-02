import { commitOf } from './commits';
import { exitedUnclassified } from './errors';
import { execFileAsync } from './exec';
import { mergeBase } from './repo';
import type { RepoPath, WorktreePath } from './types';

/**
 * Whether the content of a tip is already on a base. `conflict` means the same lines changed
 * again, so Git cannot tell; `unsupported` means this Git has no `merge-tree --write-tree`.
 */
export type ContentLanding = 'landed' | 'not_landed' | 'conflict' | 'unsupported';

/**
 * Whether merging `rev` into `baseRef` would change nothing, which shows a squash merge of any
 * number of commits. Cleanup deletes the branch on `landed`, and that merge alone also changes
 * nothing when a later commit undid part of what landed, when the branch undid itself, or when
 * a merge driver dropped the branch's side. The steps below refuse those.
 *
 * Writes tree and commit objects that no ref reaches; Git collects them. Throws when either
 * revision names no commit or Git cannot answer.
 */
export async function readContentLanding(
  path: RepoPath | WorktreePath,
  rev: string,
  baseRef: string
): Promise<ContentLanding> {
  // `merge-tree` exits 1 for a bad ref as it does for a conflict, so it only gets full ids.
  const tip = await requireCommit(path, rev);
  const base = await requireCommit(path, baseRef);
  const fork = await mergeBase(path, tip, base);
  if (fork === null) return 'not_landed';
  if (fork === tip) return 'landed';

  const baseTree = await treeOf(path, base);
  const overrides = await mergeDriverOverrides(path);
  const mergeTipInto = async (into: string): Promise<ContentLanding> => {
    const merged = await mergeTree(path, overrides, into, tip);
    if ('failure' in merged) return merged.failure;
    return merged.tree === baseTree ? 'landed' : 'not_landed';
  };

  const whole = await mergeTipInto(base);
  if (whole !== 'landed') return whole;
  // A branch that ends where it began merges to nothing, landed or not.
  if ((await treeOf(path, tip)) === (await treeOf(path, fork))) return 'not_landed';

  // What the branch did after each of its commits must be on the base too: a later commit that
  // undoes landed work merges to nothing from the fork, but not from the commit before it.
  const { stdout } = await execFileAsync('git', ['-C', path, 'rev-list', tip, `^${base}`]);
  for (const commit of stdout.split('\n').filter(id => id && id !== tip)) {
    const landing = await mergeTipInto(await baseHavingTaken(path, base, baseTree, commit));
    if (landing !== 'landed') return landing;
  }
  return 'landed';
}

async function requireCommit(path: RepoPath | WorktreePath, rev: string): Promise<string> {
  const commit = await commitOf(path, rev);
  if (commit === undefined) throw new Error(`${rev} names no commit in ${path}`);
  return commit;
}

async function treeOf(path: RepoPath | WorktreePath, commit: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', path, 'rev-parse', `${commit}^{tree}`]);
  return stdout.trim();
}

/**
 * The base as it would be had it merged the branch at `commit` and kept its own content. Both
 * parents matter: with `commit` alone, work the branch took in from the base would conflict.
 */
async function baseHavingTaken(
  path: RepoPath | WorktreePath,
  base: string,
  baseTree: string,
  commit: string
): Promise<string> {
  const identity = ['-c', 'user.name=Archon', '-c', 'user.email=archon@localhost'];
  const parents = ['-p', base, '-p', commit];
  const { stdout } = await execFileAsync('git', [
    '-C',
    path,
    ...identity,
    'commit-tree',
    baseTree,
    ...parents,
    '-m',
    'landing check',
  ]);
  return stdout.trim();
}

/**
 * Makes every merge driver fail, so a file one would have merged counts as a conflict. A driver
 * may keep the base's side (`merge=ours`) or both sides (the built-in `union`), which hides
 * what the branch changed.
 */
async function mergeDriverOverrides(path: RepoPath | WorktreePath): Promise<string[]> {
  let configured: string[] = [];
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      path,
      'config',
      '-z',
      '--name-only',
      '--get-regexp',
      '^merge\\..*\\.driver$',
    ]);
    configured = stdout.split('\0').filter(Boolean);
  } catch (error) {
    // Exit 1: none is configured.
    if (!exitedUnclassified(error, [1])) throw error;
  }
  return [...new Set(['merge.union.driver', ...configured])].flatMap(key => ['-c', `${key}=false`]);
}

async function mergeTree(
  path: RepoPath | WorktreePath,
  overrides: readonly string[],
  into: string,
  tip: string
): Promise<{ tree: string } | { failure: 'conflict' | 'unsupported' }> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      path,
      ...overrides,
      'merge-tree',
      '--write-tree',
      // Also tells an old Git apart: 2.37 rejects this flag as usage (129), but without it
      // reads the call as its older three-tree form and exits 128, like any other failure.
      '--no-messages',
      into,
      tip,
    ]);
    return { tree: stdout.trim() };
  } catch (error) {
    if (exitedUnclassified(error, [1])) return { failure: 'conflict' };
    if (exitedUnclassified(error, [129])) return { failure: 'unsupported' };
    throw error;
  }
}
