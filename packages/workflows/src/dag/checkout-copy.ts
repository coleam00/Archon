/**
 * A guarded node's own copy of the checkout (#7041). In a parallel layer of
 * `mutates_checkout: false` nodes each node works in its own copy, so a write fails
 * only the node that made it.
 */
import { cp, mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative, resolve as resolvePath } from 'path';
import { execFileAsync } from '@archon/git';
import { getNodeScratchDir } from '@archon/paths/archon-paths';
import {
  changedPaths,
  checkoutSnapshotExcludes,
  isInsideAny,
  snapshotCheckout,
} from './checkout-guard';
import type { RunLayersContext } from './run-context';

/**
 * The context a guarded node in a copied layer dispatches with: `cwd` is its copy under
 * `$NODE_SCRATCH_DIR/checkout`, released with the node's scratch. A checkout the guard
 * cannot observe (not a Git repository) is not copied: the guard skips it, so nothing
 * there fails a sibling. A copy that cannot be built throws, failing the node, rather
 * than falling back to the shared checkout.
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
 * Returns the copy's counterpart of `checkout`, or `undefined` when Git cannot observe
 * `checkout`. Paths inside `excludeDirs` (the engine's own roots) are left out.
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

  await git(root, ['worktree', 'add', '--detach', '--no-checkout', dest, head]);
  // The checkout's index, staged changes included. Copied as a file rather than written
  // as a tree: `write-tree` takes the index lock, which concurrent siblings contend for.
  // Git replaces an index by rename, so the copy is never half-written.
  await cp(await indexPath(root), await indexPath(dest));
  await git(dest, ['checkout-index', '-a', '-f', '-u']);
  // The working tree as Git reports it dirty: the guard's own list.
  for (const [path, entry] of source) {
    const target = join(dest, path);
    if (entry.content.kind === 'missing') {
      await rm(target, { recursive: true, force: true });
    } else {
      await mkdir(dirname(target), { recursive: true });
      await cp(entry.absolute, target, { recursive: true, verbatimSymlinks: true, force: true });
    }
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
 * linked, not copied. A directory is a real directory of linked children, since a link
 * in its place would not match a directory-only pattern such as `node_modules/`.
 */
async function linkIgnored(
  root: string,
  dest: string,
  excludeDirs: readonly string[]
): Promise<void> {
  const { stdout } = await git(root, ['status', '--porcelain=v1', '-z', '--ignored=traditional']);
  for (const record of stdout.split('\0')) {
    if (!record.startsWith('!! ')) continue;
    const path = record.slice(3);
    const absolute = resolvePath(root, path);
    if (isInsideAny(absolute, excludeDirs)) continue;
    const target = join(dest, path);
    await mkdir(dirname(target), { recursive: true });
    if (!path.endsWith('/')) {
      await symlink(absolute, target);
      continue;
    }
    await mkdir(target, { recursive: true });
    for (const child of await readdir(absolute)) {
      await symlink(join(absolute, child), join(target, child));
    }
  }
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
