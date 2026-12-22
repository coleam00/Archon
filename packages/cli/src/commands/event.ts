/**
 * `archon event add|set|remove`, `archon event source add|set|remove` and `archon event move`:
 * the commands that change the install's owned event files (`event-files.ts`). `event list` is
 * the operator table's.
 *
 * An edit changes the file's own JSON, so what a newer Archon or a person put there stays, and
 * is checked with the source's plugin before it is written: a refused edit leaves the file as
 * it was. Whoever watches uses the change on its next pass.
 */
import { readFile } from 'node:fs/promises';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { problemsText } from '@archon/core/workflows/config-problems';
import {
  type EventBindingFile,
  eventBindingFileSchema,
  type EventFiles,
  eventFileIds,
  type EventSourceEntry,
  type EventSourceFile,
  eventSourceFileSchema,
  newEventFilePath,
  placeEventFile,
  readEventFiles,
  removeEventFile,
} from '@archon/core/workflows/event-files';
import { createEventSet } from '@archon/core/workflows/event-set';
import { loadSourcePlugin } from '@archon/core/workflows/load-source-plugin';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { writeStdout } from '../utils/stdout';
import { moveEventSources } from './event-move';
import { parseLabellers } from './pack-target';

/** The flags of the event commands, as the parser gives them. */
export interface EventOptions {
  json?: boolean;
  source?: string;
  labels?: string[];
  labellers?: string;
  noLabel?: boolean;
  noLabellers?: boolean;
  every?: string;
  noObserve?: boolean;
  config?: string;
  from?: string;
  dryRun?: boolean;
}

/** What a command did: its `--json` fields and its text. */
export interface EventOutcome {
  result: Record<string, unknown>;
  text: string;
}

const USAGE = [
  'Usage: archon event list [--project <id|name|key>]',
  '       archon event add <file> [--source <id>] [--label <name>] [--labellers <login,...>]',
  '       archon event set <binding-id> [--source <id>] [--label <name> | --no-label] [--labellers <login,...> | --no-labellers]',
  '       archon event remove <binding-id> [--source <id>]',
  '       archon event source add <file>',
  '       archon event source set <id> [--every <seconds> | --no-observe] [--config <file>]',
  '       archon event source remove <id>',
  '       archon event move [--from <file>] [--dry-run]',
].join('\n');

const NEXT_PASS = 'A running watcher uses it on its next pass.';

type Document = Record<string, unknown>;

function isDocument(value: unknown): value is Document {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readDocument(file: string): Promise<Document> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`${file} cannot be read as JSON: ${(error as Error).message}`);
  }
  if (!isDocument(value)) throw new Error(`${file} does not hold a JSON object.`);
  return value;
}

/** The files as they are, refusing to edit a set that cannot be listed. */
async function editableFiles(): Promise<EventFiles> {
  const files = await readEventFiles();
  const [unlisted] = files.unlisted;
  if (unlisted !== undefined) throw new Error(`${unlisted.reason}. ${unlisted.fix}.`);
  return files;
}

/** The one source or binding file among `matches`, or why there is not one. */
function only<File extends { file: string }>(matches: readonly File[], none: string): File {
  const [match, ...others] = matches;
  if (match === undefined) throw new Error(none);
  if (others.length > 0)
    throw new Error(
      `${matches.map(({ file }) => file).join(' and ')} both match. Name the source with --source, or delete the file you do not mean.`
    );
  return match;
}

function sourceFile({ sources }: EventFiles, id: string): EventSourceFile {
  return only(
    sources.filter(({ value }) => eventFileIds(value).sourceInstanceId === id),
    `No event source '${id}' is configured. Configured: ${sourceIds(sources)}.`
  );
}

const sourceIds = (sources: readonly EventSourceFile[]): string =>
  sources.map(({ file, value }) => eventFileIds(value).sourceInstanceId ?? file).join(', ') ||
  'none';

function bindingFiles({ bindings }: EventFiles, id: string, source?: string): EventBindingFile[] {
  return bindings.filter(({ value }) => {
    const ids = eventFileIds(value);
    return ids.bindingId === id && (source === undefined || ids.sourceInstanceId === source);
  });
}

function bindingFile(files: EventFiles, id: string, source?: string): EventBindingFile {
  return only(
    bindingFiles(files, id, source),
    `No event binding '${id}'${source === undefined ? '' : ` of source '${source}'`} is registered. \`archon event list\` shows them.`
  );
}

/** Loads `source` with `bindings`, and refuses when it or one of them does not load. */
async function assertLoads(
  source: EventSourceEntry,
  bindings: readonly ConfiguredBinding[]
): Promise<void> {
  const failed = (reason: string): never => {
    throw new Error(`Nothing was changed: ${reason}`);
  };
  const { refused } = await loadSourcePlugin(source, bindings, {
    bundled: bundledSourcePlugins,
    observingOnly: true,
  }).catch((error: unknown) =>
    failed(`event source '${source.sourceInstanceId}': ${problemsText(error)}`)
  );
  if (refused.length > 0)
    failed(
      refused
        .map(
          ({ bindingId, problems }) =>
            `event binding '${bindingId}': ${problems.map(({ path, message }) => `${path}: ${message}`).join('; ')}`
        )
        .join('. ')
    );
}

