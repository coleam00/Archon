/**
 * Reading the trigger files that hold run-ended, run-failed, asks-settled and order bindings,
 * from `ARCHON_HOME/triggers`, and the rule files of packs, which installed timers also hold
 * elsewhere (`readRuleFiles`). Every file is read on its own (`readTriggerFiles`), so a file
 * that does not read never stops a reader of the others: it is reported as an
 * `UnreadTriggerFile`, naming the file, why, and the command that fixes it. Readers are views
 * of that one read: the `on` bindings (`readOnBindings`), the bindings an operator orders items
 * through (`readOrderBindings`), and the files by start and host (`readStartFiles`).
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { z } from 'zod';
import { getArchonHome } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import {
  triggerConfigSchema,
  unknownTriggerKeys,
  type AsksSettledTrigger,
  type RunEndedTrigger,
  type RunFailedTrigger,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import type { BindingSource, TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { shellWord } from '@archon/paths/shell-word';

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
  /** The pack and repository that wrote the file, when `pack bindings` did. */
  pack?: TriggerConfig['pack'];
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

/** The three `on` forms, by the key a file spells each with. */
export type OnKind = 'runEnded' | 'runFailed' | 'asksSettled';
const ON_KINDS: readonly OnKind[] = ['runEnded', 'runFailed', 'asksSettled'];

/**
 * A trigger file that does not read as a binding: why (`reason`, naming the file), the
 * command that fixes it (`fix`), and what it names, read loosely from its JSON where it has
 * the field, so a reader can tell whether the file is about what it is reading for.
 */
export interface UnreadTriggerFile {
  file: string;
  reason: string;
  fix: string;
  loose: {
    bindingId?: string;
    sourceInstanceId?: string;
    hostId?: string;
    on?: { kind: OnKind; workflowName?: string };
  };
}

/**
 * Whether a trigger file that does not read may bind what the end of a run of `workflowName`
 * hands on: a start from its end, or from the asks it leaves, which may need the checkout the
 * run ends on. It names that workflow loosely, or no `on` workflow a reader can tell. A file
 * that names another workflow is about that one's end, and its own end records it; a
 * run-failed file is about a failure, which attention lists as it is.
 */
export function mayBindEnd(file: UnreadTriggerFile, workflowName: string): boolean {
  const on = file.loose.on;
  if (on?.kind === 'runFailed') return false;
  return on?.workflowName === undefined || on.workflowName === workflowName;
}

/** One file of the directory as read: its config and `on` binding, or why it does not read. */
type TriggerFileRead = { file: string; value: unknown } & (
  | { config: TriggerConfig; binding: OnBinding | undefined }
  | {
      /** Set when the schema read and only its `on` does not (see `onBindingOf`). */
      config: TriggerConfig | undefined;
      /** Whether the file is a JSON object with `on`, or one with no form a reader can tell. */
      onFile: boolean;
      error: TriggerFileError;
      unread: UnreadTriggerFile;
    }
);

/**
 * Whether a file in the triggers directory is a registration: the one rule for which files
 * every reader of the directory reads, `trigger remove` included. Anything else, such as a
 * `.tmp` an add is still writing, is not.
 */
export function isTriggerFileName(name: string): boolean {
  return name.endsWith('.json');
}

/**
 * Every `.json` file in `directory`, each read on its own, in file-name order; undefined
 * when the directory is missing. Any other error listing the directory throws as it is: it
 * is no one file's fault. A file listed but gone by its read is left out (`readListedFile`).
 */
async function readTriggerFiles(directory: string): Promise<TriggerFileRead[] | undefined> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(isTriggerFileName).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const files: TriggerFileRead[] = [];
  for (const name of names) {
    const read = await readTriggerFile(join(directory, name));
    if (read) files.push(read);
  }
  return files;
}

