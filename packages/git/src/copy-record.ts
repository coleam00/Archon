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
 * Only merged cleanup lets untouched copies go, after its verdict has ruled out an open
 * PR; every other remover keeps `readRemovalWork`. Nothing here touches the
 * checkout: the provider's removal passes Git one `--force` and Git does the rest.
 */

import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { lstat, readFile, stat, writeFile } from 'fs/promises';
import { join, relative, sep } from 'path';
import { isMissingPathError } from '@archon/paths/missing-path';

import { readIndexHiding, readRemovalStatus, type RemovalWork } from './branch';
import { execFileAsync } from './exec';
import { GIT_TREE_TIMEOUT_MS } from './git-timeouts';
import type { RepoPath, WorktreePath } from './types';
import { getGitCheckoutIdentity } from './worktree';

const COPY_RECORD = 'archon-copied-files.json';

/** A path as `git status` prints it: relative to the checkout root, `/`-separated. */
interface CopiedFile {
  path: string;
  sha256: string;
}

/**
 * What a checkout holds that removal would discard: `RemovalWork`, or only untouched
 * recorded copies.
 */
export type UncommittedWork = RemovalWork | 'untouched-copies';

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
  // The copy resolves each destination with `join(worktree, destination)`, so `/a` and
  // `./a` name `a`; Git reads a leading `/` as outside the repository. `:(literal)` keeps
  // an entry with glob characters from matching other paths.
  const pathspecs = destinations.map(destination => {
    const path = relative(worktreePath, join(worktreePath, destination)).split(sep).join('/');
    return `:(literal)${path || '.'}`;
  });
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      worktreePath,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      ...pathspecs,
    ],
    { timeout: GIT_TREE_TIMEOUT_MS }
  );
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

/**
 * `readRemovalWork`'s read, with untouched recorded copies set apart. A present flagged
 * file wins over everything, as in the strict read. Copies are set apart only when the
 * index hides nothing at all: removing them takes one `--force`, which would also pass
 * Git's refusal of a checkout with a submodule, so a checkout with one keeps counting its
 * copies as status work.
 */
export async function readUncommittedWork(
  workingPath: RepoPath | WorktreePath
): Promise<UncommittedWork> {
  const status = await readRemovalStatus(workingPath);
  const hiding = await readIndexHiding(workingPath);
  if (hiding.flaggedFile) return 'flagged_file';
  if (status.length === 0) return 'none';
  if (hiding.submodule || !(await untouchedCopies(workingPath, status))) return 'status';
  return 'untouched-copies';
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
    if (isMissingPathError(error)) return null;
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
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/** Whether `path` reads as a regular file, following symlinks; false when it is absent. */
async function readsAsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
