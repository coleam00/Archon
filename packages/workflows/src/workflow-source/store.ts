/**
 * The shared store of frozen workflow sources: one entry per distinct capture, named by its
 * content key, and one directory link per run pointing at the entry it captured.
 *
 * The link is a run's only reference to its entry. Publication (which creates a link) and
 * reclamation (which removes entries no link names) hold the store's lock, so cleanup can
 * never remove an entry a publication has just chosen, and an entry whose last link is gone
 * can be reclaimed at once rather than after an age margin. The lock is the file store's
 * cross-process lock, whose holder is a recorded process, not a timer.
 */
import { randomUUID } from 'crypto';
import { lstat, mkdir, readdir, readlink, realpath, rename, rm, stat, symlink } from 'fs/promises';
import { basename, dirname, join, relative } from 'path';
import { getWorkflowSourceStoreDirForRunDir } from '@archon/paths/archon-paths';
import { withFileStoreLock } from '../file-store/lock';
import { WorkflowSourceIntegrityError, isSystemError, sourceReadError } from './integrity';
import { loadWorkflowSource } from './load';
import { entryKey, readManifest } from './manifest';

/** An entry's name: a content key. */
const ENTRY_NAME = /^[0-9a-f]{64}$/;
/** An unreferenced entry moved out of the store under the lock, then removed outside it. */
const WITHDRAWN_PREFIX = '.removing-';

/**
 * Publish a staged capture as a run's source: store it once under `storeDir`, named by its
 * {@link entryKey}, and make `runRoot` a directory link to that entry. Returns the key, which
 * the run records beside its digest.
 *
 * An existing entry is verified against the staged capture's digest and key before the run
 * links to it, so a damaged entry refuses a new run rather than serving it. `runRoot` stays
 * the path every reader, container mount and run record uses; removing it (cleanup, a
 * released queued launch, an owner's reclaim) removes only the link. `staging` is consumed:
 * it becomes the entry, or is removed once the run links to an existing one.
 */
export async function publishCapture(opts: {
  staging: string;
  runRoot: string;
  storeDir: string;
}): Promise<string> {
  const { staging, runRoot, storeDir } = opts;
  const manifest = await readManifest(staging);
  const key = await entryKey(staging);
  const entry = join(storeDir, key);
  await mkdir(storeDir, { recursive: true });
  // A stale per-run directory or link from an earlier attempt is replaced, as the move
  // into place always did.
  await rm(runRoot, { recursive: true, force: true });
  await mkdir(dirname(runRoot), { recursive: true });
  const stored = await withFileStoreLock(storeDir, async () => {
    const moved = !(await exists(entry));
    if (moved) await rename(staging, entry);
    else await loadWorkflowSource(entry, manifest.digest, manifest.source_config, key);
    await linkEntry(runRoot, entry);
    return moved;
  });
  if (!stored) await rm(staging, { recursive: true, force: true });
  return key;
}

/**
 * Serve a keyed capture at the run's own source path: the store entry its record names, at
 * the path its record names (which a container binds). A link that names another entry, or a
 * directory where the link belongs, is refused like any other replaced capture. A missing
 * link is the run's reference lost, not its capture: it is restored from the recorded key
 * while the entry still exists, under the store's lock so cleanup cannot remove the entry in
 * between.
 */
export async function linkRecordedEntry(root: string, key: string): Promise<void> {
  const storeDir = getWorkflowSourceStoreDirForRunDir(root);
  const entry = join(storeDir, key);
  let link;
  try {
    link = await lstat(root);
  } catch (error) {
    if (!(isSystemError(error) && error.code === 'ENOENT')) throw sourceReadError(root, error);
    await mkdir(dirname(root), { recursive: true });
    try {
      await withFileStoreLock(storeDir, async () => {
        await stat(entry);
        // Another reader may have restored it while this one waited for the lock.
        if (!(await exists(root))) await linkEntry(root, entry);
      });
    } catch (linkError) {
      throw sourceReadError(entry, linkError);
    }
    return;
  }
  let target: string;
  try {
    target = await realpath(root);
  } catch (error) {
    throw sourceReadError(root, error);
  }
  if (!link.isSymbolicLink() || basename(target) !== key) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source at ${root} is not the stored capture this run recorded ` +
        `(run expects entry ${key.slice(0, 12)}…, found ${basename(target)}).`,
      root
    );
  }
}

/**
 * Link `runRoot` to `entry`. The target is relative to where both really are on disk, so a
 * moved Archon home keeps its links, and a relocated runs directory (itself a link) still
 * reaches the store. Windows makes a junction's target absolute itself; a junction needs no
 * symlink privilege.
 */
async function linkEntry(runRoot: string, entry: string): Promise<void> {
  const target = relative(await realpath(dirname(runRoot)), await realpath(entry));
  await symlink(target, runRoot, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * The store's entries that no link under `runsDir` names, ignoring the links in `ignoring`,
 * and any a reclamation withdrew but did not finish removing. Read without the lock: a
 * listing to show, which {@link withdrawUnreferencedEntries} re-checks before removal.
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
}): Promise<string[]> {
  const referenced = await referencedKeys(opts.runsDir, opts.ignoring ?? new Set());
  return (await names(opts.storeDir))
    .filter(
      name => (ENTRY_NAME.test(name) && !referenced.has(name)) || name.startsWith(WITHDRAWN_PREFIX)
    )
    .map(name => join(opts.storeDir, name));
}

/**
 * Move every entry no run links to out of the store, under the lock, and return the paths to
 * remove: those, and any a reclamation that stopped part way left. Removal happens outside the
 * lock so a large sweep does not hold up publication; a withdrawn entry can no longer be
 * chosen by a publication, which stores the capture afresh.
 */
export async function withdrawUnreferencedEntries(opts: {
  storeDir: string;
  runsDir: string;
}): Promise<string[]> {
  const { storeDir } = opts;
  return withFileStoreLock(storeDir, async () => {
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
    if (isSystemError(error) && error.code === 'ENOENT') return referenced;
    throw error;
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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isSystemError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}