/** The document as its schema reads it, refusing one that does not. */
function parsed<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown };
  },
  document: Document,
  file: string
): T {
  const read = schema.safeParse(document);
  if (!read.success) throw new Error(`Nothing was changed: ${file}: ${problemsText(read.error)}`);
  return read.data;
}

/** What the flags choose over `held`: a setting named, one dropped, and the rest as they were. */
function settingsOf(held: unknown, options: EventOptions): Document | undefined {
  const { labels = [], labellers, noLabel, noLabellers } = options;
  if (labels.length > 1) throw new Error('A binding has one label: pass --label once.');
  const [label] = labels;
  if ((label !== undefined && noLabel) || (labellers !== undefined && noLabellers))
    throw new Error('Set a setting or drop it, not both.');
  const {
    label: heldLabel,
    labellers: heldLabellers,
    ...rest
  }: Document = isDocument(held) ? held : {};
  const settings = {
    ...rest,
    label: noLabel ? undefined : (label ?? heldLabel),
    labellers: noLabellers
      ? undefined
      : labellers === undefined
        ? heldLabellers
        : parseLabellers(labellers),
  };
  const kept = Object.entries(settings).filter(([, value]) => value !== undefined);
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

/** Checks a binding's document with its source's plugin and writes it. */
async function writeBinding(files: EventFiles, file: string, document: Document): Promise<void> {
  const { sourceInstanceId, binding, settings } = parsed(eventBindingFileSchema, document, file);
  const source = sourceFile(files, sourceInstanceId);
  if (source.entry === undefined)
    throw new Error(
      `Nothing was changed: its source does not read, so the binding cannot be checked. ${source.fault?.reason ?? ''}`
    );
  await assertLoads(source.entry, [{ binding, ...(settings && { settings }) }]);
  await placeEventFile(files.directory, file, document);
}

/** The source a binding is added to: the one named, the one it is already with, or the only one. */
function sourceFor(files: EventFiles, id: string, named: string | undefined): string {
  if (named !== undefined) return named;
  const [held, ...others] = bindingFiles(files, id);
  const known = held && eventFileIds(held.value).sourceInstanceId;
  if (known !== undefined && others.length === 0) return known;
  const [source, ...more] = files.sources;
  const id0 = source && eventFileIds(source.value).sourceInstanceId;
  if (id0 !== undefined && more.length === 0) return id0;
  throw new Error(
    files.sources.length === 0
      ? 'No event source is configured, so the binding has nowhere to go. Add one first: archon event source add <file>'
      : `Several event sources are configured. Name one with --source: ${sourceIds(files.sources)}.`
  );
}

/**
 * Registers a binding: a file `pack bindings` wrote, or an owned one. One already registered
 * takes the new generated part and keeps every setting the file and flags do not name.
 */
async function addBinding(path: string, options: EventOptions): Promise<EventOutcome> {
  const given = await readDocument(path);
  const { bindingId, sourceInstanceId: owner } = eventFileIds(given);
  if (bindingId === undefined)
    throw new Error(`${path} names no binding.bindingId, so it is not an event binding file.`);
  const files = await editableFiles();
  const sourceInstanceId = sourceFor(files, bindingId, options.source ?? owner);
  const [held] = bindingFiles(files, bindingId, sourceInstanceId);
  const before = held !== undefined && isDocument(held.value) ? held.value : {};
  const { pack: _pack, settings: chosen, ...rest } = before;
  const settings = settingsOf(
    {
      ...(isDocument(chosen) ? chosen : {}),
      ...(isDocument(given.settings) ? given.settings : {}),
    },
    options
  );
  const { settings: _settings, ...generated } = given;
  const file = held?.file ?? newEventFilePath(files, 'binding', { sourceInstanceId, bindingId });
  await writeBinding(files, file, {
    ...rest,
    ...generated,
    version: 1,
    sourceInstanceId,
    ...(settings && { settings }),
  });
  return {
    result: { bindingId, source: sourceInstanceId, file, replaced: held !== undefined },
    text: `${held === undefined ? 'Added' : 'Replaced'} event binding ${bindingId} of source ${sourceInstanceId}: ${file}. ${NEXT_PASS}`,
  };
}

async function setBinding(id: string, options: EventOptions): Promise<EventOutcome> {
  const files = await editableFiles();
  const held = bindingFile(files, id, options.source);
  const { labels, labellers, noLabel, noLabellers } = options;
  if (labels === undefined && labellers === undefined && !noLabel && !noLabellers)
    throw new Error(
      `Pass what to set: --label, --no-label, --labellers or --no-labellers.\n${USAGE}`
    );
  const { settings: before, ...document } = isDocument(held.value) ? held.value : {};
  const settings = settingsOf(before, options);
  await writeBinding(files, held.file, { ...document, ...(settings && { settings }) });
  return {
    result: { bindingId: id, file: held.file, settings: settings ?? {} },
    text: `Set event binding ${id}: ${held.file}. ${NEXT_PASS}`,
  };
}

async function removeBinding(id: string, options: EventOptions): Promise<EventOutcome> {
  const { file } = bindingFile(await editableFiles(), id, options.source);
  await removeEventFile(file);
  return {
    result: { bindingId: id, file },
    text: `Removed event binding ${id}: ${file}. A running watcher stops using it on its next pass.`,
  };
}

async function addSource(path: string): Promise<EventOutcome> {
  const document = await readDocument(path);
  const source = parsed(eventSourceFileSchema, document, path);
  const files = await editableFiles();
  const { sourceInstanceId } = source;
  if (files.sources.some(({ value }) => eventFileIds(value).sourceInstanceId === sourceInstanceId))
    throw new Error(
      `Event source '${sourceInstanceId}' is already configured. Change it with archon event source set ${sourceInstanceId}, or edit its file.`
    );
  await assertLoads(source, []);
  const file = newEventFilePath(files, 'source', { sourceInstanceId });
  await placeEventFile(files.directory, file, document);
  return {
    result: { source: sourceInstanceId, file },
    text: `Added event source ${sourceInstanceId}: ${file}. ${NEXT_PASS}`,
  };
}

async function setSource(id: string, options: EventOptions): Promise<EventOutcome> {
  const { every, noObserve, config } = options;
  if (every === undefined && noObserve !== true && config === undefined)
    throw new Error(`Pass what to set: --every, --no-observe or --config.\n${USAGE}`);
  if (every !== undefined && noObserve) throw new Error('Pass --every or --no-observe, not both.');
  const files = await editableFiles();
  const held = sourceFile(files, id);
  const { observe: before, ...document } = isDocument(held.value) ? held.value : {};
  const observe = noObserve
    ? undefined
    : every === undefined
      ? before
      : { everySeconds: Number(every) };
  const next = {
    ...document,
    ...(observe === undefined ? {} : { observe }),
    ...(config === undefined ? {} : { config: await readDocument(config) }),
  };
  const source = parsed(eventSourceFileSchema, next, held.file);
  // The bindings that load now must still load; one that already does not is no reason to refuse.
  const { current } = await loadedSet();
  const bindings = current.sources.find(
    ({ sourceInstanceId }) => sourceInstanceId === id
  )?.bindings;
  await assertLoads(
    source,
    (bindings ?? []).map(({ entry: { binding, settings } }) => ({
      binding,
      ...(settings && { settings }),
    }))
  );
  await placeEventFile(files.directory, held.file, next);
  return {
    result: { source: id, file: held.file, everySeconds: source.observe?.everySeconds ?? null },
    text: `Set event source ${id}: ${source.observe === undefined ? 'it does not observe' : `polled every ${String(source.observe.everySeconds)}s`} (${held.file}). ${NEXT_PASS}`,
  };
}

async function loadedSet() {
  const set = createEventSet({ host: 'read', bundled: bundledSourcePlugins });
  await set.refresh();
  return set;
}

async function removeSource(id: string): Promise<EventOutcome> {
  const files = await editableFiles();
  const { file } = sourceFile(files, id);
  const named = files.bindings.filter(({ value }) => eventFileIds(value).sourceInstanceId === id);
  if (named.length > 0)
    throw new Error(
      `Event source '${id}' still has ${String(named.length)} binding(s): ${named.map(({ file, value }) => eventFileIds(value).bindingId ?? file).join(', ')}. Remove each first: archon event remove <binding-id> --source ${id}`
    );
  await removeEventFile(file);
  return {
    result: { source: id, file },
    text: `Removed event source ${id}: ${file}. A running watcher stops using it on its next pass.`,
  };
}

/** The operation the words after `archon event` name, with its one argument. */
async function run(words: readonly string[], options: EventOptions): Promise<EventOutcome> {
  if (words[0] === 'move' && words.length === 1)
    return moveEventSources({ from: options.from, dryRun: options.dryRun === true });
  const [verb, argument] = [words.slice(0, -1).join(' '), words.at(-1) ?? ''];
  switch (verb) {
    case 'add':
      return addBinding(argument, options);
    case 'set':
      return setBinding(argument, options);
    case 'remove':
      return removeBinding(argument, options);
    case 'source add':
      return addSource(argument);
    case 'source set':
      return setSource(argument, options);
    case 'source remove':
      return removeSource(argument);
    default:
      throw new Error(USAGE);
  }
}

/** `words` are those after `archon event`. */
export async function eventCommand(
  words: readonly string[],
  options: EventOptions
): Promise<number> {
  const { result, text } = await run(words, options);
  await writeStdout(
    options.json
      ? `${JSON.stringify({ ok: true, action: `event ${words[0] === 'source' ? words.slice(0, 2).join(' ') : (words[0] ?? '')}`, ...result })}\n`
      : `${text}\n`
  );
  return 0;
}
