/**
 * A guarded node's own copy of the checkout (#7041). In a parallel layer of
 * `mutates_checkout: false` nodes each node works in its own copy, so a write fails
 * only the node that made it.
 */
import { cp, lstat, mkdir, readdir, readlink, rm, symlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve as resolvePath } from 'path';
import { execFileAsync } from '@archon/git';
import { isPathInside } from '@archon/paths';
import { getNodeScratchDir } from '@archon/paths/archon-paths';
import {
  changedPaths,
  checkoutSnapshotExcludes,
  isInsideAny,
  snapshotCheckout,
} from './checkout-guard';
import type { RunLayersContext } from './run-context';
import { getLog } from './log';

/**
 * The context a guarded node in a copied layer dispatches with: `cwd` is its copy under
 * `$NODE_SCRATCH_DIR/checkout`, released with the node's scratch. Some checkouts are not
 * copied and the node works in the shared checkout as before: one the guard cannot
 * observe (not a Git repository), where nothing fails a sibling; one with checked-out
 * submodules, whose working trees a worktree cannot carry; and one whose uncommitted
 * changes rename a path or change its kind, which the copy does not replay. A copy that
 * cannot be built throws, failing the node, rather than falling back to the shared
 * checkout.
 */
export async function inCheckoutCopy(
  ctx: RunLayersContext,
  invocationId: string
): Promise<RunLayersContext> {
  const dest = join(getNodeScratchDir(ctx.artifactsDir, invocationId), 'checkout');
  const cwd = await copyCheckout(ctx.cwd, dest, checkoutSnapshotExcludes(ctx.cwd, ctx));
  return cwd === undefined ? ctx : { ...ctx, cwd, checkoutCopy: { checkout: ctx.cwd } };
}

type Git = (cwd: string, args: string[]) => Promise<{ stdout: string }>;

const git: Git = (cwd, args) => execFileAsync('git', args, { cwd, timeout: 60_000 });

/**
 * Build `dest` as a copy of the repository holding `checkout`: a detached worktree at its
 * HEAD with its index, its dirty and untracked files, and links to its ignored files.
 * Returns the copy's counterpart of `checkout`, or `undefined` when it is not copied.
 * Paths inside `excludeDirs` (the engine's own roots) are left out.
 */
async function copyCheckout(
  checkout: string,
  dest: string,
  excludeDirs: readonly string[]
): Promise<string | undefined> {
  const source = await snapshotCheckout(checkout, excludeDirs);
  if (source === undefined) return undefined;
  // Keep the checkout's lexical spelling, as the snapshot does.
  const { stdout: cdup } = await git(checkout, ['rev-parse', '--show-cdup']);
  const root = resolvePath(checkout, cdup.replace(/\r?\n$/, ''));
  const head = await readHead(root);
  if (head === undefined) throw new Error(`Cannot copy the checkout ${root}: it has no commit.`);
  // Git iterates only checked-out submodules here; their contents would be missing.
  const { stdout: submodules } = await git(root, ['submodule', 'foreach', '--quiet', 'pwd']);
  if (submodules.trim() !== '') {
    getLog().warn({ checkout: root }, 'dag_checkout_copy_skipped_submodules');
    return undefined;
  }
  // A rename or copy (`R`, `C`), a kind change Git reports (`T`, a file now a link), or a
  // directory or other non-file where a tracked file was: the copy replays only files,
  // links and nested repositories (`dir/`) at their own paths.
  const changesKind = [...source].some(
    ([path, { status, content }]) =>
      /[RCT]/.test(status) || (content.kind === 'other' && !path.endsWith('/'))
  );
  if (changesKind) {
    getLog().warn({ checkout: root }, 'dag_checkout_copy_skipped_kind_change');
    return undefined;
  }

  await git(root, ['worktree', 'add', '--detach', '--no-checkout', dest, head]);
  // The checkout's index, staged changes included. Copied as a file rather than written
  // as a tree: `write-tree` takes the index lock, which concurrent siblings contend for.
  // Git replaces an index by rename, so the copy is never half-written.
  // A split index keeps most entries in a shared file beside it, so those come too.
  const [sourceIndex, destIndex] = [await indexPath(root), await indexPath(dest)];
  for (const name of await readdir(dirname(sourceIndex))) {
    if (name.startsWith('sharedindex.')) {
      await cp(join(dirname(sourceIndex), name), join(dirname(destIndex), name));
    }
  }
  await cp(sourceIndex, destIndex);
  await git(dest, ['checkout-index', '-a', '-f', '-u']);
  // The working tree as Git reports it dirty: the guard's own list. A nested repository,
  // which Git lists as one `dir/` entry, is copied whole.
  for (const [path, entry] of source) {
    const target = join(dest, path);
    await rm(target, { recursive: true, force: true });
    if (entry.content.kind === 'missing') continue;
    await mkdir(dirname(target), { recursive: true });
    await cp(entry.absolute, target, { recursive: true, verbatimSymlinks: true });
  }
  await linkIgnored(root, dest, excludeDirs);

  const cwd = join(dest, relative(root, checkout));
  await assertCopyMatches(checkout, cwd, head, excludeDirs);
  return cwd;
}

