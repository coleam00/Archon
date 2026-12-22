/**
 * The shared store of frozen workflow sources: one entry per distinct capture, named by its
 * content key, and one directory link per run pointing at the entry it captured.
 *
 * The link is a run's only reference to its entry. Publication (which creates a link) and
 * reclamation (which removes entries no link names) hold the store's lock, so cleanup can
 * never remove an entry a publication has just chosen, and an entry whose last link is gone
 * can be reclaimed at once rather than after an age margin. The lock is the file store's
 * cross-process lock, whose holder is a recorded process, not a timer.
 *
 * An entry is read-only from publication until it is withdrawn: every write bit is stripped
 * from its files and directories. Every run on an entry reaches it through its own link, so a
 * write through one link (a script writing beside itself, Python's bytecode cache) would
 * change the bytes every other run on that entry verifies, and fail them all. Sealed, the
 * write fails in the process that tried it. Root ignores the bits, and on Windows a read-only
 * directory still accepts new files; there the integrity check remains the only guard.
 */
import { randomUUID } from 'crypto';
import { constants } from 'fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from 'fs/promises';
import { basename, dirname, join, relative } from 'path';
import { getWorkflowSourceStoreDirForRunDir } from '@archon/paths/archon-paths';
import { restoreWrite } from '@archon/paths/writable-tree';
import { withFileStoreLock } from '../file-store/lock';
import {
  WorkflowSourceGoneError,
  WorkflowSourceIntegrityError,
  isSystemError,
  sourceReadError,
} from './integrity';
import { loadWorkflowSource } from './load';
import { getLog } from './log';
import { entryKey, readManifest } from './manifest';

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
 * An existing entry is verified against the staged capture's digest and key before the run
 * links to it, so a damaged entry refuses a new run rather than serving it. `runRoot` stays
 * the path every reader, container mount and run record uses; removing it (cleanup, a
 * released queued launch, an owner's reclaim) removes only the link. `staging` is consumed:
 * it becomes the entry, or is removed once the run links to an existing one. A publication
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
  let stored: boolean;
  try {
    await sealContents(staging);
    key = await entryKey(staging, manifest);
    const entry = join(storeDir, key);
    await mkdir(storeDir, { recursive: true });
    // A stale per-run directory or link from an earlier attempt is replaced, as the move
    // into place always did.
    await rm(runRoot, { recursive: true, force: true });
    await mkdir(dirname(runRoot), { recursive: true });
    stored = await withFileStoreLock(storeDir, async () => {
      const moved = !(await isStoredEntry(entry));
      if (moved) {
        await rename(staging, entry);
        await seal(entry);
      } else await loadWorkflowSource(entry, manifest.digest, manifest.source_config, key);
      await linkEntry(runRoot, entry);
      return moved;
    });
  } catch (error) {
    // Once moved, `staging` is gone and this is a no-op: the entry stays sealed.
    await restoreWrite(staging).catch((restoreError: unknown) => {
      getLog().warn({ staging, err: restoreError }, 'workflow.source_staging_unseal_failed');
    });
    throw error;
  }
  if (!stored) {
    await restoreWrite(staging);
    await rm(staging, { recursive: true, force: true });
  }
  return key;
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
    if (entry.isDirectory() || entry.isFile()) await seal(path);
  }
}

async function seal(path: string): Promise<void> {
  await chmod(path, (await lstat(path)).mode & ~0o222);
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
async function isStoredEntry(entry: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(entry);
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
  if (!(await isStoredEntry(entry))) {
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
 * Link `runRoot` to `entry`. A POSIX symlink's target is relative to where both really are
 * on disk, so a moved Archon home keeps its links and a relocated runs directory (itself a
 * link) still reaches the store. A Windows junction gets the entry's absolute physical path:
 * Bun anchors a relative junction target to the lexical parent of the link, which a
 * relocated runs directory would send elsewhere. A junction needs no symlink privilege.
 */
async function linkEntry(runRoot: string, entry: string): Promise<void> {
  const physical = await realpath(entry);
  if (process.platform === 'win32') await symlink(physical, runRoot, 'junction');
  else await symlink(relative(await realpath(dirname(runRoot)), physical), runRoot, 'dir');
}

/**
 * The store's entries that no link under `runsDir` names, ignoring the links in `ignoring`,
 * and any a reclamation withdrew but did not finish removing. An entry in `keeping` is never
 * listed, so never withdrawn: the caller's judgment that it is not the store's own to
 * remove. Read without the lock: a listing to show, which
 * {@link withdrawUnreferencedEntries} re-checks before removal.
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
 * Move every entry no run links to out of the store, under the lock, and return the paths to
 * remove: those, and any a reclamation that stopped part way left. Removal happens outside the
 * lock so a large sweep does not hold up publication; a withdrawn entry can no longer be
 * chosen by a publication, which stores the capture afresh. Each returned path has write
 * back, so a plain recursive remove takes it.
 */
export async function withdrawUnreferencedEntries(opts: {
  storeDir: string;
  runsDir: string;
  keeping?: ReadonlySet<string>;
}): Promise<string[]> {
  const { storeDir } = opts;
  const withdrawn = await withFileStoreLock(storeDir, async () => {
    const withdrawn: string[] = [];
    for (const entry of await unreferencedEntries(opts)) {
      if (basename(entry).startsWith(WITHDRAWN_PREFIX)) {
        withdrawn.push(entry);
        continue;
      }
      const aside = join(storeDir, `${WITHDRAWN_PREFIX}${randomUUID()}`);
      await rename(entry, aside);
      withdrawn.push(aside);
    }
    return withdrawn;
  });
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
