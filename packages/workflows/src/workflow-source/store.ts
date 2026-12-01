import { randomUUID } from 'crypto';
import { mkdir, rename, rm, stat, symlink, utimes } from 'fs/promises';
import { dirname, join, relative } from 'path';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { WorkflowSourceIntegrityError, isSystemError } from './integrity';
import { loadWorkflowSource } from './load';
import { entryKey, readManifest } from './manifest';
import { getLog } from './log';

/**
 * Publish a staged capture as a run's source: store its bytes once under `storeDir`, named
 * by {@link entryKey}, and make `runRoot` a directory link to that entry.
 *
 * Runs that captured the same bytes under the same settings share one entry, so ten runs of
 * an unchanged pack cost one copy. `runRoot` stays the path every reader, container mount and
 * run record uses, and the link is the run's reference to the entry: removing `runRoot`
 * (cleanup, a released queued launch, an owner's reclaim) removes only the link, and run-file
 * cleanup removes an entry once no link points at it.
 *
 * `staging` is consumed: it becomes the entry, or is removed when an equal entry exists.
 */
export async function publishCapture(opts: {
  staging: string;
  runRoot: string;
  storeDir: string;
}): Promise<void> {
  const { staging, runRoot, storeDir } = opts;
  const manifest = await readManifest(staging);
  const key = entryKey(manifest);
  const entry = join(storeDir, key);

  await mkdir(storeDir, { recursive: true });
  if (!(await moveIntoStore(staging, entry))) {
    await reuseEntry(entry, staging, key, manifest.digest, manifest.source_config);
  }

  // A stale per-run directory or link from an earlier attempt is replaced, as the move
  // into place always did.
  await rm(runRoot, { recursive: true, force: true });
  await mkdir(dirname(runRoot), { recursive: true });
  // Relative, so a moved Archon home keeps its links. Windows makes a junction's target
  // absolute itself; a junction needs no symlink privilege.
  await symlink(
    relative(dirname(runRoot), entry),
    runRoot,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
}

/** Rename `staging` to `entry`; false when `entry` already exists (published by another run). */
async function moveIntoStore(staging: string, entry: string): Promise<boolean> {
  try {
    await rename(staging, entry);
    return true;
  } catch (error) {
    // A directory renamed onto a non-empty one fails with one of these, by platform.
    const occupied =
      isSystemError(error) &&
      (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM');
    if (occupied && (await exists(entry))) return false;
    throw error;
  }
}

/**
 * Use the existing entry for these bytes, dropping the staged copy. An entry that no longer
 * verifies has been damaged; the staged bytes are exactly what every run linking to it
 * recorded, so they replace it.
 */
async function reuseEntry(
  entry: string,
  staging: string,
  key: string,
  digest: string,
  sourceConfig: WorkflowSourceConfig
): Promise<void> {
  try {
    await loadWorkflowSource(entry, digest, sourceConfig);
  } catch (error) {
    if (!(error instanceof WorkflowSourceIntegrityError)) throw error;
    const aside = join(dirname(entry), `.replaced-${key}-${randomUUID()}`);
    await rename(entry, aside);
    await rename(staging, entry);
    await rm(aside, { recursive: true, force: true });
    getLog().warn({ entry, err: error }, 'workflow.source_store_entry_replaced');
    return;
  }
  // The entry's age is what keeps cleanup from removing it before this run's link exists.
  const now = new Date();
  await utimes(entry, now, now);
  await rm(staging, { recursive: true, force: true });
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