async function readTriggerFile(file: string): Promise<TriggerFileRead | undefined> {
  let value: unknown;
  try {
    const text = await readListedFile(file);
    if (text === undefined) return undefined;
    value = JSON.parse(text) as unknown;
  } catch (error) {
    const unreadable = new TriggerFileError(
      `Trigger file ${file} is not readable JSON: ${(error as Error).message}`,
      { cause: error }
    );
    // A file that is not JSON names no form, so it may be one with `on`.
    return unreadFile(file, undefined, true, unreadable, undefined);
  }
  const onFile = isRecord(value) && 'on' in value;
  const parsed = triggerConfigSchema.safeParse(value);
  if (!parsed.success)
    return unreadFile(file, undefined, onFile, invalidFile(file, parsed.error), value);
  try {
    return { file, value, config: parsed.data, binding: onBindingOf(file, parsed.data) };
  } catch (error) {
    return unreadFile(file, parsed.data, onFile, error as TriggerFileError, value);
  }
}

function unreadFile(
  file: string,
  config: TriggerConfig | undefined,
  onFile: boolean,
  error: TriggerFileError,
  value: unknown
): TriggerFileRead {
  return {
    file,
    value,
    config,
    onFile,
    error,
    unread: { file, reason: error.message, fix: fileFix(file, value), loose: looseIdentity(value) },
  };
}

/**
 * The command that fixes the trigger file `file` holding `value`, valid or not: by the binding
 * id and pack it names (`triggerFix`), or by hand when it names no id, such as when it is not
 * JSON.
 */
function fileFix(file: string, value: unknown): string {
  const { bindingId } = looseIdentity(value);
  const pack = isRecord(value) && isRecord(value.pack) ? value.pack : {};
  return bindingId === undefined
    ? `fix the JSON in ${file} or delete it`
    : triggerFix(bindingId, { key: stringOf(pack.key), repository: stringOf(pack.repository) });
}

/** What a file names, read without the schema: each field only when it has that type. */
function looseIdentity(value: unknown): UnreadTriggerFile['loose'] {
  if (!isRecord(value)) return {};
  const binding = isRecord(value.binding) ? value.binding : {};
  const on = isRecord(value.on) ? value.on : {};
  const kind = ON_KINDS.find(key => key in on);
  const form = kind !== undefined && isRecord(on[kind]) ? on[kind] : {};
  return {
    bindingId: stringOf(binding.bindingId),
    sourceInstanceId: stringOf(value.sourceInstanceId),
    hostId: stringOf(binding.hostId),
    on: kind === undefined ? undefined : { kind, workflowName: stringOf(form.workflowName) },
  };
}

/**
 * The command that fixes a trigger file that does not read, or a binding that cannot start:
 * `trigger remove` by its id, which reads the id without checking the rest of the file, and
 * for a file a pack wrote, the apply that brings the pack's set in step. A file with no id is
 * fixed or deleted by hand (see `unreadFile`).
 */
function triggerFix(
  bindingId: string,
  pack: { key?: string | undefined; repository?: string | undefined } | undefined
): string {
  const fromPack =
    pack?.key !== undefined && pack.repository !== undefined
      ? ` or archon pack bindings ${pack.key} --repo ${pack.repository} --apply`
      : '';
  return `archon trigger remove ${bindingId}${fromPack}`;
}

/** The command that fixes a binding with a problem, such as a started workflow that is gone. */
export function bindingFix(file: OnBindingFile): string {
  return triggerFix(file.binding.bindingId, file.pack);
}

/**
 * A binding that reads but cannot start, as every surface reports it: its file, why
 * (`reason`, such as a workflow its project no longer has) and the command that fixes it.
 */
export function bindingReport(file: OnBindingFile, reason: string): TriggerFileReport {
  return { ...bindingSource(file), reason };
}

/** A registered trigger file as the source of the starts it makes (`bindingFix`). */
export function bindingSource(file: OnBindingFile): BindingSource {
  return { file: file.file, fix: bindingFix(file) };
}

/**
 * The file `trigger fire --binding` fired. A registration (`isTriggerFileName` in the triggers
 * directory, the files `trigger remove` reaches) is fixed as one (`bindingSource`). Any other
 * file, such as a timer's config, even one kept in that directory, is fixed in place and fired
 * again: `trigger remove` would reach a registration of the same binding id instead.
 */
