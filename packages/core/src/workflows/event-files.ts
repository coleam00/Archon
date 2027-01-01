/**
 * The install's event sources and event bindings: one plain JSON file each, in
 * `ARCHON_HOME/events/sources` and `ARCHON_HOME/events/bindings`. This module owns those
 * files: every process reads them through `readEventFiles`, and every command that changes one
 * writes through `placeEventFile` and `removeEventFile`. An operator may edit them as well; both
 * kinds of change are read the same way.
 *
 * A file is known by the id inside it, never by its name. Each is read on its own, so one that
 * does not read is a fault of that file alone. `ARCHON_HOME/bindings`, where `pack bindings`
 * writes what it generates, is not read here.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { getArchonHome } from '@archon/paths';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { jsonValueSchema } from '@archon/workflows/output-ref';
import { resourceStartBindingIntentSchema } from '@archon/workflows/schemas/resource-start';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { triggerProvenanceSchema } from '@archon/workflows/schemas/trigger-provenance';
import { shellWord } from '@archon/paths/shell-word';
import { eventBindingSettingsSchema } from '@archon/workflows/webhook-source-plugin';
import { problemsText } from './config-problems';
import { isTriggerFileName, looseStart, readListedFile, type StartFile } from './trigger-files';

/** `ARCHON_HOME/events`: where the owned sources and event bindings are read from. */
export function getEventsPath(): string {
  return join(getArchonHome(), 'events');
}

const sourceShape = {
  version: z.literal(1),
  // Part of the webhook address and of every receipt's identity.
  sourceInstanceId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "letters, digits, '.', '_' and '-' only"),
  module: z.string().min(1),
  /**
   * Poll the open item waits and the bindings' reads this often. Required of a source whose
   * deliveries only say what to read; the poll finds what a lost delivery missed.
   */
  observe: z
    .object({ everySeconds: z.number().int().min(15) })
    .strict()
    .optional(),
  config: jsonValueSchema,
};

const bindingShape = {
  version: z.literal(1),
  sourceInstanceId: z.string().min(1),
  pack: triggerProvenanceSchema.optional(),
  settings: eventBindingSettingsSchema.optional(),
  /** The source plugin's binding: it checks everything in it but the id. */
  binding: z.looseObject({ bindingId: z.string().min(1) }),
};

/**
 * A source file: wholly the user's. An unknown top-level key is dropped and reported
 * (`unknownKeys`), so a newer Archon can add one without an older one refusing the file.
 */
export const eventSourceFileSchema = z.object(sourceShape);
export type EventSourceEntry = z.infer<typeof eventSourceFileSchema>;

/**
 * An event binding file: `binding` and `pack` are the part a pack generates, `settings` what
 * the user chose. Unknown top-level keys are treated as in a source file; what is inside
 * `binding` and `settings` is strict, because an ignored limit there could widen who may start
 * work.
 */
export const eventBindingFileSchema = z.object(bindingShape);
export type EventBindingEntry = z.infer<typeof eventBindingFileSchema>;

const KINDS = {
  source: { directory: 'sources', shape: sourceShape, what: 'Event source file' },
  binding: { directory: 'bindings', shape: bindingShape, what: 'Event binding file' },
} as const;
export type EventFileKind = keyof typeof KINDS;

export const restedOnFileSchema = z.object({
  file: z.string(),
  /** The file's digest or, for a source whose plugin refused a binding, its `pluginSourceDigest`. */
  seen: z.string(),
});
/** Another file a fault rests on, as it was when the fault was found. */
export type RestedOnFile = z.infer<typeof restedOnFileSchema>;

/** Why a file cannot be used, even when it reads, such as an id another file has. */
export interface EventFileFault {
  fault: TriggerFileReport;
  /**
   * The other files the fault rests on: once one of them changes, it may be repaired. Absent
   * when that is not known more closely than a binding's source file, as a whole.
   */
  faultRestsOn?: RestedOnFile[];
}

