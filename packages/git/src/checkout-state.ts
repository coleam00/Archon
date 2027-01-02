/**
 * A checkout's state that can be saved on a branch and restored: what HEAD names, the index
 * and the working files. Trees are written through a copy of the index, so reading and saving
 * a state never touch the checkout; only {@link putCheckoutBack} moves it. A state can also be
 * laid out in a second worktree ({@link addCheckoutCopy}).
 *
 * Files Git ignores are not part of a state and are never changed or removed.
 */
import { copyFile, lstat, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPathInside } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { withoutRepositorySelectors } from './archon-commit';
import { readIndexHiding } from './branch';
import { exitedUnclassified, GitFailure } from './errors';
import { execFileAsync, execFileBytes } from './exec';
import { GIT_TREE_TIMEOUT_MS } from './git-timeouts';
import { inspectRemoteHeads } from './remote-branches';
import { toRepoPath, toWorktreePath, type WorktreePath } from './types';
import { runWorktreeCommand } from './worktree-command';

export interface CheckoutState {
  commit: string;
  /** The ref HEAD names; null when detached. */
  branch: string | null;
  /** The tip of the branch the first state was on; null when that was detached or is gone. */
  branchTip: string | null;
  indexTree: string;
  /** The tracked and untracked files, without the ignored ones. */
  workTree: string;
  /**
   * Each file that differs from the commit, with a blob of its exact bytes. `workTree` holds it
   * as Git would commit it, and Git may write that back with other line endings.
   */
  open: ReadonlyMap<string, string>;
  /** What Git ignored: files, and wholly ignored folders as `dir/`. */
  ignored: readonly string[];
  /** Milliseconds, read before anything else. */
  takenAt: number;
}

/** Why a checkout's state cannot be written as trees and restored from them. */
const UNRESTORABLE = {
  no_commit: 'its branch has no commit yet',
  operation_in_progress: 'a merge, rebase, cherry-pick, revert or bisect is in progress',
  unmerged: 'it has unmerged files',
  intent_to_add: 'it has a file added with git add --intent-to-add',
  submodule: 'a submodule in it changed',
  nested_repository: 'it holds an untracked Git repository',
  sparse_checkout: 'it is a sparse checkout',
  flagged_file: 'it has a file flagged skip-worktree or assume-unchanged',
  ignored_file_in_the_way: 'an ignored file now stands where a saved file was',
} as const;

export interface UnrestorableCheckout {
  kind: 'unrestorable';
  code: keyof typeof UNRESTORABLE;
  /** A predicate of "the checkout", such as "it has unmerged files". */
  detail: string;
}

export type CheckoutRead = { kind: 'state'; state: CheckoutState } | UnrestorableCheckout;

export interface CheckoutReadOptions {
  /** Absolute folders whose contents are not part of the state. */
  exclude: readonly string[];
  /** The first state of this checkout, whose ignored and saved files a later one is held to. */
  since?: CheckoutState;
}

const MAX_BUFFER = 256 * 1024 * 1024;
const OPERATION_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
];
const ARCHON_IDENTITY = {
  GIT_AUTHOR_NAME: 'Archon',
  GIT_AUTHOR_EMAIL: 'archon@localhost',
  GIT_COMMITTER_NAME: 'Archon',
  GIT_COMMITTER_EMAIL: 'archon@localhost',
};

type Git = (args: readonly string[], input?: string) => Promise<string>;

/**
 * Git at `root`, on the checkout's own index or on `indexFile`. Hooks do not run, and a
 * line-ending warning or a file monitor cannot change what a tree holds.
 */
function gitAt(root: string, indexFile?: string): Git {
  const env = {
    ...withoutRepositorySelectors(process.env),
    ...ARCHON_IDENTITY,
    GIT_OPTIONAL_LOCKS: '0',
    ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
  };
  const config = [
    `core.hooksPath=${devNull}`,
    'core.fsmonitor=false',
    'core.safecrlf=false',
    'submodule.recurse=false',
  ].flatMap(entry => ['-c', entry]);
  return async (args, input) => {
    const { stdout } = await execFileAsync('git', [...config, ...args], {
      cwd: root,
      env,
      timeout: GIT_TREE_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      ...(input === undefined ? {} : { input }),
    });
    return stdout;
  };
}

