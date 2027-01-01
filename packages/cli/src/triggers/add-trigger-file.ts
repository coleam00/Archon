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
import { nextClockTime } from '@archon/core/workflows/clock-times';
import { isRecord } from '@archon/paths/record';
import type { ClockSettings } from '@archon/workflows/schemas/clock-trigger';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import { recordSettings } from '../commands/pack-apply-clocks';
import { fileText } from '../commands/pack-generated';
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
 * The one registered trigger file whose `binding.bindingId` is exactly `id`, for `command`. Files
 * are read as every reader of the directory reads them (`readTriggerJson`), and the id without the
 * schema, so a file that no longer validates is still found, and a neighbour that cannot be opened
 * or is not JSON names no id and stops nothing. No match, or more than one, refuses.
 */
async function registeredFile(
  command: 'trigger remove' | 'trigger set',
  id: string
): Promise<{ file: string; value: unknown }> {
  const directory = getTriggersPath();
  const matches = (await readTriggerJson(directory)).filter(
    ({ value }) => bindingIdOf(value) === id
  );
  const [only, ...others] = matches;
  if (only === undefined)
    throw refused(command, {
      code: 'unknown_binding',
      message: `No trigger file in ${directory} has binding id '${id}'. \`archon trigger check\` lists each registered file with its bindingId.`,
    });
  if (others.length > 0)
    throw refused(command, {
      code: 'binding_ambiguous',
      message: `${String(matches.length)} trigger files in ${directory} have binding id '${id}': ${matches.map(({ file }) => file).join(', ')}. Nothing was changed; move the one you do not want out of the directory.`,
    });
  return only;
}

/**
 * Sets what this install chose for the clock rule `id`, in the `settings` of its file, over what it
 * chose before. The file's own `clock` stays, so a pack's file is not an edited one. The `--out`
 * copy of a pack's rule gets the choice too (`recordSettings`).
 */
export async function setTriggerClock(
  store: RecordedHostsStore,
  id: string,
  chosen: ClockSettings
): Promise<{
  set: string;
  settings: ClockSettings;
  clock: ReturnType<typeof nextClockTime>;
}> {
  const { file, value } = await registeredFile('trigger set', id);
  if (!isRecord(value) || value.clock === undefined)
    throw refused('trigger set', {
      code: 'no_clock',
      message:
        isRecord(value) && value.schedule !== undefined
          ? `Binding '${id}' runs on an interval timer (schedule), which has no time of day to set.`
          : `Binding '${id}' has no clock, so no time starts it.`,
    });
  const document = {
    ...value,
    settings: { ...(isRecord(value.settings) ? value.settings : {}), ...chosen },
  };
  const text = fileText(document);
  const name = basename(file);
  await assertReadsAsRegistered(file, name, text);
  const { clock } = triggerConfigSchema.parse(document);
  if (clock === undefined) throw new Error(`${file} has a clock and reads as having none`);
  await changeTriggerFiles(store, { place: [{ name, text }] });
  await recordSettings(value, document.settings);
  return { set: file, settings: document.settings, clock: nextClockTime(clock, new Date()) };
}

/**
 * Removes the one registered trigger file with binding id `id` (`registeredFile`,
 * `changeTriggerFiles`), and returns its path.
 *
 * The removal is a single unlink: a completing run reads the whole file or does not find it,
 * and a file listed but gone by its read counts as never listed (`readListedFile`). An
 * admitted start runs as before. A waiting start a run caused, on a host this install drains
 * (which keeps every host its files have named until the operator releases it), is
 * refused on its item at its next drain (`startFile`); other starts keep the binding their
 * receipt recorded.
 */
export async function removeTriggerFile(store: RecordedHostsStore, id: string): Promise<string> {
  const { file } = await registeredFile('trigger remove', id);
  await changeTriggerFiles(store, { remove: [basename(file)] });
  return file;
}

function bindingIdOf(value: unknown): unknown {
  const binding = isRecord(value) ? value.binding : undefined;
  return isRecord(binding) ? binding.bindingId : undefined;
}
