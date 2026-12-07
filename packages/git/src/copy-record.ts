/**
 * The record of the `worktree.copyFiles` copies Git reports as untracked.
 *
 * A copy of a file the repository does not ignore shows in `git status` as untracked,
 * and every removal guard counts an untracked file as work, so a worktree holding one
 * would never be cleaned up. Creation records each such copy's path and content hash in
 * the worktree's private git dir, beside Archon's creation marker. A path counts as an
 * untouched copy only while it is still a regular file with the recorded hash: an edited
 * copy is work again. The hash is taken at creation, never compared with the main
 * checkout later, so a later change there decides nothing. A checkout without a record
 * (one created before the record existed, the main checkout) keeps the strict rule.
 *
 * Only the merged sweep sets untouched copies aside, after its verdict has ruled out an
 * open PR; every other remover keeps `hasUncommittedChangesStrict`.
 */

import { createHash } from 'crypto';
import { constants, createReadStream } from 'fs';
import { copyFile, lstat, mkdir, readFile, rm, stat, unlink, writeFile } from 'fs/promises';
import { dirname, join } from 'path';

import { readRemovalStatus } from './branch';
import { execFileAsync } from './exec';
import type { RepoPath, WorktreePath } from './types';
import { getGitCheckoutIdentity } from './worktree';

const COPY_RECORD = 'archon-copied-files.json';
/** Where removal holds the copies while Git decides, inside the same git dir. */
const COPIES_ASIDE = 'archon-copies-aside';

/** A path as `git status` prints it: relative to the checkout root, `/`-separated. */
interface CopiedFile {
  path: string;
  sha256: string;
}

/**
 * What a checkout holds that removal would discard: nothing, only untouched recorded
 * copies, or work.
 */
export type UncommittedWork = 'none' | 'untouched-copies' | 'work';

/**
 * Record the just-copied `destinations` that Git reports as untracked. A path is recorded
 * only when it is a regular file whose bytes equal what its source reads as, so a
 * file something else wrote under a copied directory (a post-checkout hook, say) stays
 * work. Ignored copies never appear in status and are never hashed. A symlink is not
 * recorded. Writes nothing when no copy qualifies; refuses to overwrite a record.
 */
export async function recordUntrackedCopies(
  worktreePath: WorktreePath,
  sourceRoot: string,
  destinations: readonly string[]
): Promise<void> {
  if (destinations.length === 0) return;
  // `:(literal)` keeps a copyFiles entry with glob characters from matching other paths.
  const { stdout } = await execFileAsync('git', [
    '-C',
    worktreePath,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    ...destinations.map(destination => `:(literal)${destination}`),
  ]);
  const files: CopiedFile[] = [];
  for (const entry of statusEntries(stdout)) {
    if (!entry.startsWith('?? ')) continue;
    const path = entry.slice(3);
    const copy = join(worktreePath, path);
    const source = join(sourceRoot, path);
    // The copy follows a symlinked source (copyFile reads through it), so only the
    // destination must be a regular file; its bytes must equal what the source reads as.
    if (!(await isRegularFile(copy)) || !(await readsAsFile(source))) continue;
    const sha256 = await sha256Of(copy);
    if (sha256 === (await sha256Of(source))) files.push({ path, sha256 });
  }
  if (files.length === 0) return;
  const { gitDir } = await getGitCheckoutIdentity(worktreePath);
  await writeFile(join(gitDir, COPY_RECORD), JSON.stringify({ files }), { flag: 'wx' });
}

/** `hasUncommittedChangesStrict`'s read, with untouched recorded copies set apart. */
export async function readUncommittedWork(
  workingPath: RepoPath | WorktreePath
): Promise<UncommittedWork> {
  const status = await readRemovalStatus(workingPath);
  if (status.length === 0) return 'none';
  return (await untouchedCopies(workingPath, status)) ? 'untouched-copies' : 'work';
}

