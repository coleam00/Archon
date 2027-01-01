/**
 * Reading the trigger files that hold run-ended, run-failed, asks-settled, clock, attention and
 * order bindings, from `ARCHON_HOME/triggers`, and the rule files of packs, which installed timers also
 * hold elsewhere (`readRuleFiles`). Every file is read on its own (`readTriggerFiles`), so a file
 * that does not read never stops a reader of the others: it is reported as an
 * `UnreadTriggerFile`, naming the file, why, and the command that fixes it. Readers are views
 * of that one read: the `on` bindings (`readOnBindings`), the clock and attention rules (`readWatchedBindings`),
 * the bindings an operator orders items through (`readOrderBindings`), and the files by start and
 * host (`readStartFiles`).
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { z } from 'zod';
import { getArchonHome } from '@archon/paths';
import { canonicalPath, isSameFileIgnoringCase } from '@archon/paths/canonical-path';
import {
  ON_KINDS,
  triggerConfigSchema,
  unknownTriggerKeys,
  type OnKind,
  type OnTriggers,
  type RunEndedTrigger,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import type { AttentionTrigger } from '@archon/workflows/schemas/attention-trigger';
import type { ClockTrigger } from '@archon/workflows/schemas/clock-trigger';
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

/** What a registered file of any kind, an event binding included, says of the start it makes. */
export interface StartFile extends Pick<OnBindingFile, 'file' | 'pack'> {
  binding: Pick<TriggerConfig['binding'], 'bindingId' | 'runAsUserId' | 'launch'>;
}

/**
 * A trigger file with `on`, as read (`onBindingOf`): its kind, and what it holds for that kind.
 * A reader that treats the kinds differently switches on `kind` and names each, so a new kind
 * does not compile until every one of them decides about it.
 */
export type OnBinding = {
  [K in OnKind]: OnBindingFile & { kind: K; trigger: OnTriggers[K] };
}[OnKind];
type OnBindingOf<K extends OnKind> = Extract<OnBinding, { kind: K }>;

/** A trigger file whose binding the end of a run starts. */
export type RunEndedBinding = OnBindingOf<'runEnded'>;

/** A trigger file whose binding the failure of a run starts (see `run-failed`). */
export type RunFailedBinding = OnBindingOf<'runFailed'>;

/** A trigger file whose binding the settling of a run's asks starts (see `asks-settled`). */
export type AsksSettledBinding = OnBindingOf<'asksSettled'>;

/** A rule the process that watches events starts by itself: what its forms share. */
interface WatchedBinding extends OnBindingFile {
  /** The whole file, which a fire of it takes. */
  config: TriggerConfig;
  /**
   * Since when the rule counts: when the file last changed (`ctime`). An add, a replacement, an
   * edit and a move into the directory all set it, where a move keeps an old `mtime`; a restart
   * does not.
   */
  since: Date;
}

/** A trigger file whose binding starts at times of day (see `clock-rules`). */
export interface ClockBinding extends WatchedBinding {
  clock: ClockTrigger;
}

/** A trigger file whose binding starts when something new needs someone (see `attention-rules`). */
export interface AttentionBinding extends WatchedBinding {
  attention: AttentionTrigger;
}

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
    /** The workflow its binding starts (`launch.workflowName`). */
    starts?: string;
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
  const { on } = file.loose;
  switch (on?.kind) {
    case undefined:
      return true;
    case 'runEnded':
    case 'asksSettled':
      return on.workflowName === undefined || on.workflowName === workflowName;
    case 'runFailed':
      return false;
  }
}

/** What starts a file, by the key it names: `watched` is `clock` or `attention`; `unknown` when it is not JSON and names nothing. */
type TriggerForm = 'on' | 'watched' | 'other' | 'unknown';

/** One file of the directory as read: its config and `on` binding, or why it does not read. */
type TriggerFileRead = { file: string; value: unknown; form: TriggerForm } & (
  | { config: TriggerConfig; binding: OnBinding | undefined }
  | {
      /** Set when the schema read and only its launch directory or `on` does not. */
      config: TriggerConfig | undefined;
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
  let text: string | undefined;
  try {
    text = await readListedFile(file);
  } catch (error) {
    return unreadableFile(file, error);
  }
  return text === undefined ? undefined : readTriggerText(file, text);
}

/** `text` as the file `file` of the directory reads. */
function readTriggerText(file: string, text: string): TriggerFileRead {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return unreadableFile(file, error);
  }
  const form = formOf(value);
  const parsed = triggerConfigSchema.safeParse(value);
  if (!parsed.success)
    return unreadFile(file, undefined, form, invalidFile(file, parsed.error), value);
  try {
    // Nobody is there to see a start of these refused, so the file is refused as it is read.
    if (form !== 'other') assertAbsoluteCwd(file, parsed.data);
    return { file, value, form, config: parsed.data, binding: onBindingOf(file, parsed.data) };
  } catch (error) {
    return unreadFile(file, parsed.data, form, error as TriggerFileError, value);
  }
}

