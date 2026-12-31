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
import { defaultGithubSource } from '@archon/adapters/forge/github/source-config';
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
  removeEventFile,
} from '@archon/core/workflows/event-files';
import { createEventSet } from '@archon/core/workflows/event-set';
import { EVENT_MOVE_COMMAND } from '@archon/core/workflows/old-event-sources';
import { isRecord } from '@archon/paths/record';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { writeStdout } from '../utils/stdout';
import { moveEventSources, unmovedFiles } from './event-move';
import { recordByHand } from './pack-apply-standing';
import {
  bindingFiles,
  type Document,
  editableFiles,
  type HeldBinding,
  loadProblem,
  oneSource,
  packSource,
  plannedSource,
  registeredDocument,
  sourceIds,
} from './event-registration';
import { provenanceOf } from './pack-apply-plan';
import { parseLabellers } from './pack-target';
import type { PlainExit, RefusingPath } from '../utils/exit-codes';
import { type CommandRefused, refused } from '../utils/print-refusal';

/** The flags of the event commands. `config` and `from` are absolute. */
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

async function readDocument(file: string): Promise<Document> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`${file} cannot be read as JSON: ${(error as Error).message}`);
  }
  if (!isRecord(value)) throw new Error(`${file} does not hold a JSON object.`);
  return value;
}

/** The one source or binding file among `matches`; refuses, through its kind, none and several. */
function only<File extends { file: string }>(
  matches: readonly File[],
  none: string,
  refuse: { unknown(message: string): CommandRefused; several(message: string): CommandRefused }
): File {
  const [match, ...others] = matches;
  if (match === undefined) throw refuse.unknown(none);
  if (others.length > 0)
    throw refuse.several(
      `${matches.map(({ file }) => file).join(' and ')} both match. Name the source with --source, or delete the file you do not mean.`
    );
  return match;
}

function sourceFile(
  path: 'event source set' | 'event source remove',
  { sources }: EventFiles,
  id: string
): EventSourceFile {
  return only(
    sources.filter(({ value }) => eventFileIds(value).sourceInstanceId === id),
    `No event source '${id}' is configured. Configured: ${sourceIds(sources)}.`,
    {
      unknown: message => refused(path, { code: 'unknown_source', message }),
      several: message => refused(path, { code: 'source_ambiguous', message }),
    }
  );
}

function bindingFile(
  path: 'event set' | 'event remove',
  files: EventFiles,
  id: string,
  source?: string
): EventBindingFile {
  return only(
    bindingFiles(files, id, source),
    `No event binding '${id}'${source === undefined ? '' : ` of source '${source}'`} is registered. \`archon event list\` shows them.`,
    {
      unknown: message => refused(path, { code: 'unknown_binding', message }),
      several: message => refused(path, { code: 'binding_ambiguous', message }),
    }
  );
}

/** Refuses when `source`, or one of `bindings` with it, does not load. */
async function assertLoads(
  path: Extract<RefusingPath, `event ${string}add` | `event ${string}set`>,
  source: EventSourceEntry,
  bindings: readonly ConfiguredBinding[]
): Promise<void> {
  const problem = await loadProblem(source, bindings);
  if (problem !== undefined)
    throw refused(path, { code: 'source_refused', message: `Nothing was changed: ${problem}` });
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
  }: Document = isRecord(held) ? held : {};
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

/**
 * Checks a binding's document with its source's plugin and writes it. The default source is
 * added with it when it is named and the install does not have it, as `pack bindings --apply`
 * adds it; returns whether it was.
 */
async function writeBinding(
  path: 'event add' | 'event set',
  files: EventFiles,
  file: string,
  document: Document
): Promise<boolean> {
  const { sourceInstanceId, binding, settings } = parsed(eventBindingFileSchema, document, file);
  const source = plannedSource(files, sourceInstanceId, defaultGithubSource);
  if ('refused' in source) {
    const message = `Nothing was changed: ${source.refused}`;
    throw source.why === 'unreadable'
      ? new Error(message)
      : refused(path, { code: source.why, message });
  }
  await assertLoads(path, source.entry, [{ binding, ...(settings && { settings }) }]);
  if (source.created) await placeEventFile(files.directory, source.file, source.entry);
  await placeEventFile(files.directory, file, document);
  return source.created;
}

/**
 * The source a binding is added to: the one named, the one it is already with, the one with its
 * pack's other bindings for the repository, or the only one.
 */
