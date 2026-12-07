/**
 * The record of the `worktree.copyFiles` copies Git reports as untracked.
 *
 * A copy of a file the repository does not ignore shows in `git status` as untracked,
 * and every removal guard counts an untracked file as work, so a worktree holding
 * one would never be cleaned up. Creation records each such copy's path and content
 * hash in the worktree's private git dir, beside Archon's creation marker. A removal
 * read skips a path only while it is still a regular file with the recorded hash: an
 * edited copy is work again. The hash comes from the copy itself, never from the main
 * checkout, so a later change there does not decide anything here. A checkout without
 * a record (one created before the record existed, the main checkout, an adopted one)
 * keeps the strict rule.
 */

import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { lstat, readFile, writeFile } from 'fs/promises';
import { join } from 'path';

import { execFileAsync } from './exec';
import type { RepoPath, WorktreePath } from './types';
import { getGitCheckoutIdentity } from './worktree';

const COPY_RECORD = 'archon-copied-files.json';

/** A path as `git status` prints it: relative to the checkout root, `/`-separated. */
interface CopiedFile {
  path: string;
  sha256: string;
}

/**
 * Record which of the just-copied `destinations` Git reports as untracked, with the
 * hash of each one's bytes. Ignored copies never appear in status, so they are never
 * hashed. A symlink is not recorded and stays work. Writes nothing when no copy is
 * untracked; refuses to overwrite an existing record.
 */
export async function recordUntrackedCopies(
  worktreePath: WorktreePath,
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
    const absolute = join(worktreePath, path);
    if (!(await lstat(absolute)).isFile()) continue;
    files.push({ path, sha256: await sha256Of(absolute) });
  }
  if (files.length === 0) return;
  const { gitDir } = await getGitCheckoutIdentity(worktreePath);
  await writeFile(join(gitDir, COPY_RECORD), JSON.stringify({ files }), { flag: 'wx' });
}

/**
 * Whether every record of a non-empty `git status --porcelain=v1 -z` output is an
 * untracked path the checkout's copy record lists, still a regular file with the
 * recorded hash.
 */
export async function onlyUntouchedCopies(
  workingPath: RepoPath | WorktreePath,
  statusZ: string
): Promise<boolean> {
  const entries = statusEntries(statusZ);
  // Bail out at the first tracked change, before a rename's second field is reached.
  if (!entries.every(entry => entry.startsWith('?? '))) return false;
  const recorded = await readCopyRecord(workingPath);
  if (!recorded) return false;
  for (const entry of entries) {
    const path = entry.slice(3);
    const sha256 = recorded.get(path);
    if (sha256 === undefined) return false;
    const absolute = join(workingPath, path);
    if (!(await lstat(absolute)).isFile()) return false;
    if ((await sha256Of(absolute)) !== sha256) return false;
  }
  return true;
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

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
