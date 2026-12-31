/**
 * The one way installed plugin files change: `changeInstalledFiles`, written so that a process
 * that ends at any moment leaves a change the next lock holder can undo (`settleInterruptedChange`).
 *
 * Everything here works in one folder, `mutationWorkPath`, which holds the staged files, the
 * files a change moved out, and the journal that says where those belong. Only the holder of
 * the plugin mutation lock touches it; the lock creates it and clears it.
 */
import { readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { replaceFileAsync } from '@archon/paths/replace-file';
import type { HandleRetryClock } from '@archon/paths/windows-handles';
import { pathExists, stagingName } from '@archon/core/plugins/common';
import { removeUnlocked, renameUnlocked } from './unlocked-file';

/** On the plugins folder's own filesystem, so that files move in and out by rename. */
export function mutationWorkPath(pluginsDir: string): string {
  return join(pluginsDir, '.mutation-work');
}

function journalPath(pluginsDir: string): string {
  return join(mutationWorkPath(pluginsDir), 'journal.json');
}

/**
 * `path` is relative to the plugins folder and uses `/`, since a host and a container mount that
 * folder at different paths. `backup` is the name in the working folder that the file moves to,
 * or null when there was no file.
 */
const journalSchema = z.object({
  entries: z.array(z.object({ path: z.string(), backup: z.string().nullable() })),
});
type Entry = z.infer<typeof journalSchema>['entries'][number];

/** A plugin change failed or was interrupted, and what was installed before is not back. */
export class PluginRecoveryError extends Error {
  constructor(pluginsDir: string, paths: readonly string[], undoFailure: Error, cause?: Error) {
    super(
      `${cause ? `Plugin change failed: ${cause.message}. It` : 'An interrupted plugin change'} could not be undone; recovery required: ${paths.join(', ')} (previous files are in ${mutationWorkPath(pluginsDir)}). ${undoFailure.message}. The next plugin command tries the recovery again.`,
      { cause: cause ?? undoFailure }
    );
    this.name = 'PluginRecoveryError';
  }
}

export interface InstalledFilesChange {
  /** Installed paths to take out, the executable first and the receipt, if it goes, last. */
  leaving: readonly string[];
  /** Staged files and where each goes, the executable first and the receipt last. */
  staged: readonly { from: string; to: string }[];
}

/**
 * Takes out `leaving` and whatever is at the staged files' targets, then places the staged
 * files. Any failure puts back what was there.
 *
 * The order keeps an executable from ever being on disk beside a receipt or companion of
 * another version, also when the process ends between two steps: the executable leaves first and
 * arrives last. So nothing that starts a plugin has to know about a change in progress.
 */
export async function changeInstalledFiles(
  pluginsDir: string,
  { leaving, staged }: InstalledFilesChange,
  clock?: HandleRetryClock
): Promise<void> {
  const targets = staged.map(file => file.to);
  // Both executables, the old and the new, before any companion or receipt.
  const paths = new Set([...leaving.slice(0, 1), ...targets.slice(0, 1), ...leaving, ...targets]);
  const entries: Entry[] = [];
  for (const path of paths) {
    entries.push({
      path: relative(pluginsDir, path).split(sep).join('/'),
      backup: (await pathExists(path)) ? stagingName(basename(path)) : null,
    });
  }
  await replaceFileAsync(journalPath(pluginsDir), JSON.stringify({ entries }));
  try {
    for (const { path, backup } of entries) {
      if (backup === null) continue;
      await renameUnlocked(
        join(pluginsDir, path),
        join(mutationWorkPath(pluginsDir), backup),
        clock
      );
    }
    for (const { from, to } of [...staged].reverse()) await renameUnlocked(from, to, clock);
    // The commit: without a journal there is nothing to undo.
    await removeUnlocked(journalPath(pluginsDir), clock);
  } catch (error) {
    await undoChange(pluginsDir, entries, clock, error as Error);
    throw new Error(
      `Plugin change failed; previous install restored. ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * Puts back what was installed before the change `entries` describes. It can end at any step and
 * run again: a file whose backup is gone was never moved or is already back, so it is left alone.
 */
async function undoChange(
  pluginsDir: string,
  entries: readonly Entry[],
  clock: HandleRetryClock | undefined,
  cause?: Error
): Promise<void> {
  const work = mutationWorkPath(pluginsDir);
  try {
    const moved: Entry[] = [];
    for (const entry of entries) {
      if (entry.backup === null || (await pathExists(join(work, entry.backup)))) moved.push(entry);
    }
    for (const { path } of moved) await removeUnlocked(join(pluginsDir, path), clock);
    for (const { path, backup } of moved.reverse()) {
      if (backup !== null) await renameUnlocked(join(work, backup), join(pluginsDir, path), clock);
    }
    await removeUnlocked(journalPath(pluginsDir), clock);
  } catch (error) {
    const paths = entries.map(({ path }) => join(pluginsDir, path));
    throw new PluginRecoveryError(pluginsDir, paths, error as Error, cause);
  }
}

/** Whether a change was interrupted, or failed and could not be undone. */
export function hasInterruptedChange(pluginsDir: string): Promise<boolean> {
  return pathExists(journalPath(pluginsDir));
}

/** Undoes the change an earlier lock holder left unfinished, if there is one. */
export async function settleInterruptedChange(
  pluginsDir: string,
  clock?: HandleRetryClock
): Promise<void> {
  if (!(await hasInterruptedChange(pluginsDir))) return;
  const journal = journalPath(pluginsDir);
  let entries: Entry[];
  try {
    ({ entries } = journalSchema.parse(JSON.parse(await readFile(journal, 'utf8'))));
  } catch (error) {
    throw new PluginRecoveryError(pluginsDir, [journal], error as Error);
  }
  await undoChange(pluginsDir, entries, clock);
}

/**
 * Removes the working folder, unless its journal still needs it. What cannot be removed is no
 * part of any install, so it is reported and left for the next lock holder.
 */
export async function clearMutationWork(
  pluginsDir: string,
  clock?: HandleRetryClock
): Promise<void> {
  try {
    if (await hasInterruptedChange(pluginsDir)) return;
    await removeUnlocked(mutationWorkPath(pluginsDir), clock);
  } catch (error) {
    console.warn(`Plugin cleanup failed: ${(error as Error).message}`);
  }
}
