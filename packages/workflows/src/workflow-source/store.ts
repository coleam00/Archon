/**
 * The shared store of frozen workflow sources: one entry per distinct capture, named by its
 * content key, and one directory link per run pointing at the entry it captured.
 *
 * The link is a run's only reference to its entry. Publication creates a link under the
 * store's lock, then marks the entry as linked. Only then, with the lock released, does it
 * verify an entry that was already stored: the link keeps the entry in the store meanwhile.
 * Reclamation reads the links without the lock, since starts wait on it and the links grow with
 * every run, and holds it only to withdraw the unlinked entries whose mark has not moved since
 * before that read. So cleanup never removes an entry a publication has chosen, and an entry
 * whose last link is gone can be reclaimed at once rather than after an age margin. The lock is
 * the file store's cross-process lock, whose holder is a recorded process, not a timer. Work
 * under it is synchronous and never reads an entry's files, so neither a large source nor a
 * holder busy with other work keeps other starts waiting.
 *
 * An entry is read-only from publication until it is withdrawn: every write bit is stripped
 * from its files and directories. Every run on an entry reaches it through its own link, so a
 * write through one link (a script writing beside itself, Python's bytecode cache) would
 * change the bytes every other run on that entry verifies, and fail them all. Sealed, the
 * write fails in the process that tried it. Root ignores the bits, and on Windows a read-only
 * directory still accepts new files; there the integrity check remains the only guard.
 */
import { randomUUID } from 'crypto';
import {
  chmodSync,
  constants,
  lstatSync,
  renameSync,
  symlinkSync,
  utimesSync,
  type Stats,
} from 'fs';
import { access, chmod, lstat, mkdir, readdir, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, relative } from 'path';
import { getWorkflowSourceStoreDirForRunDir } from '@archon/paths/archon-paths';
import { restoreWrite } from '@archon/paths/writable-tree';
import { withFileStoreLockSync } from '../file-store/lock';
import {
  WorkflowSourceGoneError,
  WorkflowSourceIntegrityError,
  isSystemError,
  sourceReadError,
} from './integrity';
import { loadWorkflowSource } from './load';
import { getLog } from './log';
import { entryKey, readManifest, type WorkflowSourceManifest } from './manifest';

/** An entry's name: a content key. */
const ENTRY_NAME = /^[0-9a-f]{64}$/;
/** An unreferenced entry moved out of the store under the lock, then removed outside it. */
const WITHDRAWN_PREFIX = '.removing-';

/**
 * Publish a staged capture as a run's source: store it once in the project store beside
 * `runRoot`'s runs directory, named by its {@link entryKey}, and make `runRoot` a directory
 * link to that entry. Returns the key, which the run records beside its digest. The store is
 * derived from the logical `runRoot`, as {@link assertRecordedEntry} derives it on resume, so
 * publication and resume address the same store even when the runs directory is a link.
 *
 * An existing entry is verified against the staged capture's digest and key after the run
 * links to it and outside the lock. A damaged entry refuses the run and takes its link back,
 * and nothing reads `runRoot` before this returns, so it never serves one. `runRoot` stays
 * the path every reader, container mount and run record uses; removing it (cleanup, a
 * released queued launch, an owner's reclaim) removes only the link. `staging` is consumed:
 * it becomes the entry, or is removed once an existing one is verified. Linking marks the
 * entry, so a sweep already reading the run links keeps it. A publication
 * that fails leaves `staging` writable, as it found it, for the caller to remove.
 *
 * The capture's contents are sealed before it is keyed, so the key covers the read-only modes
 * every later load of the entry sees. Its root is sealed only once it is the entry: moving a
 * read-only directory to another parent is refused, and the key does not read the root's
 * own mode. A writable entry an older build stored keeps its own key, and its runs.
 */
export async function publishCapture(opts: { staging: string; runRoot: string }): Promise<string> {
  const { staging, runRoot } = opts;
  const storeDir = getWorkflowSourceStoreDirForRunDir(runRoot);
  const manifest = await readManifest(staging);
  let key: string;
  let moved: boolean;
  try {
    await sealContents(staging);
    key = await entryKey(staging, manifest);
    const entry = join(storeDir, key);
    await mkdir(storeDir, { recursive: true });
    // A stale per-run directory or link from an earlier attempt is replaced, as the move
    // into place always did.
    await rm(runRoot, { recursive: true, force: true });
    await mkdir(dirname(runRoot), { recursive: true });
    const target = await linkTarget(runRoot, storeDir, key);
    moved = await withFileStoreLockSync(storeDir, () => {
      const absent = !isStoredEntry(entry);
      if (absent) {
        renameSync(staging, entry);
        chmodSync(entry, withoutWrite(lstatSync(entry).mode));
      }
      // Link, then mark. A sweep reads marks without the lock, before it reads the links: one
      // that already sees this mark must be sure to find this link.
      symlinkSync(target, runRoot, process.platform === 'win32' ? 'junction' : 'dir');
      markLinked(entry);
      return absent;
    });
    if (!moved) await verifyLinked(runRoot, entry, manifest, key);
  } catch (error) {
    // Once moved, `staging` is gone and this is a no-op: the entry stays sealed.
    await restoreWrite(staging).catch((restoreError: unknown) => {
      getLog().warn({ staging, err: restoreError }, 'workflow.source_staging_unseal_failed');
    });
    throw error;
  }
  if (!moved) {
    await restoreWrite(staging);
    await rm(staging, { recursive: true, force: true });
  }
  return key;
}