/**
 * Run `remove` with the checkout's untouched recorded copies moved into its private git
 * dir, so Git's own removal sees no untracked file and stays the final word on everything
 * else (a lock, an initialized submodule). When the checkout holds anything else nothing
 * moves, and `remove` meets the checkout as it is. Whatever `remove` does, copies still
 * set aside afterwards go back: a removal Git refused leaves the checkout as it was. A
 * removal that succeeded took the git dir, and the copies with it.
 */
export async function withUntouchedCopiesAside<T>(
  workingPath: RepoPath | WorktreePath,
  remove: () => Promise<T>
): Promise<T> {
  const status = await readRemovalStatus(workingPath);
  const copies = status.length > 0 ? await untouchedCopies(workingPath, status) : null;
  if (!copies) return remove();
  const aside = join((await getGitCheckoutIdentity(workingPath)).gitDir, COPIES_ASIDE);
  // A leftover from a restore that failed holds the only copy of those files.
  if (await exists(aside)) throw new Error(`Copies from an earlier removal remain at ${aside}`);
  try {
    for (const path of copies) await moveFile(join(workingPath, path), join(aside, path));
    return await remove();
  } finally {
    // Only what is still aside goes back: a move that failed partway left the rest in place.
    if (await exists(aside)) {
      for (const path of copies) {
        if (await exists(join(aside, path))) {
          await moveFile(join(aside, path), join(workingPath, path));
        }
      }
      await rm(aside, { recursive: true });
    }
  }
}

/**
 * Copy then unlink, so a move works across filesystems (the git dir may live on another)
 * and never overwrites a file at the destination.
 */
async function moveFile(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to, constants.COPYFILE_EXCL);
  await unlink(from);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The paths of a non-empty `git status --porcelain=v1 -z` output when every record is an
 * untracked path the copy record lists, still a regular file with the recorded hash;
 * otherwise null.
 */
async function untouchedCopies(
  workingPath: RepoPath | WorktreePath,
  statusZ: string
): Promise<string[] | null> {
  const entries = statusEntries(statusZ);
  // Bail out at the first tracked change, before a rename's second field is reached.
  if (!entries.every(entry => entry.startsWith('?? '))) return null;
  const recorded = await readCopyRecord(workingPath);
  if (!recorded) return null;
  const paths = entries.map(entry => entry.slice(3));
  for (const path of paths) {
    const sha256 = recorded.get(path);
    if (sha256 === undefined) return null;
    const absolute = join(workingPath, path);
    if (!(await isRegularFile(absolute))) return null;
    if ((await sha256Of(absolute)) !== sha256) return null;
  }
  return paths;
}

/** The recorded hash of each copied path, or null when the checkout has no record. */
async function readCopyRecord(
  workingPath: RepoPath | WorktreePath
): Promise<Map<string, string> | null> {
  const { gitDir } = await getGitCheckoutIdentity(workingPath);
  const file = join(gitDir, COPY_RECORD);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // A broken record is reported, not read as strict or as clean: either guess could be wrong.
  const malformed = (cause?: unknown): Error =>
    new Error(`Malformed worktree copy record at ${file}`, { cause });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw malformed(error);
  }
  // Only `files[].path` and `files[].sha256` are read, so a later version can add keys.
  if (typeof parsed !== 'object' || parsed === null || !('files' in parsed)) throw malformed();
  const { files } = parsed;
  if (!Array.isArray(files)) throw malformed();
  const recorded = new Map<string, string>();
  for (const file of files as unknown[]) {
    if (typeof file !== 'object' || file === null) throw malformed();
    const { path, sha256 } = file as Partial<Record<keyof CopiedFile, unknown>>;
    if (typeof path !== 'string' || typeof sha256 !== 'string') throw malformed();
    recorded.set(path, sha256);
  }
  return recorded;
}

/** The records of `git status -z` output, without the empty entry after the final NUL. */
function statusEntries(statusZ: string): string[] {
  return statusZ.split('\0').filter(entry => entry.length > 0);
}

/** Whether `path` is a regular file, not following a symlink; false when it is absent. */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Whether `path` reads as a regular file, following symlinks; false when it is absent. */
async function readsAsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