export function firedSource(file: OnBindingFile): BindingSource {
  const path = resolve(file.file);
  if (dirname(path) === resolve(getTriggersPath()) && isTriggerFileName(basename(path)))
    return bindingSource({ ...file, file: path });
  return {
    file: path,
    fix: `fix ${path}, then fire it again: archon trigger fire --binding ${shellWord(path)}`,
  };
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The trigger files of a directory with `on`, as the readers of a run's end, failure or
 * settled asks and `trigger check` read them: `exists` is false only for a missing directory.
 * `bindings` are the files that read, in file-name order. `unread` are the files that do not:
 * every one with `on` or with no form a reader can tell, such as one that is not JSON. A JSON
 * object without `on` is a schedule or fire-only file, whose own readers report it. Two files
 * that share a `sourceInstanceId` are both unread, each naming the other.
 */
export interface OnBindings {
  exists: boolean;
  bindings: OnBinding[];
  unread: UnreadTriggerFile[];
}

/** Every trigger file in `directory` with `on`, each read on its own (see `OnBindings`). */
export async function readOnBindings(directory: string): Promise<OnBindings> {
  const files = await readTriggerFiles(directory);
  if (files === undefined) return { exists: false, bindings: [], unread: [] };
  // In file-name order: the files with `on` that read, and those that may have `on` but do not.
  const read = files.flatMap((entry): (OnBinding | UnreadTriggerFile)[] => {
    if ('unread' in entry) return entry.onFile ? [entry.unread] : [];
    return entry.binding ? [entry.binding] : [];
  });
  const bySource = new Map<string, OnBinding[]>();
  for (const entry of read)
    if (!('loose' in entry))
      bySource.set(entry.sourceInstanceId, [
        ...(bySource.get(entry.sourceInstanceId) ?? []),
        entry,
      ]);
  const result: OnBindings = { exists: true, bindings: [], unread: [] };
  for (const entry of read) {
    const shared = 'loose' in entry ? undefined : sharedSource(entry, bySource);
    if ('loose' in entry) result.unread.push(entry);
    else if (shared) result.unread.push(shared);
    else result.bindings.push(entry);
  }
  return result;
}

/**
 * `binding` as an unread file when another file with `on` shares its `sourceInstanceId`.
 * Every form makes a receipt's delivery id from the run (and a linked start's from its
 * holder) without the file, so two files with one source would collide on it and the second
 * start would replay as the first. Which one was meant cannot be known.
 */
function sharedSource(
  binding: OnBinding,
  bySource: ReadonlyMap<string, OnBinding[]>
): UnreadTriggerFile | undefined {
  const sharing = (bySource.get(binding.sourceInstanceId) ?? []).filter(other => other !== binding);
  if (sharing.length === 0) return undefined;
  return {
    file: binding.file,
    reason: `Trigger file ${binding.file} shares sourceInstanceId '${binding.sourceInstanceId}' with ${sharing.map(other => other.file).join(', ')}; each binding with on needs its own`,
    fix: `${bindingFix(binding)}, or give one of them another sourceInstanceId`,
    loose: {
      bindingId: binding.binding.bindingId,
      sourceInstanceId: binding.sourceInstanceId,
      hostId: binding.binding.hostId,
      on: { kind: onKind(binding), workflowName: onWorkflowName(binding) },
    },
  };
}

function onKind(binding: OnBinding): OnKind {
  return 'runEnded' in binding ? 'runEnded' : 'runFailed' in binding ? 'runFailed' : 'asksSettled';
}

function onWorkflowName(binding: OnBinding): string {
  if ('runEnded' in binding) return binding.runEnded.workflowName;
  return 'runFailed' in binding ? binding.runFailed.workflowName : binding.asksSettled.workflowName;
}

/** The bindings of one `on` form, and the unread files that may be of it. */
export interface OnBindingsOf<B extends OnBinding> {
  bindings: B[];
  /** The unread files of this form, and those whose form cannot be read. */
  unread: UnreadTriggerFile[];
}

function ofKind<B extends OnBinding>(
  read: OnBindings,
  kind: OnKind,
  isKind: (binding: OnBinding) => binding is B
): OnBindingsOf<B> {
  return {
    bindings: read.bindings.filter(isKind),
    unread: read.unread.filter(file => file.loose.on === undefined || file.loose.on.kind === kind),
  };
}

/** A trigger file an operator orders items through: a pack wrote it, for one repository. */
export interface OrderBinding {
  file: string;
  config: TriggerConfig & Required<Pick<TriggerConfig, 'order' | 'item' | 'pack'>>;
}

/**
 * Every binding in `directory` that takes orders, and the files without `on` that do not read,
 * which may take them. A file without `pack` names no repository, so it is not one.
 */
export async function readOrderBindings(
  directory: string
): Promise<{ bindings: OrderBinding[]; unread: UnreadTriggerFile[] }> {
  const files = (await readTriggerFiles(directory)) ?? [];
  return {
    bindings: files.flatMap(entry => {
      if ('unread' in entry) return [];
      const { order, item, pack } = entry.config;
      return order && item && pack
        ? [{ file: entry.file, config: { ...entry.config, order, item, pack } }]
        : [];
    }),
    unread: files.flatMap(entry =>
      'unread' in entry && entry.unread.loose.on === undefined ? [entry.unread] : []
    ),
  };
}

/**
 * The files in `directory` nothing starts by itself: no `on`, no schedule. They are fired by an
 * operator, a run or an order. A file that does not read is `trigger check`'s to report.
 */
export async function readFireOnlyBindings(
  directory: string
): Promise<{ file: string; config: TriggerConfig }[]> {
  return ((await readTriggerFiles(directory)) ?? []).flatMap(entry =>
    'unread' in entry || entry.config.on !== undefined || entry.config.schedule !== undefined
      ? []
      : [{ file: entry.file, config: entry.config }]
  );
}

/** A trigger file a pack wrote: `pack.key` and `pack.binding` name its rule. */
export type RuleFile = OnBindingFile & Required<Pick<OnBindingFile, 'pack'>>;

/**
 * Every rule file of a pack in `directory` and among `timerFiles`, the files installed timers
 * fire, and the files that do not read. A file reached both ways is listed once. A timer's file
 * that is gone is left out: `trigger check` reports it.
 */
export async function readRuleFiles(
  directory: string,
  timerFiles: readonly string[]
): Promise<{ rules: RuleFile[]; unread: UnreadTriggerFile[] }> {
  const files = (await readTriggerFiles(directory)) ?? [];
  const listed = new Set(await Promise.all(files.map(({ file }) => canonicalPath(file))));
  for (const timerFile of timerFiles) {
    const path = await canonicalPath(timerFile);
    if (listed.has(path)) continue;
    listed.add(path);
    const read = await readTriggerFile(timerFile);
    if (read) files.push(read);
  }
  return {
    rules: files.flatMap(entry => {
      if ('unread' in entry || entry.config.pack === undefined) return [];
      const { sourceInstanceId, binding, pack } = entry.config;
      return [{ file: entry.file, sourceInstanceId, binding, pack }];
    }),
    unread: files.flatMap(entry => ('unread' in entry ? [entry.unread] : [])),
  };
}

/** Every run-failed binding in `directory`, and the unread files that may be one. */
export async function readRunFailedBindings(
  directory: string
): Promise<OnBindingsOf<RunFailedBinding>> {
  return ofKind(
    await readOnBindings(directory),
    'runFailed',
    (binding): binding is RunFailedBinding => 'runFailed' in binding
  );
}

/** Every asks-settled binding in `directory`, and the unread files that may be one. */
export async function readAsksSettledBindings(
  directory: string
): Promise<OnBindingsOf<AsksSettledBinding>> {
  return ofKind(
    await readOnBindings(directory),
    'asksSettled',
    (binding): binding is AsksSettledBinding => 'asksSettled' in binding
  );
}

/**
 * The hosts the trigger files name now: every distinct `binding.hostId` named by a trigger
 * file in `directory`, whatever its form (`on`, `schedule` or fire-only), in file-name order.
 * Which hosts this install drains, these, the ones event bindings name and the ones a removed
 * file named, is `installHosts`'s decision. A host known only from queued work in a shared
 * store is another machine's, so it is never read from the store. A file that does not read is
 * returned as a failure naming it, and the other files are still read: one broken file must not
 * keep every other host waiting.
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
   * does not parse names nothing, so it is in no entry (see `unnamed`).
   */
  byStart: Map<string, StartFileEntry[]>;
  /** The hosts the files whose schema reads name. */
  hosts: Set<string>;
  /** The files that did not read, each naming its file. */
  unread: TriggerFileError[];
  /**
   * The files that did not read and name no `sourceInstanceId` or no `binding.hostId`: they
   * are in no `byStart` entry, so any start with no entry may be theirs.
   */
  unnamed: TriggerFileError[];
}