/** One file as read: its content, or why it does not read. */
interface EventFileRead<Kind extends EventFileKind, Entry> extends Partial<EventFileFault> {
  kind: Kind;
  file: string;
  /** Of the file's bytes, so two processes can tell whether they read the same one. */
  digest: string;
  /** The parsed JSON, for a command that edits it in place; undefined when it is not JSON. */
  value: unknown;
  /** Top-level keys this binary does not read. */
  unknownKeys: string[];
  /** The content, when the file reads as one of its kind. */
  entry?: Entry;
}
export type EventSourceFile = EventFileRead<'source', EventSourceEntry>;
export type EventBindingFile = EventFileRead<'binding', EventBindingEntry>;
export type EventFile = EventSourceFile | EventBindingFile;

/** Everything in the events directory; a missing one is an empty set. */
export interface EventFiles {
  directory: string;
  sources: EventSourceFile[];
  bindings: EventBindingFile[];
  /** A directory that cannot be listed: what it holds is unknown, not empty. */
  unlisted: TriggerFileReport[];
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The source and binding ids a file names, read without its schema. */
export function eventFileIds(value: unknown): { sourceInstanceId?: string; bindingId?: string } {
  if (!isRecord(value)) return {};
  const id = (held: unknown): string | undefined => (typeof held === 'string' ? held : undefined);
  return {
    sourceInstanceId: id(value.sourceInstanceId),
    bindingId: isRecord(value.binding) ? id(value.binding.bindingId) : undefined,
  };
}

/** The command that removes the file, or how to fix one that names no id. */
function fixOf(kind: EventFileKind, file: string, value: unknown): string {
  const { sourceInstanceId, bindingId } = eventFileIds(value);
  const id = kind === 'source' ? sourceInstanceId : bindingId;
  if (id === undefined) return `fix the JSON in ${file} or delete it`;
  const remove =
    kind === 'source'
      ? `archon event source remove ${shellWord(id)}`
      : `archon event remove ${shellWord(id)}${sourceInstanceId === undefined ? '' : ` --source ${shellWord(sourceInstanceId)}`}`;
  return `fix ${file}, or ${remove}`;
}

/** The fault of `read`, saying `reason`. */
export function eventFileFault(
  { kind, file, value }: Pick<EventFile, 'kind' | 'file' | 'value'>,
  reason: string
): TriggerFileReport {
  return { file, reason: `${KINDS[kind].what} ${file}: ${reason}`, fix: fixOf(kind, file, value) };
}

async function readEventFile<Kind extends EventFileKind, Entry>(
  kind: Kind,
  file: string,
  schema: z.ZodType<Entry>
): Promise<EventFileRead<Kind, Entry> | undefined> {
  const unread = (digest: string, reason: string): EventFileRead<Kind, Entry> => ({
    kind,
    file,
    digest,
    value: undefined,
    unknownKeys: [],
    fault: eventFileFault({ kind, file, value: undefined }, reason),
  });
  let text: string | undefined;
  try {
    text = await readListedFile(file);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return unread(`unreadable:${code ?? ''}`, `cannot be read: ${message}`);
  }
  if (text === undefined) return undefined;
  const digest = sha256(text);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return unread(digest, `not JSON: ${(error as Error).message}`);
  }
  const parsed = schema.safeParse(value);
  const unknownKeys = isRecord(value)
    ? Object.keys(value).filter(key => !Object.hasOwn(KINDS[kind].shape, key))
    : [];
  const read = { kind, file, digest, value, unknownKeys };
  return parsed.success
    ? { ...read, entry: parsed.data }
    : { ...read, fault: eventFileFault(read, problemsText(parsed.error)) };
}

