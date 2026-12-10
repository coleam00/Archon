/**
 * Reading the trigger files that hold run-ended, run-failed and asks-settled bindings, from
 * `ARCHON_HOME/triggers` only: every binding with `on`, and the files by source and host.
 */
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { z } from 'zod';
import { getArchonHome } from '@archon/paths';
import {
  triggerConfigSchema,
  unknownTriggerKeys,
  type AsksSettledTrigger,
  type RunEndedTrigger,
  type RunFailedTrigger,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';

/** `ARCHON_HOME/triggers`: where run-ended trigger files are read from. */
export function getTriggersPath(): string {
  return join(getArchonHome(), 'triggers');
}

/**
 * A trigger file in the triggers directory cannot be read as a binding. The message names
 * the file and what is wrong, so a reader can show it to the operator who owns the file.
 */
export class TriggerFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TriggerFileError';
  }
}

/** A trigger file's binding: what every form shares, with `on` or without. */
export interface OnBindingFile {
  file: string;
  sourceInstanceId: string;
  binding: TriggerConfig['binding'];
}

/** A trigger file whose binding the end of a run starts. */
export interface RunEndedBinding extends OnBindingFile {
  runEnded: RunEndedTrigger;
}

/** A trigger file whose binding the failure of a run starts (see `run-failed`). */
export interface RunFailedBinding extends OnBindingFile {
  runFailed: RunFailedTrigger;
}

/** A trigger file whose binding the settling of a run's asks starts (see `asks-settled`). */
export interface AsksSettledBinding extends OnBindingFile {
  asksSettled: AsksSettledTrigger;
}

export type OnBinding = RunEndedBinding | RunFailedBinding | AsksSettledBinding;

/**
 * Every trigger file in `directory` with `on`, in file-name order. A file without `on` is
 * a schedule or fire-only binding and is not read further. A file that is not JSON, or
 * whose `on` is invalid, throws naming the file: whether it was meant to start a stage
 * cannot be known, so the write that reads it must not guess.
 */
export async function readOnBindings(directory: string): Promise<OnBinding[]> {
  // A start and a run's end treat a missing directory as no bindings; only `trigger check`
  // reports the difference.
  const read = await readOnBindingsDirectory(directory);
  return read.exists ? read.bindings : [];
}

/** The triggers directory as `trigger check` reports it: missing, or present with its `on` bindings. */
export type OnBindingsDirectory = { exists: false } | { exists: true; bindings: OnBinding[] };

/**
 * `readOnBindings`, telling a missing directory apart from one without bindings. Only a
 * missing directory (ENOENT) is `{ exists: false }`; any other read error throws as it is.
 */
export async function readOnBindingsDirectory(directory: string): Promise<OnBindingsDirectory> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    throw error;
  }
  const bindings: OnBinding[] = [];
  const bySource = new Map<string, string>();
  for (const name of names) {
    const binding = await readOnFile(join(directory, name));
    if (!binding) continue;
    // Both forms make every receipt's delivery id from the run (and a linked start's from
    // its holder) without the file, so two files with one source would collide on it and
    // the second start would replay as the first.
    const other = bySource.get(binding.sourceInstanceId);
    if (other)
      throw new TriggerFileError(
        `Trigger files ${other} and ${binding.file} share sourceInstanceId '${binding.sourceInstanceId}'; each run-ended or asks-settled binding needs its own`
      );
    bySource.set(binding.sourceInstanceId, binding.file);
    bindings.push(binding);
  }
  return { exists: true, bindings };
}

/**
 * The hosts this install serves: every distinct `binding.hostId` named by a trigger file
 * in `directory`, whatever its form (`on`, `schedule` or fire-only), in file-name order. A
 * host known only from queued work in a shared store is another machine's, so it is never
 * read from the store. A file that does not read is returned as a failure naming it, and
 * the other files are still read: one broken file must not keep every other host waiting.
 */
export async function readTriggerFileHosts(
  directory: string
): Promise<{ hostIds: string[]; failures: TriggerFileError[] }> {
  const read = await readStartFiles(directory);
  return { hostIds: [...read.hosts], failures: read.unread };
}

/** One file registering a start's source on its host: its binding with `on`, or why it does not read. */
export type StartFileEntry = { binding: OnBinding | undefined } | { unreadable: TriggerFileError };

/** The trigger files of a directory, each read on its own, for a scan that must not fail on one. */
export interface StartFiles {
  /**
   * The files by the `sourceInstanceId` and `binding.hostId` they name. A file whose JSON
   * does not parse names nothing, so it is in no entry.
   */
  byStart: Map<string, StartFileEntry[]>;
  /** The hosts the readable files name. */
  hosts: Set<string>;
  /** The files that did not read, each naming its file. */
  unread: TriggerFileError[];
}

/** The `byStart` key of a start of `sourceInstanceId` on `hostId`. */
export function startFileKey(sourceInstanceId: string, hostId: string): string {
  return JSON.stringify([sourceInstanceId, hostId]);
}