function unreadableFile(file: string, error: unknown): TriggerFileRead {
  const unreadable = new TriggerFileError(
    `Trigger file ${file} is not readable JSON: ${(error as Error).message}`,
    { cause: error }
  );
  return unreadFile(file, undefined, 'unknown', unreadable, undefined);
}

/** A file that names `on` and `clock` or `attention` does not read, and is reported once, as one with `on`. */
function formOf(value: unknown): TriggerForm {
  if (!isRecord(value)) return 'other';
  if ('on' in value) return 'on';
  return 'clock' in value || 'attention' in value ? 'watched' : 'other';
}

function unreadFile(
  file: string,
  config: TriggerConfig | undefined,
  form: TriggerForm,
  error: TriggerFileError,
  value: unknown
): TriggerFileRead {
  return {
    file,
    value,
    config,
    form,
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

/** The workflow a binding starts, read without the schema. */
export function looseStart(binding: unknown): string | undefined {
  const launch = isRecord(binding) ? binding.launch : undefined;
  return isRecord(launch) ? stringOf(launch.workflowName) : undefined;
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
    starts: looseStart(binding),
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
  const apply = packApply(pack);
  return `archon trigger remove ${bindingId}${apply === undefined ? '' : ` or ${apply}`}`;
}

/** The apply that brings a pack's set in step, or undefined for a file no pack wrote. */
function packApply(
  pack: { key?: string | undefined; repository?: string | undefined } | undefined
): string | undefined {
  return pack?.key !== undefined && pack.repository !== undefined
    ? `archon pack bindings ${pack.key} --repo ${pack.repository} --apply`
    : undefined;
}

/**
 * What gives a file's binding a run-as user this install knows. A pack's file is applied again:
 * an edit by hand would keep it from the pack's later updates. A registration is changed in a
 * copy and added again, and any other file, such as a timer's config, is changed in place.
 * Without a file, for a start that knows only its binding, it says what to set. That text also
 * reaches chat and MCP, in the stored problem of a refused start, so its command is labelled.
 */
export function runAsUserFix(file?: Pick<OnBindingFile, 'file' | 'pack'>): string {
  const known = 'a user this install knows (on the CLI: `archon trigger whoami` prints yours)';
  if (file === undefined) return `set its runAsUserId to ${known}`;
  const apply = packApply(file.pack);
  if (apply !== undefined)
    return `${apply}, with --run-as <user-id> for a user other than you and the other flags you registered it with`;
  return isRegistration(file.file)
    ? `set runAsUserId to ${known} in a copy of ${file.file} that keeps its name, then archon trigger add <copy>`
    : `set runAsUserId in ${file.file} to ${known}`;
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

/** Whether `path` is a file `trigger add` and `trigger remove` reach: one of the triggers directory. */
function isRegistration(path: string): boolean {
  const file = resolve(path);
  return dirname(file) === resolve(getTriggersPath()) && isTriggerFileName(basename(file));
}

/**
 * The file `trigger fire --binding` fired. A registration (`isRegistration`) is fixed as one
 * (`bindingSource`). Any other file, such as a timer's config, even one kept in that directory,
 * is fixed in place and fired again: `trigger remove` would reach a registration of the same
 * binding id instead.
 */
export function firedSource(file: OnBindingFile): BindingSource {
  const path = resolve(file.file);
  if (isRegistration(path)) return bindingSource({ ...file, file: path });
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
 * every one with `on`, and one that is not JSON, which names no form. A JSON object without `on`
 * is a clock, attention, schedule or fire-only file, whose own readers report it. Two files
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
  // The files with `on` that read, and those that may have `on` but do not.
  const read = files.flatMap((entry): (OnBinding | UnreadTriggerFile)[] => {
    if ('unread' in entry)
      return entry.form === 'on' || entry.form === 'unknown' ? [entry.unread] : [];
    return entry.binding ? [entry.binding] : [];
  });
  return {
    exists: true,
    ...withOwnSources('on', read, ({ kind, trigger }) => ({
      on: { kind, workflowName: trigger.workflowName },
    })),
  };
}

/** The rules the process that watches events starts, by form, and the files that do not read. */
export interface WatchedBindings {
  clock: ClockBinding[];
  attention: AttentionBinding[];
  unread: UnreadTriggerFile[];
}

/**
 * Every clock and attention rule in `directory`, in file-name order, and the files with either key
 * that do not read: broken, or two that share a `sourceInstanceId`, whatever their form, as an
 * attention rule is remembered by it. A file that is not JSON names no form, so `readOnBindings`
 * alone reports it. Errors listing the directory throw as `readTriggerFiles` says.
 */
export async function readWatchedBindings(directory: string): Promise<WatchedBindings> {
  const read: (ClockBinding | AttentionBinding | UnreadTriggerFile)[] = [];
  for (const entry of (await readTriggerFiles(directory)) ?? []) {
    if (!('unread' in entry)) read.push(...(await watchedBinding(entry.file, entry.config)));
    else if (entry.form === 'watched') read.push(entry.unread);
  }
  const { bindings, unread } = withOwnSources('watched', read, () => ({}));
  return {
    clock: bindings.filter(binding => 'clock' in binding),
    attention: bindings.filter(binding => 'attention' in binding),
    unread,
  };
}

/** The clock or attention rule a file that reads holds; none for another form, or once it is gone. */
async function watchedBinding(
  file: string,
  config: TriggerConfig
): Promise<(ClockBinding | AttentionBinding)[]> {
  const { clock, attention, sourceInstanceId, binding, pack } = config;
  if (clock === undefined && attention === undefined) return [];
  // After the text: a file replaced in between then counts from too late, never from too early.
  const since = await changedAt(file);
  if (since === undefined) return [];
  const rule = { file, sourceInstanceId, binding, ...(pack && { pack }), config, since };
  if (clock !== undefined) return [{ ...rule, clock }];
  return attention === undefined ? [] : [{ ...rule, attention }];
}

/** When a listed file last changed, or undefined when it is gone, as `readListedFile` reads it. */
async function changedAt(file: string): Promise<Date | undefined> {
  try {
    return (await stat(file)).ctime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * `read` with each binding that shares its `sourceInstanceId` with another as an unread file,
 * naming the other. The files of one `form` make a receipt's delivery id from the run or
 * the time, without the file, or remember what a rule was told by its source alone, so two with one
 * source would take each other's starts. Which one was meant cannot be known.
 */
function withOwnSources<B extends OnBindingFile>(
  form: Extract<TriggerForm, 'on' | 'watched'>,
  read: readonly (B | UnreadTriggerFile)[],
  loose: (binding: B) => Pick<UnreadTriggerFile['loose'], 'on'>
): { bindings: B[]; unread: UnreadTriggerFile[] } {
  const bySource = new Map<string, B[]>();
  for (const entry of read)
    if (!('loose' in entry))
      bySource.set(entry.sourceInstanceId, [
        ...(bySource.get(entry.sourceInstanceId) ?? []),
        entry,
      ]);
  const result: { bindings: B[]; unread: UnreadTriggerFile[] } = { bindings: [], unread: [] };
  for (const entry of read) {
    if ('loose' in entry) {
      result.unread.push(entry);
      continue;
    }
    const { file, sourceInstanceId, binding } = entry;
    const sharing = (bySource.get(sourceInstanceId) ?? []).filter(other => other !== entry);
    if (sharing.length === 0) result.bindings.push(entry);
    else
      result.unread.push({
        file,
        reason: `Trigger file ${file} shares sourceInstanceId '${sourceInstanceId}' with ${sharing.map(other => other.file).join(', ')}; each binding with ${form === 'watched' ? 'clock or attention' : form} needs its own`,
        fix: `${bindingFix(entry)}, or give one of them another sourceInstanceId`,
        loose: {
          bindingId: binding.bindingId,
          sourceInstanceId,
          hostId: binding.hostId,
          starts: binding.launch.workflowName,
          ...loose(entry),
        },
      });
  }
  return result;
}

/**
 * Throws the `TriggerFileError` the readers of the triggers directory would report if `text`
 * were registered there as `name`, naming `source`, the file the caller holds. Reads only, so
 * `trigger add` asks before it places anything.
 */
export async function assertReadsAsRegistered(
  source: string,
  name: string,
  text: string
): Promise<void> {
  const read = readTriggerText(source, text);
  if ('unread' in read) throw read.error;
  const { form } = read;
  if (form !== 'on' && form !== 'watched') return;
  const own = (config: TriggerConfig, file: string): OnBindingFile => ({ ...config, file });
  const target = join(getTriggersPath(), name);
  const others: OnBindingFile[] = [];
  for (const other of (await readTriggerFiles(getTriggersPath())) ?? []) {
    if ('unread' in other || other.form !== form) continue;
    // The file this add replaces shares nothing with its replacement.
    if (!(await isSameFileIgnoringCase(other.file, target)))
      others.push(own(other.config, other.file));
  }
  const { unread } = withOwnSources(form, [own(read.config, source), ...others], () => ({}));
  const shared = unread.find(({ file }) => file === source);
  if (shared) throw new TriggerFileError(shared.reason);
}

/** The `on` of a binding as its file spells it: what its revision covers and `trigger check` prints. */
export function fileOn({ kind, trigger }: OnBinding): NonNullable<TriggerConfig['on']> {
  return { [kind]: trigger };
}

/** The end of a run a file binds, or null for one that something else starts. */
export function boundEnd(file: OnBinding): RunEndedTrigger | null {
  switch (file.kind) {
    case 'runEnded':
      return file.trigger;
    case 'runFailed':
    case 'asksSettled':
      return null;
  }
}

/** The bindings of one `on` form, and the unread files that may be of it. */
export interface OnBindingsOf<B extends OnBinding> {
  bindings: B[];
  /** The unread files of this form, and those whose form cannot be read. */
  unread: UnreadTriggerFile[];
}

function ofKind<K extends OnKind>(read: OnBindings, kind: K): OnBindingsOf<OnBindingOf<K>> {
  return {
    bindings: read.bindings.filter((binding): binding is OnBindingOf<K> => binding.kind === kind),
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
 * The files in `directory` nothing starts by itself: no `on`, `schedule`, `clock` or `attention`. They are fired
 * by an operator, a run or an order. A file that does not read is `trigger check`'s to report.
 */
export async function readFireOnlyBindings(
  directory: string
): Promise<{ file: string; config: TriggerConfig }[]> {
  return ((await readTriggerFiles(directory)) ?? []).flatMap(entry => {
    if ('unread' in entry) return [];
    const { on, schedule, clock, attention } = entry.config;
    return (on ?? schedule ?? clock ?? attention)
      ? []
      : [{ file: entry.file, config: entry.config }];
  });
}

/** A trigger file a pack wrote: `pack.key` and `pack.binding` name its rule. */
export type RuleFile = OnBindingFile & Required<Pick<OnBindingFile, 'pack'>>;

/**
 * Every registered binding, of any form: the files in `directory` and those among `timerFiles`,
 * the files installed timers fire, and the files that do not read. A file reached both ways is
 * listed once. A timer's file that is gone is left out: `trigger check` reports it.
 */
export async function readRegisteredBindings(
  directory: string,
  timerFiles: readonly string[]
): Promise<{ bindings: OnBindingFile[]; unread: UnreadTriggerFile[] }> {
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
    bindings: files.flatMap(entry => {
      if ('unread' in entry) return [];
      const { sourceInstanceId, binding, pack } = entry.config;
      return [{ file: entry.file, sourceInstanceId, binding, ...(pack && { pack }) }];
    }),
    unread: files.flatMap(entry => ('unread' in entry ? [entry.unread] : [])),
  };
}

/** The registered bindings a pack wrote (`readRegisteredBindings`). */
export async function readRuleFiles(
  directory: string,
  timerFiles: readonly string[]
): Promise<{ rules: RuleFile[]; unread: UnreadTriggerFile[] }> {
  const { bindings, unread } = await readRegisteredBindings(directory, timerFiles);
  return { rules: bindings.filter((file): file is RuleFile => file.pack !== undefined), unread };
}

/** Every run-failed binding in `directory`, and the unread files that may be one. */
export async function readRunFailedBindings(
  directory: string
): Promise<OnBindingsOf<RunFailedBinding>> {
  return ofKind(await readOnBindings(directory), 'runFailed');
}

/** Every asks-settled binding in `directory`, and the unread files that may be one. */
export async function readAsksSettledBindings(
  directory: string
): Promise<OnBindingsOf<AsksSettledBinding>> {
  return ofKind(await readOnBindings(directory), 'asksSettled');
}

/**
 * The hosts the trigger files name now: every distinct `binding.hostId` named by a trigger
 * file in `directory`, whatever its form (`on`, `clock`, `attention`, `schedule` or fire-only), in file-name order.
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

function assertAbsoluteCwd(file: string, { binding }: TriggerConfig): void {
  if (!isAbsolute(binding.launch.cwd))
    throw new TriggerFileError(
      `Trigger file ${file} is invalid: binding.launch.cwd must be absolute`
    );
}

/**
 * A parsed trigger file as a binding with `on`, or undefined when it has none: the one place
 * the file's form becomes a kind. `fileOn` turns it back.
 */
export function onBindingOf(file: string, config: TriggerConfig): OnBinding | undefined {
  const { on, sourceInstanceId, binding, pack } = config;
  if (!on) return undefined;
  const read = { file, sourceInstanceId, binding, ...(pack === undefined ? {} : { pack }) };
  // The schema holds exactly one of these; a kind added to it does not compile until read here.
  const { runEnded, runFailed, asksSettled, ...others } = on;
  others satisfies Record<string, never>;
  if (runEnded) return { ...read, kind: 'runEnded', trigger: runEnded };
  if (runFailed) return { ...read, kind: 'runFailed', trigger: runFailed };
  if (asksSettled) return { ...read, kind: 'asksSettled', trigger: asksSettled };
  throw new TriggerFileError(
    `Trigger file ${file} is invalid: on has none of runEnded, runFailed or asksSettled`
  );
}