async function readKind<Kind extends EventFileKind, Entry>(
  kind: Kind,
  directory: string,
  schema: z.ZodType<Entry>,
  unlisted: TriggerFileReport[]
): Promise<EventFileRead<Kind, Entry>[]> {
  const path = join(directory, KINDS[kind].directory);
  let names: string[];
  try {
    names = (await readdir(path)).filter(isTriggerFileName).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      unlisted.push({
        file: path,
        reason: `The event ${KINDS[kind].directory} directory ${path} cannot be listed: ${(error as Error).message}`,
        fix: `make ${path} a directory this install can read`,
      });
    return [];
  }
  const read = await Promise.all(names.map(name => readEventFile(kind, join(path, name), schema)));
  return read.filter(file => file !== undefined);
}

/** Marks every file that shares its identity with another: which one was meant cannot be known. */
function faultShared<File extends EventFile>(
  files: readonly File[],
  identity: (file: File) => string | undefined,
  what: string
): void {
  for (const file of files) {
    const id = identity(file);
    if (id === undefined) continue;
    const others = files.filter(other => other !== file && identity(other) === id);
    if (others.length === 0) continue;
    file.fault = eventFileFault(
      file,
      `has the same ${what} as ${others.map(other => other.file).join(', ')}; keep one of them`
    );
    file.faultRestsOn = others.map(other => ({ file: other.file, seen: other.digest }));
  }
}

/** Every owned source and event binding file, each read on its own. */
export async function readEventFiles(directory = getEventsPath()): Promise<EventFiles> {
  const unlisted: TriggerFileReport[] = [];
  const sources = await readKind('source', directory, eventSourceFileSchema, unlisted);
  const bindings = await readKind('binding', directory, eventBindingFileSchema, unlisted);
  faultShared(sources, ({ entry }) => entry?.sourceInstanceId, 'sourceInstanceId');
  faultShared(
    bindings,
    ({ entry }) => entry && JSON.stringify([entry.sourceInstanceId, entry.binding.bindingId]),
    'sourceInstanceId and binding.bindingId'
  );
  // A source file that does not read is still named by its id; one that names none may be any.
  const named = sources.map(({ value }) => eventFileIds(value).sourceInstanceId);
  if (unlisted.length === 0 && !named.includes(undefined))
    for (const file of bindings)
      if (file.entry && !named.includes(file.entry.sourceInstanceId))
        file.fault ??= eventFileFault(
          file,
          `sourceInstanceId: no event source '${file.entry.sourceInstanceId}' is configured`
        );
  return { directory, sources, bindings, unlisted };
}

/**
 * The bindings among `bindings` that a watcher reads: those of a source among `sources` with
 * `observe`. A source without it only takes deliveries.
 */
function observedBindings({
  sources,
  bindings,
}: Pick<EventFiles, 'sources' | 'bindings'>): { file: string; entry: EventBindingEntry }[] {
  const observing = new Set(
    sources.flatMap(({ entry }) => (entry?.observe ? [entry.sourceInstanceId] : []))
  );
  return bindings.flatMap(({ file, entry }) =>
    entry && observing.has(entry.sourceInstanceId) ? [{ file, entry }] : []
  );
}

/** An event rule a watcher reads: a binding of an observing source. */
export interface ObservedRule {
  sourceInstanceId: string;
  bindingId: string;
  file: string;
}

/**
 * The rules a watcher would read if one ran, by file. One with a fault, or whose source has
 * one, is left out: a watcher would not start it, and attention reports the fault.
 */
export async function readObservedRules(directory = getEventsPath()): Promise<ObservedRule[]> {
  const { sources, bindings } = await readEventFiles(directory);
  const usable = ({ fault }: EventFile): boolean => fault === undefined;
  return observedBindings({
    sources: sources.filter(usable),
    bindings: bindings.filter(usable),
  }).map(({ file, entry }) => ({
    sourceInstanceId: entry.sourceInstanceId,
    bindingId: entry.binding.bindingId,
    file,
  }));
}

const boundHostSchema = z.string().trim().min(1);

/**
 * The hosts the bindings of observing sources name in `binding.hostId`: wake observation records
 * starts on them, so this install drains them (`installHosts`). On a shared database a binding of
 * a source without `observe` may name another machine's host, which that machine drains, so it is
 * left out. A binding with a fault still names its host, and a
 * file that does not read names none: the observation pass and attention report both.
 */