/** The `byStart` key of a start of `sourceInstanceId` on `hostId`. */
export function startFileKey(sourceInstanceId: string, hostId: string): string {
  return JSON.stringify([sourceInstanceId, hostId]);
}

/**
 * Every trigger file in `directory`, by the start it registers (see `StartFiles`). A file
 * that does not read is filed under the identity it names, read loosely, so only the start
 * it registers waits on it.
 */
export async function readStartFiles(directory: string): Promise<StartFiles> {
  const read: StartFiles = { byStart: new Map(), hosts: new Set(), unread: [], unnamed: [] };
  const add = (
    sourceInstanceId: string | undefined,
    hostId: string | undefined,
    entry: StartFileEntry
  ) => {
    // Only a file that does not read can lack either id.
    if (sourceInstanceId === undefined || hostId === undefined) {
      if ('unreadable' in entry) read.unnamed.push(entry.unreadable);
      return;
    }
    const key = startFileKey(sourceInstanceId, hostId);
    read.byStart.set(key, [...(read.byStart.get(key) ?? []), entry]);
  };
  for (const entry of (await readTriggerFiles(directory)) ?? []) {
    if (entry.config) read.hosts.add(entry.config.binding.hostId);
    if ('unread' in entry) {
      read.unread.push(entry.error);
      add(entry.unread.loose.sourceInstanceId, entry.unread.loose.hostId, {
        unreadable: entry.error,
      });
      continue;
    }
    add(entry.config.sourceInstanceId, entry.config.binding.hostId, { binding: entry.binding });
  }
  return read;
}