/** Verify the stored `entry` that `runRoot` now links to; a run it refuses keeps no link. */
async function verifyLinked(
  runRoot: string,
  entry: string,
  manifest: WorkflowSourceManifest,
  key: string
): Promise<void> {
  try {
    await loadWorkflowSource(entry, manifest.digest, manifest.source_config, key);
  } catch (error) {
    await rm(runRoot, { recursive: true, force: true }).catch((unlinkError: unknown) => {
      getLog().warn({ runRoot, err: unlinkError }, 'workflow.source_refused_link_remove_failed');
    });
    throw error;
  }
}

/**
 * Strip every write bit from everything under `dir`, children before their directory.
 * Captures copy files and never links, but a link is skipped rather than followed all the
 * same.
 */
async function sealContents(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sealContents(path);
    if (entry.isDirectory() || entry.isFile())
      await chmod(path, withoutWrite((await lstat(path)).mode));
  }
}

function withoutWrite(mode: number): number {
  return mode & ~0o222;
}

/**
 * Fail unless a sweep can withdraw `entry` from the store: withdrawal renames it out of the
 * store directory, which needs write and search there, and gives write back to the entry
 * itself (see {@link withdrawUnreferencedEntries}). A dry run asks this rather than whether
 * the sealed entry could be removed where it stands.
 */
export async function assertWithdrawable(entry: string): Promise<void> {
  await lstat(entry);
  await access(dirname(entry), constants.W_OK | constants.X_OK);
}

/**
 * Whether `store/<key>` holds a stored capture: a directory in the store itself, read without
 * following a link. A link or junction placed at the key is not the entry, whatever it points
 * at, so publication and resume both refuse it rather than adopt bytes outside the store.
 */