/** Every trigger file in `directory`, read one at a time (see `StartFiles`). */
export async function readStartFiles(directory: string): Promise<StartFiles> {
  const read: StartFiles = { byStart: new Map(), hosts: new Set(), unread: [] };
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return read;
    throw error;
  }
  for (const name of names) {
    const file = join(directory, name);
    let value: unknown;
    try {
      const text = await readListedFile(file);
      if (text === undefined) continue;
      value = JSON.parse(text) as unknown;
    } catch (error) {
      read.unread.push(
        new TriggerFileError(
          `Trigger file ${file} is not readable JSON: ${(error as Error).message}`,
          { cause: error }
        )
      );
      continue;
    }
    const add = (sourceInstanceId: unknown, hostId: unknown, entry: StartFileEntry) => {
      if (typeof sourceInstanceId !== 'string' || typeof hostId !== 'string') return;
      const key = startFileKey(sourceInstanceId, hostId);
      read.byStart.set(key, [...(read.byStart.get(key) ?? []), entry]);
    };
    const parsed = triggerConfigSchema.safeParse(value);
    if (!parsed.success) {
      const unreadable = invalidFile(file, parsed.error);
      read.unread.push(unreadable);
      // The identity it names, read loosely, so the start it registers waits on it.
      const raw = value as { sourceInstanceId?: unknown; binding?: { hostId?: unknown } } | null;
      add(raw?.sourceInstanceId, raw?.binding?.hostId, { unreadable });
      continue;
    }
    const { sourceInstanceId, binding } = parsed.data;
    read.hosts.add(binding.hostId);
    try {
      add(sourceInstanceId, binding.hostId, { binding: onBindingOf(file, parsed.data) });
    } catch (error) {
      read.unread.push(error as TriggerFileError);
      add(sourceInstanceId, binding.hostId, { unreadable: error as TriggerFileError });
    }
  }
  return read;
}

function invalidFile(file: string, error: z.ZodError): TriggerFileError {
  return new TriggerFileError(
    `Trigger file ${file} is invalid: ${error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`
  );
}

/** Every run-ended binding in `directory`; any broken `on` file throws (see `readOnBindings`). */
export async function readRunEndedBindings(directory: string): Promise<RunEndedBinding[]> {
  return (await readOnBindings(directory)).filter(binding => 'runEnded' in binding);
}

/** Every run-failed binding in `directory`; any broken `on` file throws. */
export async function readRunFailedBindings(directory: string): Promise<RunFailedBinding[]> {
  return (await readOnBindings(directory)).filter(binding => 'runFailed' in binding);
}

/** Every asks-settled binding in `directory`; any broken `on` file throws. */
export async function readAsksSettledBindings(directory: string): Promise<AsksSettledBinding[]> {
  return (await readOnBindings(directory)).filter(binding => 'asksSettled' in binding);
}

/**
 * A file the directory listing named, or undefined when it is gone by the time it is read:
 * `archon trigger remove` (or an operator) unregistered it in between, which is the same as
 * it never having been listed. Every other read error is the caller's to report.
 */
export async function readListedFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Every file in `directory` with top-level keys this binary does not read
 * (`unknownTriggerKeys`), with those keys, in file-name order. A file that is not JSON, or
 * not an object, has none to report: the readers above report it.
 */
export async function readUnknownTriggerKeys(
  directory: string
): Promise<{ file: string; keys: string[] }[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found: { file: string; keys: string[] }[] = [];
  for (const name of names) {
    const file = join(directory, name);
    const text = await readListedFile(file);
    if (text === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      // Not JSON: `trigger check` already reports the file as unreadable.
      continue;
    }
    const keys = unknownTriggerKeys(value);
    if (keys.length > 0) found.push({ file, keys });
  }
  return found;
}

/** One trigger file as a binding with `on`, or undefined when it has none or is gone. */
async function readOnFile(file: string): Promise<OnBinding | undefined> {
  let value: unknown;
  try {
    const text = await readListedFile(file);
    if (text === undefined) return undefined;
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new TriggerFileError(
      `Trigger file ${file} is not readable JSON: ${(error as Error).message}`,
      {
        cause: error,
      }
    );
  }
  if (value === null || typeof value !== 'object' || !('on' in value)) return undefined;
  const parsed = triggerConfigSchema.safeParse(value);
  if (!parsed.success) throw invalidFile(file, parsed.error);
  return onBindingOf(file, parsed.data);
}

/** A parsed trigger file as a binding with `on`, or undefined when it has none. */
function onBindingOf(file: string, config: TriggerConfig): OnBinding | undefined {
  const { on, sourceInstanceId, binding } = config;
  if (!on) return undefined;
  if (!isAbsolute(binding.launch.cwd))
    throw new TriggerFileError(
      `Trigger file ${file} is invalid: binding.launch.cwd must be absolute`
    );
  // The schema holds exactly one of the three.
  if (on.runEnded) return { file, sourceInstanceId, binding, runEnded: on.runEnded };
  if (on.runFailed) return { file, sourceInstanceId, binding, runFailed: on.runFailed };
  if (on.asksSettled) return { file, sourceInstanceId, binding, asksSettled: on.asksSettled };
  throw new TriggerFileError(
    `Trigger file ${file} is invalid: on has none of runEnded, runFailed or asksSettled`
  );
}
