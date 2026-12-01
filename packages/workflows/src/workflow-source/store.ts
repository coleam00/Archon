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
import { createHash, randomUUID } from 'crypto';
import { mkdir, readdir, readlink, realpath, rename, rm, stat, symlink } from 'fs/promises';
import { basename, dirname, join, relative } from 'path';
import { withFileStoreLock } from '../file-store/lock';
import { WorkflowSourceIntegrityError, isSystemError, sourceReadError } from './integrity';
import { readManifest } from './manifest';

/** An entry's name: a content key. */
const ENTRY_NAME = /^[0-9a-f]{64}$/;
/** An unreferenced entry moved out of the store under the lock, then removed outside it. */
const WITHDRAWN_PREFIX = '.removing-';

/**
 * The content key of the capture at `root`.
 *
 * Two captures share an entry only when a run reading either would execute the same thing:
 * the same file bytes (the manifest's digest), the same resolution settings and installed
 * pack records (which load compares and child runs read, and which the digest does not
 * cover), and the same tree shape: every directory, empty ones included, and every file's
 * executable bit, which the copy preserves and the digest does not cover either.
 *
 * Fields that describe one capture rather than what it executes are left out: when it was
 * taken, the authoring directory it came from, the Archon that took it, and the workflow an
 * older build stamped on it. The run row records its own origin and capture time. Fields
 * are removed by name, so a field added to the manifest later separates entries until
 * someone decides it may be shared.
 */
export async function entryKey(root: string): Promise<string> {
  const {
    captured_at: _capturedAt,
    origin: _origin,
    engine_version: _engineVersion,
    workflow_name: _workflowName,
    ...shared
  } = await readManifest(root);
  const hash = createHash('sha256').update(JSON.stringify(shared));
  for (const line of (await treeShape(root, '')).sort()) hash.update('\n').update(line);
  return hash.digest('hex');
}

/** One line per directory and file under `dir`: its path, and for a file its executable bit. */
async function treeShape(dir: string, rel: string): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      lines.push(`d ${path}`, ...(await treeShape(join(dir, entry.name), path)));
    } else if (entry.isFile()) {
      const { mode } = await stat(join(dir, entry.name));
      lines.push(`f ${path} ${mode & 0o111 ? 'x' : '-'}`);
    }
  }
  return lines;
}

/**
 * Publish a staged capture as a run's source: store its bytes once under `storeDir`, named by
 * {@link entryKey}, and make `runRoot` a directory link to that entry. Returns the key, which
 * the run records beside its digest.
 *
 * `runRoot` stays the path every reader, container mount and run record uses. Removing it
 * (cleanup, a released queued launch, an owner's reclaim) removes only the link. `staging`
 * is consumed: it becomes the entry, or is removed when the entry already exists. An existing
 * entry is not re-verified here; the run verifies its source on every read, and a damaged
 * entry fails it there like any altered capture.
 */
export async function publishCapture(opts: {
  staging: string;
  runRoot: string;
  storeDir: string;
}): Promise<string> {
  const { staging, runRoot, storeDir } = opts;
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
    // Relative, so a moved Archon home keeps its links. Windows makes a junction's target
    // absolute itself; a junction needs no symlink privilege.
    await symlink(
      relative(dirname(runRoot), entry),
      runRoot,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    return moved;
  });
  if (!stored) await rm(staging, { recursive: true, force: true });
  return key;
}

/**
 * Fail unless the run's source path links to the entry named `key`. A run whose record names
 * its entry reads exactly that entry; a link replaced by hand, or one that now names another
 * entry, is refused like any other replaced capture.
 */
export async function assertSourceEntry(root: string, key: string): Promise<void> {
  let target: string;
  try {
    target = await realpath(root);
  } catch (error) {
    throw sourceReadError(root, error);
  }
  if (basename(target) !== key) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source at ${root} is not the stored capture this run recorded ` +
        `(run expects entry ${key.slice(0, 12)}…, found ${basename(target)}).`,
      root
    );
  }
}

/**
 * The store's entries that no link under `runsDir` names, ignoring the links in `ignoring`.
 * Read without the lock: a listing to show, which {@link withdrawUnreferencedEntries}
 * re-checks before anything is removed.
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
    .filter(name => ENTRY_NAME.test(name) && !referenced.has(name))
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
      const aside = join(storeDir, `${WITHDRAWN_PREFIX}${randomUUID()}`);
      await rename(entry, aside);
      withdrawn.push(aside);
    }
    const leftover = (await names(storeDir))
      .filter(name => name.startsWith(WITHDRAWN_PREFIX))
      .map(name => join(storeDir, name))
      .filter(path => !withdrawn.includes(path));
    return [...withdrawn, ...leftover];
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