/** Git's output without its newline; undefined when Git exited 1, its plain "no". */
async function answer(git: Git, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await git(args)).trim();
  } catch (error) {
    if (exitedUnclassified(error, [1])) return undefined;
    throw error;
  }
}

const records = (output: string): string[] => output.split('\0').filter(record => record !== '');
const nulTerminated = (paths: readonly string[]): string => paths.map(path => `${path}\0`).join('');

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

async function checkoutRoot(path: string): Promise<string> {
  // The caller's own spelling of the path, which its excluded folders share.
  const up = (await gitAt(path)(['rev-parse', '--show-cdup'])).replace(/\r?\n$/, '');
  return resolve(path, up);
}

const branchTip = (git: Git, branch: string | null): Promise<string | undefined> =>
  branch === null
    ? Promise.resolve(undefined)
    : answer(git, ['rev-parse', '--verify', '--quiet', branch]);

/** What the checkout's own status and settings say against restoring it. */
async function findUnrestorable(
  root: string,
  git: Git,
  exclude: readonly string[]
): Promise<keyof typeof UNRESTORABLE | undefined> {
  const [marks, sparse, status, hiding] = await Promise.all([
    git(['rev-parse', ...OPERATION_FILES.flatMap(name => ['--git-path', name])]),
    answer(git, ['config', '--type=bool', '--get', 'core.sparseCheckout']),
    git([
      'status',
      '--porcelain=v2',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ]),
    readIndexHiding(toWorktreePath(root)),
  ]);
  for (const mark of marks.split(/\r?\n/).filter(Boolean)) {
    if (await exists(resolve(root, mark))) return 'operation_in_progress';
  }
  if (sparse === 'true') return 'sparse_checkout';
  for (const record of records(status)) {
    const problem = unrestorableRecord(record, path => isExcluded(root, path, exclude));
    if (problem !== undefined) return problem;
  }
  return hiding.flaggedFile ? 'flagged_file' : undefined;
}

/** What one `git status --porcelain=v2` record says against restoring the checkout. */
function unrestorableRecord(
  record: string,
  excluded: (path: string) => boolean
): keyof typeof UNRESTORABLE | undefined {
  const [kind, xy, submodule] = record.split(' ', 3);
  if (kind === 'u') return 'unmerged';
  if (kind === '1' && xy === '.A') return 'intent_to_add';
  if (kind === '1' && submodule.startsWith('S')) return 'submodule';
  // Git lists files one by one here, so a folder is a repository of its own.
  return kind === '?' && record.endsWith('/') && !excluded(record.slice(2))
    ? 'nested_repository'
    : undefined;
}

function isExcluded(root: string, path: string, exclude: readonly string[]): boolean {
  const absolute = resolve(root, path);
  return exclude.some(dir => isPathInside(dir, absolute, { includeRoot: true, lexical: true }));
}

/** `git add -A` on `git`'s index, without the excluded folders. */
async function stageEverything(root: string, git: Git, exclude: readonly string[]): Promise<void> {
  const inside = exclude
    .filter(dir => isPathInside(root, dir, { lexical: true }))
    .map(dir => relative(root, dir).split(sep).join('/'));
  const left: string[] = [];
  for (const dir of inside) {
    // `git add` refuses a pathspec that names an ignored folder, and never adds from one.
    if ((await answer(git, ['check-ignore', '--quiet', '--', dir])) === undefined) left.push(dir);
  }
  await git(['add', '-A', '--', ':(top)', ...left.map(dir => `:(top,exclude,literal)${dir}`)]);
}

/** What stands on disk at a path the index does not hold: the file, or what blocks it. */
async function occupant(
  root: string,
  path: string
): Promise<{ kind: 'file' | 'blocker'; path: string } | undefined> {
  const parts = path.split('/');
  for (let end = 1; end <= parts.length; end++) {
    const prefix = parts.slice(0, end).join('/');
    let isDirectory: boolean;
    try {
      isDirectory = (await lstat(join(root, prefix))).isDirectory();
    } catch (error) {
      if (isMissingPathError(error)) return undefined;
      throw error;
    }
    if (end === parts.length) return { kind: isDirectory ? 'blocker' : 'file', path };
    if (!isDirectory) return { kind: 'blocker', path: prefix };
  }
  return undefined;
}

