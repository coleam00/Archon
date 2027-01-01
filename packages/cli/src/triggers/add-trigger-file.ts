import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { replaceFileAsync } from '@archon/paths/replace-file';
import {
  assertReadsAsRegistered,
  getTriggersPath,
  isTriggerFileName,
  readTriggerJson,
} from '@archon/core/workflows/trigger-files';
import { rememberFileHosts, type RecordedHostsStore } from '@archon/core/workflows/trigger-host';
import { refused } from '../utils/print-refusal';

/** Files to place, by name and text, and names in the directory to remove. */
export interface TriggerFileChange {
  place?: readonly { name: string; text: string }[];
  remove?: readonly string[];
}

/**
 * Changes the files in `ARCHON_HOME/triggers`: places every `place` file, then removes every
 * `remove` name. Every CLI command that changes a registered trigger file does it here, because
 * the hosts the files name are recorded (`rememberFileHosts`) in a fixed order:
 *
 * - Before a file is replaced or removed. It may be the only one naming its host, unrecorded
 *   when it was placed by hand or by an older Archon, and a start a run caused on that host is
 *   judged here, and refused, only while the host is recorded.
 * - After the writes, so a placed file's host is recorded even when the file is gone before any
 *   drain reads it. One recording covers the whole batch, since a missing `trigger-host.json`
 *   is created from the hosts the files name together, not from the first one placed.
 * - Not before a plain add: on a fresh home that would create `trigger-host.json` with the
 *   machine's host name instead of the added file's host.
 *
 * Every process that completes a run reads each `*.json` in the triggers directory, and a
 * file that is not complete JSON starts nothing and leaves that run's hand-off incomplete
 * (`handOffIncomplete`). So `replaceFileAsync` stages the file under a `.tmp` name, which the
 * loader skips, and renames it into place within the directory: a completing run sees the
 * old file or the whole new one, never part of one, and overlapping adds of one name never
 * share a staged copy. A file that already holds the text is left as it is, because a clock rule
 * counts from its file's last change: a container that adds its files at every start would
 * otherwise drop the time it missed while it was down. The contents are the caller's to check
 * (`addTriggerFile`).
 */
export async function changeTriggerFiles(
  store: RecordedHostsStore,
  { place = [], remove = [] }: TriggerFileChange
): Promise<void> {
  const directory = getTriggersPath();
  const placed = place.map(({ name, text }) => ({ name, text, target: join(directory, name) }));
  for (const { name } of placed)
    if (!isTriggerFileName(name))
      throw new Error(
        `${name} does not end in .json; the engine reads only trigger files that do, so it would never apply.`
      );
  if (placed.some(({ target }) => existsSync(target))) await rememberFileHosts(store);
  if (placed.length > 0) await mkdir(directory, { recursive: true });
  for (const { text, target } of placed)
    if (!(await holds(target, text))) await replaceFileAsync(target, text);
  await rememberFileHosts(store);
  // Gone already means nothing is left to remove.
  for (const name of remove) await rm(join(directory, name), { force: true });
}

async function holds(target: string, text: string): Promise<boolean> {
  try {
    return (await readFile(target, 'utf8')) === text;
  } catch {
    // Missing, or not readable: the write decides, and reports what is wrong.
    return false;
  }
}

/**
 * Places one trigger file under its own name (`changeTriggerFiles`) and returns where it went.
 * A file that would not read once there (`assertReadsAsRegistered`) is refused and nothing
 * changes. Whether a file that reads can start is `archon trigger check`'s to say.
 */
export async function addTriggerFile(store: RecordedHostsStore, file: string): Promise<string> {
  const name = basename(file);
  const text = await readFile(file, 'utf8');
  // A name the engine never reads is `changeTriggerFiles`' to refuse, whatever the file holds.
  if (isTriggerFileName(name)) await assertReadsAsRegistered(file, name, text);
  await changeTriggerFiles(store, { place: [{ name, text }] });
  return join(getTriggersPath(), name);
}

/**
 * Removes the one registered trigger file whose `binding.bindingId` is exactly `id`
 * (`changeTriggerFiles`), and returns its path. Files are read as every reader of the
 * directory reads them (`readTriggerJson`), and the id without the schema, so a file that no
 * longer validates can still be removed, and a neighbour that cannot be opened or is not JSON
 * names no id and stops nothing. No match, or more than one, refuses and removes nothing.
 *
 * The removal is a single unlink: a completing run reads the whole file or does not find it,
 * and a file listed but gone by its read counts as never listed (`readListedFile`). An
 * admitted start runs as before. A waiting start a run caused, on a host this install drains
 * (which keeps every host its files have named until the operator releases it), is
 * refused on its item at its next drain (`startFile`); other starts keep the binding their
 * receipt recorded.
 */
export async function removeTriggerFile(store: RecordedHostsStore, id: string): Promise<string> {
  const directory = getTriggersPath();
  const matches = (await readTriggerJson(directory)).flatMap(({ file, value }) =>
    bindingIdOf(value) === id ? [file] : []
  );
  const [only, ...others] = matches;
  if (only === undefined)
    throw refused('trigger remove', {
      code: 'unknown_binding',
      message: `No trigger file in ${directory} has binding id '${id}'. \`archon trigger check\` lists each registered file with its bindingId.`,
    });
  if (others.length > 0)
    throw refused('trigger remove', {
      code: 'binding_ambiguous',
      message: `${String(matches.length)} trigger files in ${directory} have binding id '${id}': ${matches.join(', ')}. Nothing was removed; move the one you mean out of the directory.`,
    });
  await changeTriggerFiles(store, { remove: [basename(only)] });
  return only;
}

function bindingIdOf(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const binding = (value as { binding?: unknown }).binding;
  if (binding === null || typeof binding !== 'object') return undefined;
  return (binding as { bindingId?: unknown }).bindingId;
}