async function readHead(root: string): Promise<string | undefined> {
  try {
    return (await git(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).stdout.trim();
  } catch {
    return undefined;
  }
}

async function indexPath(cwd: string): Promise<string> {
  const { stdout } = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  return stdout.trim();
}

/**
 * Ignored files stay the checkout's own (dependencies, local provider configuration):
 * linked, not copied, so a write into one reaches the checkout as it would without the
 * copy. A directory is a real directory of linked children, since a link in its place
 * would not match a directory-only pattern such as `node_modules/`.
 *
 * A link inside ignored data that leads back into the project's own files, such as a
 * workspace package under `node_modules`, is the exception: it is recreated to lead into
 * the copy, and the directories above it are mirrored rather than linked, so a write
 * through it lands in the copy instead of a tracked file of the checkout. A `.gitignore`
 * in ignored data is copied, with its directories mirrored, for Git to keep reading it.
 */
async function linkIgnored(
  root: string,
  dest: string,
  excludeDirs: readonly string[]
): Promise<void> {
  const { stdout } = await git(root, ['status', '--porcelain=v1', '-z', '--ignored=traditional']);
  const ignored = stdout
    .split('\0')
    .filter(record => record.startsWith('!! '))
    .map(record => record.slice(3))
    .filter(path => !isInsideAny(resolvePath(root, path), excludeDirs));
  const outside = [
    ...ignored.map(path => resolvePath(root, path)),
    ...excludeDirs,
    join(root, '.git'),
  ];
  // The project file a link in ignored data leads to, if it leads into the project.
  const projectTarget = async (link: string): Promise<string | undefined> => {
    const target = resolvePath(dirname(link), await readlink(link));
    const inProject =
      isPathInside(root, target, { includeRoot: true, lexical: true }) &&
      !isInsideAny(target, outside);
    return inProject ? target : undefined;
  };
  const place = async (source: string, at: string, isLink: boolean): Promise<void> => {
    // Git does not read a `.gitignore` through a link, so one in ignored data (a directory
    // that ignores itself, such as husky's `.husky/_`) is copied to keep it ignored.
    if (!isLink && basename(source) === '.gitignore') return cp(source, at);
    const target = isLink ? await projectTarget(source) : undefined;
    await symlink(
      target === undefined ? source : relative(dirname(at), join(dest, relative(root, target))),
      at
    );
  };
  for (const path of ignored) {
    const source = resolvePath(root, path);
    const at = join(dest, path);
    await mkdir(dirname(at), { recursive: true });
    if (!path.endsWith('/')) {
      await place(source, at, (await lstat(source)).isSymbolicLink());
      continue;
    }
    const mirrored = await mirroredDirs(source, projectTarget, excludeDirs);
    const mirror = async (from: string, to: string): Promise<void> => {
      await mkdir(to, { recursive: true });
      for (const child of await readdir(from, { withFileTypes: true })) {
        const childFrom = join(from, child.name);
        if (isInsideAny(childFrom, excludeDirs)) continue;
        if (mirrored.has(childFrom)) await mirror(childFrom, join(to, child.name));
        else await place(childFrom, join(to, child.name), child.isSymbolicLink());
      }
    };
    await mirror(source, at);
  }
}

/**
 * The directories under `dir` that are mirrored into the copy instead of linked: those
 * holding, at any depth, a link leading into the project or a `.gitignore`, which Git
 * would not read through a linked directory.
 */
async function mirroredDirs(
  dir: string,
  projectTarget: (link: string) => Promise<string | undefined>,
  excludeDirs: readonly string[]
): Promise<Set<string>> {
  const { links, gitignores } = await walk(dir, excludeDirs);
  const held = [...gitignores];
  for (const link of links) if ((await projectTarget(link)) !== undefined) held.push(link);
  const mirrored = new Set<string>();
  for (const path of held) {
    for (let up = dirname(path); up !== dir && !mirrored.has(up); up = dirname(up)) {
      mirrored.add(up);
    }
  }
  return mirrored;
}

/** The links and `.gitignore` files at any depth under `dir`, outside the engine's roots. */
async function walk(
  dir: string,
  excludeDirs: readonly string[]
): Promise<{ links: string[]; gitignores: string[] }> {
  const found = { links: [] as string[], gitignores: [] as string[] };
  const pending = [dir];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const child of await readdir(next, { withFileTypes: true })) {
      const path = join(next, child.name);
      if (isInsideAny(path, excludeDirs)) continue;
      // Links are not followed.
      if (child.isDirectory()) pending.push(path);
      else if (child.isSymbolicLink()) found.links.push(path);
      else if (child.name === '.gitignore') found.gitignores.push(path);
    }
  }
  return found;
}

/**
 * Judge the copy as the guard would: what the node is shown must be the checkout's state
 * now, so a copy bug or a concurrent outside write fails the node instead.
 */
async function assertCopyMatches(
  checkout: string,
  copy: string,
  head: string,
  excludeDirs: readonly string[]
): Promise<void> {
  const [now, copied, headNow] = await Promise.all([
    snapshotCheckout(checkout, excludeDirs),
    snapshotCheckout(copy, []),
    readHead(checkout),
  ]);
  if (now === undefined || copied === undefined) {
    throw new Error(`Cannot compare the copy ${copy} with the checkout ${checkout}.`);
  }
  const differs = changedPaths(now, copied).concat(headNow === head ? [] : ['HEAD']);
  if (differs.length > 0) {
    throw new Error(
      `The copy of the checkout ${checkout} does not match it: ${differs.sort().slice(0, 10).join(', ')}`
    );
  }
}