function isStoredEntry(entry: string): boolean {
  let info: Stats;
  try {
    info = lstatSync(entry);
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') return false;
    throw sourceReadError(entry, error);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source store entry ${entry} is not a stored capture: it is a link or a file, ` +
        'not a directory in the store.',
      entry
    );
  }
  return true;
}

/**
 * Fail unless the run's source path is its link to the store entry its record names. The
 * entry is resolved from the recorded key first, so a same-named copy elsewhere never stands
 * in for it. A missing entry or a missing link ({@link WorkflowSourceGoneError}) fails the run:
 * the link is the run's one reference to its entry and is never recreated. A link that resolves anywhere but the entry
 * is refused like any other replaced capture.
 */
export async function assertRecordedEntry(root: string, key: string): Promise<void> {
  const entry = join(getWorkflowSourceStoreDirForRunDir(root), key);
  if (!isStoredEntry(entry)) {
    throw new WorkflowSourceGoneError(
      `This run's stored workflow source ${entry} is missing.`,
      entry,
      root
    );
  }
  let linked: string;
  try {
    linked = await realpath(root);
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') {
      throw new WorkflowSourceGoneError(
        `This run's link to its stored workflow source, ${root}, is missing.`,
        root,
        root
      );
    }
    throw sourceReadError(root, error);
  }
  let stored: string;
  try {
    stored = await realpath(entry);
  } catch (error) {
    throw sourceReadError(entry, error);
  }
  if (linked !== stored) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source at ${root} is not the stored capture this run recorded ` +
        `(run expects ${entry}, found ${linked}).`,
      root
    );
  }
}

/**
 * What `runRoot`'s link to the entry `key` points at. A POSIX symlink's target is relative to
 * where both really are on disk, so a moved Archon home keeps its links and a relocated runs
 * directory (itself a link) still reaches the store. A Windows junction gets the entry's
 * absolute physical path: Bun anchors a relative junction target to the lexical parent of the
 * link, which a relocated runs directory would send elsewhere. A junction needs no symlink
 * privilege. An entry is a real directory in the store, so its physical path is known before
 * it is stored.
 */
async function linkTarget(runRoot: string, storeDir: string, key: string): Promise<string> {
  const physical = join(await realpath(storeDir), key);
  if (process.platform === 'win32') return physical;
  return relative(await realpath(dirname(runRoot)), physical);
}

/**
 * When a run was last linked to `entry`: its directory's modification time, which nothing
 * else changes once the entry is stored. Null when the entry is gone.
 */
function entryMark(entry: string): bigint | null {
  try {
    return lstatSync(entry, { bigint: true }).mtimeNs;
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Move `entry`'s mark forward. A full second past the old one, not merely to now: two
 * publications in one clock tick, or on a filesystem that keeps whole seconds, must still
 * leave different marks. Called under the store lock.
 */
function markLinked(entry: string): void {
  const { mtimeMs } = lstatSync(entry, { bigint: true });
  const mark = new Date(Math.max(Date.now(), Number(mtimeMs) + 1000));
  utimesSync(entry, mark, mark);
}

/**
 * The store's entries that no link under `runsDir` names, ignoring the links in `ignoring`,
 * and any a reclamation withdrew but did not finish removing. An entry in `keeping` is never
 * listed, so never withdrawn: the caller's judgment that it is not the store's own to
 * remove. Read without the lock, so a run may link a listed entry at any moment:
 * {@link withdrawUnreferencedEntries} checks for that before it removes one.
 *
 * A link is matched by the last segment of its target, not by its resolved path: the same
 * directory can be spelled more than one way (a Windows junction stores an absolute target),
 * and a spelling that failed to match would remove an entry a run still uses. Matching by
 * name can only keep an entry, never remove a used one.
 */
export async function unreferencedEntries(opts: {
  storeDir: string;
  runsDir: string;
  ignoring?: ReadonlySet<string>;
  keeping?: ReadonlySet<string>;
}): Promise<string[]> {
  const referenced = await referencedKeys(opts.runsDir, opts.ignoring ?? new Set());
  return (await names(opts.storeDir))
    .filter(
      name => (ENTRY_NAME.test(name) && !referenced.has(name)) || name.startsWith(WITHDRAWN_PREFIX)
    )
    .map(name => join(opts.storeDir, name))
    .filter(path => !opts.keeping?.has(path));
}

/**
 * Move every entry no run links to out of the store and return the paths to remove: those, and
 * any a reclamation that stopped part way left. The lock is held only to compare each
 * candidate's mark and rename it, never to read the run links or to remove anything, so
 * neither many runs nor a large sweep holds up publication. An entry linked since its mark was
 * read is kept; a withdrawn one can no longer be chosen by a publication, which stores the
 * capture afresh. Each returned path has write back, so a plain recursive remove takes it.
 */
export async function withdrawUnreferencedEntries(opts: {
  storeDir: string;
  runsDir: string;
  keeping?: ReadonlySet<string>;
}): Promise<string[]> {
  const { storeDir, keeping } = opts;
  // Every mark is read before any link: a publication then either moves a mark read here, or
  // linked its run before the links are read. An entry stored later has no mark to compare.
  const marks = new Map<string, bigint>();
  for (const name of await names(storeDir)) {
    if (!ENTRY_NAME.test(name)) continue;
    const entry = join(storeDir, name);
    const mark = entryMark(entry);
    if (mark !== null) marks.set(entry, mark);
  }
  const candidates = (await unreferencedEntries(opts)).filter(path => marks.has(path));
  if (candidates.length > 0) {
    await withFileStoreLockSync(storeDir, () => {
      for (const entry of candidates) {
        // Moved: a run linked it. Gone: another sweep withdrew it.
        if (entryMark(entry) !== marks.get(entry)) continue;
        renameSync(entry, join(storeDir, `${WITHDRAWN_PREFIX}${randomUUID()}`));
      }
    });
  }
  const withdrawn = (await names(storeDir))
    .filter(name => name.startsWith(WITHDRAWN_PREFIX))
    .map(name => join(storeDir, name))
    .filter(path => !keeping?.has(path));
  for (const path of withdrawn) await restoreWrite(path);
  return withdrawn;
}

async function referencedKeys(
  runsDir: string,
  ignoring: ReadonlySet<string>
): Promise<Set<string>> {
  const referenced = new Set<string>();
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    // Absent is an empty inventory. Present but unreadable (a relocated runs directory whose
    // volume is offline) is not: its links are unknown, so no entry may be called unused.
    if (isSystemError(error) && error.code === 'ENOENT' && !(await present(runsDir)))
      return referenced;
    throw new Error(`Cannot read the run links in ${runsDir}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  for (const entry of entries) {
    const link = join(runsDir, entry.name);
    if (!entry.isSymbolicLink() || ignoring.has(link)) continue;
    referenced.add(basename((await readlink(link)).replace(/[\\/]+$/, '')));
  }
  return referenced;
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Whether anything, a dangling link included, is at `path`. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}