/**
 * Hold the staged files to the first state's view of what is ignored. An edited `.gitignore`
 * would otherwise hide a saved file from this state, or put an ignored one such as `.env` in
 * it, and restoring the first state would then delete that file.
 */
async function applyFirstIgnores(
  root: string,
  git: Git,
  since: CheckoutState
): Promise<'ignored_file_in_the_way' | undefined> {
  const staged = new Set(records(await git(['ls-files', '-z'])));
  const ignored = new Set(since.ignored);
  const wasIgnored = (path: string): boolean =>
    ignored.has(path) ||
    path.split('/').some((_, i, parts) => i > 0 && ignored.has(`${parts.slice(0, i).join('/')}/`));
  const drop = [...staged].filter(wasIgnored);
  if (drop.length > 0)
    await git(['update-index', '--force-remove', '-z', '--stdin'], nulTerminated(drop));

  const saved = records(await git(['ls-tree', '-r', '-z', '--name-only', since.workTree]));
  const hidden: string[] = [];
  const blockers = new Set<string>();
  for (const path of saved) {
    if (staged.has(path)) continue;
    const found = await occupant(root, path);
    if (found?.kind === 'file') hidden.push(path);
    else if (found?.kind === 'blocker') blockers.add(found.path);
  }
  if (hidden.length > 0)
    await git(
      ['--literal-pathspecs', 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'],
      nulTerminated(hidden)
    );
  // `read-tree -u` deletes an ignored file that is in its way without asking.
  if (blockers.size > 0) {
    const args = ['--literal-pathspecs', 'ls-files', '--others', '-z', '--', ...blockers];
    if ((await git(args)) !== '') return 'ignored_file_in_the_way';
  }
  return undefined;
}

/** Why a step failed, on one line: what Git said, without the command it was asked. */
export function failureReason(error: unknown): string {
  const said = error instanceof GitFailure ? error.stderr?.trim() : undefined;
  return (said || (error as Error).message).trim().replaceAll(/\s+/g, ' ');
}

/** Few enough paths for one Windows command line. */
const PATHS_PER_CALL = 50;

/** The blob id of each file's exact bytes; `store` also writes the blob. */
async function rawBlobs(
  git: Git,
  paths: readonly string[],
  store: boolean
): Promise<Map<string, string>> {
  const blobs = new Map<string, string>();
  for (let at = 0; at < paths.length; at += PATHS_PER_CALL) {
    const batch = paths.slice(at, at + PATHS_PER_CALL);
    const args = ['hash-object', '--no-filters', ...(store ? ['-w'] : []), '--', ...batch];
    const ids = (await git(args)).trim().split(/\r?\n/);
    for (const [i, path] of batch.entries()) blobs.set(path, ids[i]);
  }
  return blobs;
}

async function readOpenFiles(
  git: Git,
  commit: string,
  workTree: string
): Promise<Map<string, string>> {
  const changes = records(await git(['diff-tree', '-r', '-z', '--no-renames', commit, workTree]));
  // Pairs of `:<old mode> <new mode> ...` and a path. 100 is a regular file.
  const paths = changes.filter((_, i) => i % 2 === 1 && / 100\d{3} /.test(changes[i - 1]));
  return rawBlobs(git, paths, true);
}

/** Write back the exact bytes of the open files that Git wrote in another form. */
async function restoreBytes(root: string, git: Git, open: CheckoutState['open']): Promise<void> {
  const written = await rawBlobs(git, [...open.keys()], false);
  for (const [path, blob] of open) {
    if (written.get(path) === blob) continue;
    const { stdout } = await execFileBytes('git', ['cat-file', 'blob', blob], {
      cwd: root,
      env: withoutRepositorySelectors(process.env),
      timeout: GIT_TREE_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
    await writeFile(join(root, path), stdout);
  }
}

interface Capture {
  state: CheckoutState;
  /** Git on a private index that holds `state.workTree` with the files' current times. */
  staged: Git;
}

/** Read the state and hand it over with the private index it was written through. */
async function withCapture<T>(
  root: string,
  { exclude, since }: CheckoutReadOptions,
  use: (capture: Capture) => Promise<T>
): Promise<T | UnrestorableCheckout> {
  const takenAt = Date.now();
  const unrestorable = (code: keyof typeof UNRESTORABLE): UnrestorableCheckout => ({
    kind: 'unrestorable',
    code,
    detail: UNRESTORABLE[code],
  });
  const git = gitAt(root);
  const [commit, branch = null, indexPath, problem] = await Promise.all([
    answer(git, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
    answer(git, ['symbolic-ref', '--quiet', 'HEAD']),
    git(['rev-parse', '--git-path', 'index']),
    findUnrestorable(root, git, exclude),
  ]);
  if (commit === undefined) return unrestorable('no_commit');
  if (problem !== undefined) return unrestorable(problem);

  const scratch = await mkdtemp(join(tmpdir(), 'archon-checkout-'));
  try {
    const index = resolve(root, indexPath.trim());
    const copy = join(scratch, 'index');
    await copyFile(index, copy);
    // Git re-reads a file as new as its index, since a same-size edit in that second would not
    // show in the file's times. The copy must not look newer than the index it came from.
    const written = Math.floor((await stat(index)).mtimeMs / 1000);
    await utimes(copy, written, written);
    const staged = gitAt(root, copy);
    const indexTree = (await staged(['write-tree'])).trim();
    const ignored = records(
      await staged(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
    );
    await stageEverything(root, staged, exclude);
    const blocked = since && (await applyFirstIgnores(root, staged, since));
    if (blocked) return unrestorable(blocked);
    const workTree = (await staged(['write-tree'])).trim();
    const [tip = null, open] = await Promise.all([
      branchTip(git, since ? since.branch : branch),
      readOpenFiles(git, commit, workTree),
    ]);
    return await use({
      state: { commit, branch, branchTip: tip, indexTree, workTree, open, ignored, takenAt },
      staged,
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Read the checkout at `path`. Throws when Git could not answer. */
export async function readCheckoutState(
  path: WorktreePath,
  options: CheckoutReadOptions
): Promise<CheckoutRead> {
  return readAt(await checkoutRoot(path), options);
}

function readAt(root: string, options: CheckoutReadOptions): Promise<CheckoutRead> {
  return withCapture(root, options, async ({ state }) => ({ kind: 'state' as const, state }));
}

export interface LocalBranch {
  name: string;
  /** Checked out in a worktree other than this one. */
  elsewhere: boolean;
}

/**
 * Every local branch. Worktrees share them, so they are not part of a {@link CheckoutState}:
 * another run's new branch is no change of this checkout.
 */
export async function readLocalBranches(path: WorktreePath): Promise<LocalBranch[]> {
  // Two marks before the name: `*` when checked out here, `+` when checked out in any worktree.
  const format = '--format=%(HEAD)%(if)%(worktreepath)%(then)+%(else)-%(end) %(refname:lstrip=2)';
  return (await gitAt(path)(['for-each-ref', format, 'refs/heads']))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => ({ name: line.slice(3), elsewhere: line.startsWith(' +') }));
}

/** Whether two states name the same commit, branch, index and files. */
export function sameCheckout(a: CheckoutState, b: CheckoutState): boolean {
  return (
    a.commit === b.commit &&
    a.branch === b.branch &&
    a.branchTip === b.branchTip &&
    a.indexTree === b.indexTree &&
    a.workTree === b.workTree &&
    isDeepStrictEqual(a.open, b.open)
  );
}

/**
 * Save everything `now` holds on the new branch `branch`: its commits, then one commit for
 * what was staged and one for the other open edits, each only when it adds something. Commits
 * left on the first state's branch while HEAD moved elsewhere are kept as a second parent.
 * Throws when `branch` exists. The checkout is not touched.
 */
export async function saveCheckoutState(
  path: WorktreePath,
  now: CheckoutState,
  branch: string
): Promise<void> {
  const git = gitAt(path);
  let tip = now.commit;
  let tree = (await git(['rev-parse', `${now.commit}^{tree}`])).trim();
  const commit = async (next: string, message: string, parents: string[]): Promise<void> => {
    const from = parents.flatMap(parent => ['-p', parent]);
    tip = (await git(['commit-tree', next, ...from, '-m', message])).trim();
    tree = next;
  };
  if (now.indexTree !== tree)
    await commit(now.indexTree, 'Staged changes of an interrupted attempt', [tip]);
  const left = now.branchTip;
  const leftBehind =
    left !== null &&
    (await answer(git, ['merge-base', '--is-ancestor', left, now.commit])) === undefined;
  if (now.workTree !== tree || leftBehind)
    await commit(now.workTree, 'Open changes of an interrupted attempt', [
      tip,
      ...(leftBehind ? [left] : []),
    ]);
  // An empty old value means the ref must not exist yet.
  await git(['update-ref', '-m', 'archon: interrupted attempt', `refs/heads/${branch}`, tip, '']);
}

/** Move index, files and refs from `capture` to `to`. `watched` is the first state's branch. */
async function move(
  root: string,
  { state: from, staged }: Capture,
  to: CheckoutState,
  watched: string | null
): Promise<void> {
  const git = gitAt(root);
  // First, because it takes the index lock: when another writer holds it nothing has moved yet.
  await git(['read-tree', to.indexTree]);
  // Needs current file times in its index, which only the one `git add` just filled has.
  await staged(['read-tree', '-m', '-u', from.workTree, to.workTree]);
  await restoreBytes(root, git, to.open);
  const message = ['-m', 'archon: checkout put back'];
  // The branch before HEAD, so HEAD never names a branch that could not be made again.
  if (watched !== null && from.branchTip !== to.branchTip) {
    const old = from.branchTip ?? '';
    await git(
      to.branchTip === null
        ? ['update-ref', ...message, '-d', watched, old]
        : ['update-ref', ...message, watched, to.branchTip, old]
    );
  }
  if (to.branch === null) await git(['update-ref', ...message, '--no-deref', 'HEAD', to.commit]);
  else await git(['symbolic-ref', ...message, 'HEAD', to.branch]);
  // Exit 1 says some file differs from the index, which an open edit does.
  await answer(git, ['update-index', '-q', '--refresh']);
}

/** Undefined when the checkout reads as `state`, else why not, as a predicate of it. */
async function differsFrom(
  root: string,
  options: CheckoutReadOptions,
  state: CheckoutState
): Promise<string | undefined> {
  const read = await readAt(root, options);
  if (read.kind === 'unrestorable') return read.detail;
  return sameCheckout(read.state, state) ? undefined : 'it did not come back as it was noted';
}

/**
 * Bring a checkout that a failed {@link move} left somewhere between `now` and `first` to
 * `now`. Files in neither state are left alone: taking back an attempt's `.gitignore` can make
 * files visible that it had ignored, and they are not saved anywhere.
 */
async function bringForward(
  root: string,
  options: CheckoutReadOptions & { since: CheckoutState },
  now: CheckoutState
): Promise<void> {
  // The index names again what the attempt tracked, so its files on disk are found.
  await gitAt(root)(['read-tree', now.indexTree]);
  const refused = await withCapture(root, options, async ({ state, staged }) => {
    const known = new Set<string>();
    for (const tree of [now.workTree, options.since.workTree])
      for (const path of records(await staged(['ls-tree', '-r', '-z', '--name-only', tree])))
        known.add(path);
    const unknown = records(await staged(['ls-files', '-z'])).filter(path => !known.has(path));
    if (unknown.length > 0)
      await staged(['update-index', '--force-remove', '-z', '--stdin'], nulTerminated(unknown));
    const workTree = (await staged(['write-tree'])).trim();
    await move(root, { state: { ...state, workTree }, staged }, now, options.since.branch);
    return undefined;
  });
  if (refused !== undefined) throw new Error(refused.detail);
}

/**
 * Put the checkout back from `now` to `first`, and read it again to prove it. When that fails
 * the checkout is brought back to `now` and the reason returned. Throws when it is then not
 * at `now` either: nothing may go on in a half-restored checkout.
 */
export async function putCheckoutBack(
  path: WorktreePath,
  now: CheckoutState,
  first: CheckoutState,
  exclude: readonly string[]
): Promise<{ put: true } | { put: false; reason: string }> {
  const root = await checkoutRoot(path);
  if (first.branch !== null && now.branch !== first.branch) {
    const format = '--format=%(worktreepath)';
    const elsewhere = (await gitAt(root)(['for-each-ref', format, first.branch])).trim();
    if (elsewhere !== '')
      return { put: false, reason: `its branch is now checked out at ${elsewhere}` };
  }
  const options = { exclude, since: first };
  let failed: string | undefined;
  let changed = false;
  try {
    const refused = await withCapture(root, options, async capture => {
      changed = !sameCheckout(capture.state, now);
      if (!changed) await move(root, capture, first, first.branch);
      return undefined;
    });
    if (refused !== undefined) return { put: false, reason: refused.detail };
    if (changed) return { put: false, reason: 'it changed while it was being saved' };
    failed = await differsFrom(root, options, first);
  } catch (error) {
    failed = failureReason(error);
  }
  if (failed === undefined) return { put: true };
  // Nothing moved when the index was locked, and then the way back is locked too.
  const back = await bringForward(root, options, now).catch((error: unknown) => error as Error);
  const left = await differsFrom(root, options, now);
  if (left === undefined) return { put: false, reason: failed };
  throw new Error(
    `The checkout at ${root} could not be put back (${failed}), nor returned to how the attempt left it (${back === undefined ? left : failureReason(back)}).`
  );
}

export interface CheckoutCopy {
  /** The root of the checkout the copy was made from. */
  source: string;
  root: WorktreePath;
  /** The copy's counterpart of the folder it was made from, which may be below the root. */
  path: WorktreePath;
}

/**
 * Lay `state`, read from the checkout at `from`, out in a new worktree at `dest`, with HEAD
 * detached. Throws when it does not read as `state` afterwards; what is at `dest` is then the
 * caller's to remove. Files Git ignores are not in it.
 */
export async function addCheckoutCopy(
  from: WorktreePath,
  state: CheckoutState,
  dest: string
): Promise<CheckoutCopy> {
  const source = await checkoutRoot(from);
  await runWorktreeCommand(source, {
    run: 'add',
    path: dest,
    checkout: state.commit,
    detach: true,
  });
  const root = toWorktreePath(dest);
  await restoreCheckoutCopy(root, state);
  return { source, root, path: toWorktreePath(join(dest, relative(source, resolve(from)))) };
}

/** Bring a copy back to `state`, such as after a setup command ran in it, and prove it. */
export async function restoreCheckoutCopy(root: WorktreePath, state: CheckoutState): Promise<void> {
  // The source has the branch checked out, so the copy names the commit alone.
  const target = { ...state, branch: null, branchTip: null };
  const now = await readAt(root, { exclude: [], since: target });
  if (now.kind === 'unrestorable') throw new Error(now.detail);
  if (sameCheckout(now.state, target)) return;
  const result = await putCheckoutBack(root, now.state, target, []);
  if (!result.put) throw new Error(result.reason);
}

/**
 * Whether commits made since `first` are already on a remote. Commits older than `first` do
 * not count: a repair often merges a base it fetched. `unknown` when a remote cannot be read.
 * `env` is what the remotes are read with.
 */
export async function attemptPushed(
  path: WorktreePath,
  first: CheckoutState,
  now: CheckoutState,
  env: NodeJS.ProcessEnv
): Promise<{ pushed: boolean } | { pushed: 'unknown'; remote: string }> {
  const git = gitAt(path);
  const tips = [now.commit, ...(now.branchTip === null ? [] : [now.branchTip])];
  const since = Math.floor(first.takenAt / 1000);
  const made = async (...not: string[]): Promise<string[]> =>
    (await git(['rev-list', '--timestamp', ...tips, `^${first.commit}`, ...not]))
      .split('\n')
      .map(line => line.trim().split(' '))
      .flatMap(([time, commit]) => (commit && Number(time) >= since ? [commit] : []));
  const commits = new Set(await made());
  if (commits.size === 0) return { pushed: false };
  if ((await made('--not', '--remotes')).length < commits.size) return { pushed: true };
  for (const remote of (await git(['remote'])).split(/\r?\n/).filter(Boolean)) {
    const read = await inspectRemoteHeads({
      kind: 'local',
      repoPath: toRepoPath(path),
      remote,
      env,
    });
    if (read.status === 'unavailable') return { pushed: 'unknown', remote };
    if (read.commits.some(commit => commits.has(commit))) return { pushed: true };
  }
  return { pushed: false };
}
