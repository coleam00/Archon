import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isTriggerFileName, readTriggerJson } from '@archon/core/workflows/trigger-files';

/**
 * Places one trigger file in `directory` under its own name and returns where it went.
 *
 * Every process that completes a run reads each `*.json` in the triggers directory, and a
 * file that is not complete JSON starts nothing and leaves that run's hand-off incomplete
 * (`handOffIncomplete`). So the file is copied under a `.tmp` name, which the loader skips,
 * and renamed into place within the directory: a completing run sees the old file or the
 * whole new one, never part of one. Each add stages its own `.tmp` file,
 * so overlapping adds of one name never rename a copy another add is still writing. The file's contents are left to the
 * loader and `archon trigger check`.
 */
export async function addTriggerFile(file: string, directory: string): Promise<string> {
  const name = basename(file);
  if (!isTriggerFileName(name))
    throw new Error(
      `${file} does not end in .json; the engine reads only trigger files that do, so it would never apply.`
    );
  await mkdir(directory, { recursive: true });
  const placed = join(directory, name);
  await placeFile(placed, partial => copyFile(file, partial));
  return placed;
}

/**
 * Writes `contents` to `path` the way `addTriggerFile` places a file: staged under a `.tmp`
 * name and renamed into place, so a reader, such as a timer's tick, sees the old file or the
 * whole new one.
 */
export async function writeTriggerFile(path: string, contents: string): Promise<void> {
  await placeFile(path, partial => writeFile(partial, contents));
}

async function placeFile(path: string, stage: (partial: string) => Promise<void>): Promise<void> {
  const partial = `${path}.${randomUUID()}.tmp`;
  try {
    await stage(partial);
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/**
 * Removes the one trigger file in `directory` whose `binding.bindingId` is exactly `id`, and
 * returns its path. Files are read as every reader of the directory reads them
 * (`readTriggerJson`), and the id without the schema, so a file that no longer validates can
 * still be removed, and a neighbour that cannot be opened or is not JSON names no id and stops
 * nothing. No match, or more than one, refuses and removes nothing.
 *
 * The removal is a single unlink: a completing run reads the whole file or does not find it,
 * and a file listed but gone by its read counts as never listed (`readListedFile`). An
 * admitted start runs as before. A waiting start a run caused, on a host this install drains
 * (which keeps every host its trigger files have named until the operator releases it), is
 * refused on its item at its next drain (`startFile`); other starts keep the binding their
 * receipt recorded.
 */
export async function removeTriggerFile(id: string, directory: string): Promise<string> {
  const matches = (await readTriggerJson(directory)).flatMap(({ file, value }) =>
    bindingIdOf(value) === id ? [file] : []
  );
  const [only, ...others] = matches;
  if (only === undefined)
    throw new Error(
      `No trigger file in ${directory} has binding id '${id}'. \`archon trigger check\` lists each registered file with its bindingId.`
    );
  if (others.length > 0)
    throw new Error(
      `${String(matches.length)} trigger files in ${directory} have binding id '${id}': ${matches.join(', ')}. Nothing was removed; move the one you mean out of the directory.`
    );
  await rm(only);
  return only;
}

function bindingIdOf(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const binding = (value as { binding?: unknown }).binding;
  if (binding === null || typeof binding !== 'object') return undefined;
  return (binding as { bindingId?: unknown }).bindingId;
}