function invalidFile(file: string, error: z.ZodError): TriggerFileError {
  return new TriggerFileError(
    `Trigger file ${file} is invalid: ${error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`
  );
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
 * Every file in `directory` whose JSON parses, with its value and the command that fixes it
 * (`fileFix`), in file-name order: what the readers of every form (`trigger check`'s
 * fire-only pass, `readUnknownTriggerKeys`) read. A file that does not parse or cannot be
 * opened is left out; `readOnBindings` reports it.
 */
export async function readTriggerJson(
  directory: string
): Promise<{ file: string; value: unknown; fix: string }[]> {
  return ((await readTriggerFiles(directory)) ?? []).flatMap(({ file, value }) =>
    value === undefined ? [] : [{ file, value, fix: fileFix(file, value) }]
  );
}

/**
 * Every file in `directory` with top-level keys this binary does not read
 * (`unknownTriggerKeys`), with those keys, in file-name order.
 */
export async function readUnknownTriggerKeys(
  directory: string
): Promise<{ file: string; keys: string[] }[]> {
  return (await readTriggerJson(directory)).flatMap(({ file, value }) => {
    const keys = unknownTriggerKeys(value);
    return keys.length > 0 ? [{ file, keys }] : [];
  });
}

/** A parsed trigger file as a binding with `on`, or undefined when it has none. */
function onBindingOf(file: string, config: TriggerConfig): OnBinding | undefined {
  const { on, sourceInstanceId, binding, pack } = config;
  if (!on) return undefined;
  if (!isAbsolute(binding.launch.cwd))
    throw new TriggerFileError(
      `Trigger file ${file} is invalid: binding.launch.cwd must be absolute`
    );
  // The schema holds exactly one of the three.
  const read = { file, sourceInstanceId, binding, ...(pack === undefined ? {} : { pack }) };
  if (on.runEnded) return { ...read, runEnded: on.runEnded };
  if (on.runFailed) return { ...read, runFailed: on.runFailed };
  if (on.asksSettled) return { ...read, asksSettled: on.asksSettled };
  throw new TriggerFileError(
    `Trigger file ${file} is invalid: on has none of runEnded, runFailed or asksSettled`
  );
}