export async function readObservedBindingHosts(directory = getEventsPath()): Promise<string[]> {
  const hosts = observedBindings(await readEventFiles(directory)).flatMap(({ entry }) => {
    const host = boundHostSchema.safeParse(entry.binding.hostId);
    return host.success ? [host.data] : [];
  });
  return [...new Set(hosts)];
}

/** Not `pick`, which keeps the intent strict: a plugin's binding holds fields of its own. */
const { bindingId, runAsUserId, launch } = resourceStartBindingIntentSchema.shape;
const eventStartSchema = z.object({ bindingId, runAsUserId, launch });

/**
 * The start each event binding without a fault makes, read as a trigger file's is, without
 * loading its plugin, and under `unread` the fault of each other one, with the workflow it
 * names loosely. A plugin may give its binding another shape: one that holds no such `launch`
 * and `runAsUserId` is left out, and `archon event list` shows it. Throws when the directory
 * cannot be listed, as the readers of the triggers directory do.
 */
export async function readEventStarts(directory = getEventsPath()): Promise<{
  bindings: StartFile[];
  unread: (TriggerFileReport & { loose: { starts?: string } })[];
}> {
  const { bindings, unlisted } = await readEventFiles(directory);
  if (unlisted.length > 0) throw new Error(unlisted.map(({ reason }) => reason).join('; '));
  return {
    bindings: bindings.flatMap(({ file, entry, fault }) => {
      const start = eventStartSchema.safeParse(entry?.binding);
      return fault === undefined && start.success
        ? [{ file, binding: start.data, ...(entry?.pack && { pack: entry.pack }) }]
        : [];
    }),
    unread: bindings.flatMap(({ value, fault }) =>
      fault === undefined
        ? []
        : [{ ...fault, loose: { starts: looseStart(isRecord(value) ? value.binding : undefined) } }]
    ),
  };
}

/** The faults that show without loading a plugin: the files', and an unlisted directory's. */
export function eventFileFaults({ sources, bindings, unlisted }: EventFiles): TriggerFileReport[] {
  return [
    ...unlisted,
    ...[...sources, ...bindings].flatMap(({ fault }) => (fault === undefined ? [] : [fault])),
  ];
}

/**
 * Where a new source or binding file goes: named by its id, with its source's when that name is
 * taken, then with a number. Names that differ only in case are one file on macOS and Windows.
 */
export function newEventFilePath(
  files: Pick<EventFiles, 'directory'> &
    Record<'sources' | 'bindings', readonly Pick<EventFile, 'file'>[]>,
  kind: EventFileKind,
  ids: { sourceInstanceId: string; bindingId?: string }
): string {
  const { sourceInstanceId, bindingId = sourceInstanceId } = ids;
  const directory = join(files.directory, KINDS[kind].directory);
  const taken = new Set(
    [...files.sources, ...files.bindings].map(({ file }) => file.toLowerCase())
  );
  const path = (name: string): string => join(directory, `${encodeURIComponent(name)}.json`);
  const withSource = `${sourceInstanceId}.${bindingId}`;
  let free = path(bindingId);
  for (let count = 1; taken.has(free.toLowerCase()); count += 1)
    free = path(count === 1 ? withSource : `${withSource}.${String(count)}`);
  return free;
}

/** Writes an owned file whole, so a watcher reads the old one or the new one, never part of it. */
export async function placeEventFile(
  directory: string,
  file: string,
  document: unknown
): Promise<void> {
  for (const { directory: kind } of Object.values(KINDS))
    await mkdir(join(directory, kind), { recursive: true });
  await replaceFileAsync(file, `${JSON.stringify(document, null, 2)}\n`);
}

/** Removes an owned file; one already gone is removed. */
export async function removeEventFile(file: string): Promise<void> {
  await rm(file, { force: true });
}