function sourceFor(files: EventFiles, given: Document, id: string, named?: string): string {
  const held = (bindings: EventFiles['bindings']): HeldBinding[] =>
    bindings.map(({ value }) => ({
      sourceInstanceId: eventFileIds(value).sourceInstanceId,
      pack: provenanceOf(value),
    }));
  const settled =
    named ??
    oneSource(held(bindingFiles(files, id))) ??
    packSource(held(files.bindings), provenanceOf(given));
  if (settled !== undefined) return settled;
  const [source, ...more] = files.sources;
  const only = source && eventFileIds(source.value).sourceInstanceId;
  if (only !== undefined && more.length === 0) return only;
  throw refused(
    'event add',
    files.sources.length === 0
      ? {
          code: 'no_source',
          message:
            'No event source is configured, so the binding has nowhere to go. Add one first: archon event source add <file>',
        }
      : {
          code: 'source_ambiguous',
          message: `Several event sources are configured. Name one with --source: ${sourceIds(files.sources)}.`,
        }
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
  const unmoved = await unmovedFiles({});
  if (unmoved.length > 0)
    throw refused('event add', {
      code: 'not_moved',
      message: `Nothing was changed: this install still names ${unmoved.join(', ')}, which Archon no longer reads and which may hold this binding. Move it in first, so one event does not start work twice: ${EVENT_MOVE_COMMAND}. Then see what it brought before you add: archon event list`,
    });
  const files = await editableFiles();
  const sourceInstanceId = sourceFor(files, given, bindingId, options.source ?? owner);
  const [held] = bindingFiles(files, bindingId, sourceInstanceId);
  const chosen = isRecord(held?.value) ? held.value.settings : undefined;
  const settings = settingsOf(
    {
      ...(isRecord(chosen) ? chosen : {}),
      ...(isRecord(given.settings) ? given.settings : {}),
    },
    options
  );
  const file = held?.file ?? newEventFilePath(files, 'binding', { sourceInstanceId, bindingId });
  const sourceAdded = await writeBinding(
    'event add',
    files,
    file,
    registeredDocument(held?.value, given, sourceInstanceId, settings)
  );
  await recordByHand(path);
  return {
    result: {
      bindingId,
      source: sourceInstanceId,
      sourceAdded,
      file,
      replaced: held !== undefined,
    },
    text: `${sourceAdded ? `Added event source ${sourceInstanceId}. ` : ''}${held === undefined ? 'Added' : 'Replaced'} event binding ${bindingId} of source ${sourceInstanceId}: ${file}. ${NEXT_PASS}`,
  };
}

async function setBinding(id: string, options: EventOptions): Promise<EventOutcome> {
  const files = await editableFiles();
  const held = bindingFile('event set', files, id, options.source);
  const { labels, labellers, noLabel, noLabellers } = options;
  if (labels === undefined && labellers === undefined && !noLabel && !noLabellers)
    throw new Error(
      `Pass what to set: --label, --no-label, --labellers or --no-labellers.\n${USAGE}`
    );
  const { settings: before, ...document } = isRecord(held.value) ? held.value : {};
  const settings = settingsOf(before, options);
  await writeBinding('event set', files, held.file, { ...document, ...(settings && { settings }) });
  return {
    result: { bindingId: id, file: held.file, settings: settings ?? {} },
    text: `Set event binding ${id}: ${held.file}. ${NEXT_PASS}`,
  };
}

async function removeBinding(id: string, options: EventOptions): Promise<EventOutcome> {
  const { file } = bindingFile('event remove', await editableFiles(), id, options.source);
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
    throw refused('event source add', {
      code: 'source_exists',
      message: `Event source '${sourceInstanceId}' is already configured. Change it with archon event source set ${sourceInstanceId}, or edit its file.`,
    });
  await assertLoads('event source add', source, []);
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
  const held = sourceFile('event source set', files, id);
  const { observe: before, ...document } = isRecord(held.value) ? held.value : {};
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
    'event source set',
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
  const { file } = sourceFile('event source remove', files, id);
  const named = files.bindings.filter(({ value }) => eventFileIds(value).sourceInstanceId === id);
  if (named.length > 0)
    throw refused('event source remove', {
      code: 'source_in_use',
      message: `Event source '${id}' still has ${String(named.length)} binding(s): ${named.map(({ file, value }) => eventFileIds(value).bindingId ?? file).join(', ')}. Remove each first: archon event remove <binding-id> --source ${id}`,
    });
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
): Promise<PlainExit> {
  const { result, text } = await run(words, options);
  await writeStdout(
    options.json
      ? `${JSON.stringify({ ok: true, action: `event ${words[0] === 'source' ? words.slice(0, 2).join(' ') : (words[0] ?? '')}`, ...result })}\n`
      : `${text}\n`
  );
  return 0;
}
