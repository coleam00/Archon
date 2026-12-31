/**
 * `archon event move`: carries the hand-written sources file an install names into the owned
 * event files, and ends the install naming it. The only code that reads that file.
 *
 * Every step can be repeated: an id already owned is kept, so running the move again finishes
 * one that stopped partway. The owned files are written before anything stops naming the old
 * one, and it is renamed, so a second move cannot bring back a binding removed since.
 */
import { chmod, readFile, rename, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'dotenv';
import { z } from 'zod';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { problemsText } from '@archon/core/workflows/config-problems';
import {
  type EventFiles,
  eventSourceFileSchema,
  newEventFilePath,
  placeEventFile,
  readEventFiles,
} from '@archon/core/workflows/event-files';
import { createEventSet } from '@archon/core/workflows/event-set';
import { importSourceModule } from '@archon/core/workflows/load-source-plugin';
import { OLD_SOURCES_VARIABLE, oldSourcesUses } from '@archon/core/workflows/old-event-sources';
import { jsonValueSchema } from '@archon/workflows/output-ref';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { ConfiguredBinding, SplitSourceConfig } from '@archon/workflows/webhook-source-plugin';
import { getArchonHome } from '@archon/paths';
import { replaceFileAsync } from '@archon/paths/replace-file';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { refused } from '../utils/print-refusal';
import type { EventOutcome } from './event';
import { wakeJobSourcesUses } from './wake-observation';
import { dropWakeJobSources } from './wake-schedule';

/** The file as Archon read it before the owned files. */
const oldSourcesSchema = z
  .object({
    version: z.literal(1),
    sources: z.array(eventSourceFileSchema.omit({ version: true }).strict()),
  })
  .strict();
type OldSource = z.infer<typeof oldSourcesSchema>['sources'][number];

/** One owned file the move writes: its kind, its ids and its content. */
interface CarriedFile {
  kind: 'source' | 'binding';
  ids: { sourceInstanceId: string; bindingId?: string };
  document: Record<string, unknown>;
}

const nameOf = ({ kind, ids }: CarriedFile): string =>
  kind === 'source' ? `source ${ids.sourceInstanceId}` : `binding ${ids.bindingId ?? ''}`;

const missing = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  );

const movedPath = (path: string): string => `${path}.moved`;

/**
 * A source's config and bindings apart, through its module's `splitConfig`; or, from a module
 * without one or that cannot, its config whole and why.
 */
async function split(
  source: OldSource
): Promise<{ config: unknown; bindings: ConfiguredBinding[]; note?: string }> {
  const whole = (why: string) => ({
    config: source.config,
    bindings: [],
    note: `source ${source.sourceInstanceId} is carried with its config whole, because ${why}; its bindings stay inside its config, unlisted, until its plugin takes them from Archon`,
  });
  try {
    const module = (await importSourceModule(source.module, bundledSourcePlugins)) as {
      splitConfig?: unknown;
    };
    if (typeof module.splitConfig !== 'function')
      return whole(`${source.module} exports no splitConfig`);
    return (module.splitConfig as SplitSourceConfig)(source.config);
  } catch (error) {
    return whole(problemsText(error));
  }
}

async function carriedFiles(source: OldSource): Promise<{ files: CarriedFile[]; note?: string }> {
  const { sourceInstanceId } = source;
  const { config, bindings, note } = await split(source);
  return {
    files: [
      {
        kind: 'source',
        ids: { sourceInstanceId },
        document: { version: 1, ...source, config: jsonValueSchema.parse(config) },
      },
      ...bindings.map(
        ({ binding, settings }): CarriedFile => ({
          kind: 'binding',
          ids: { sourceInstanceId, bindingId: binding.bindingId },
          document: { version: 1, sourceInstanceId, ...(settings && { settings }), binding },
        })
      ),
    ],
    ...(note === undefined ? {} : { note }),
  };
}

async function readOldFile(path: string): Promise<OldSource[]> {
  try {
    return oldSourcesSchema.parse(JSON.parse(await readFile(path, 'utf8'))).sources;
  } catch (error) {
    throw new Error(`${path} cannot be moved: ${problemsText(error)}. Nothing was changed.`, {
      cause: error,
    });
  }
}

const heldAs = (files: EventFiles, { kind, ids }: CarriedFile) =>
  (kind === 'source' ? files.sources : files.bindings).find(
    ({ entry }) =>
      entry?.sourceInstanceId === ids.sourceInstanceId &&
      (kind === 'source' || ('binding' in entry && entry.binding.bindingId === ids.bindingId))
  );

/**
 * Takes the variable's line out of the home's `.env`, only when what is left parses the same
 * but for that key; otherwise says what to remove. Undefined when the file does not name it.
 */
async function dropEnvLine(file: string, moved: ReadonlySet<string>, dryRun: boolean) {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const { [OLD_SOURCES_VARIABLE]: named, ...others } = parse(text);
  if (named === undefined || (named.trim() !== '' && !moved.has(resolve(named.trim()))))
    return undefined;
  const lines = text.split('\n');
  const at = lines.flatMap((line, index) =>
    Object.keys(parse(line)).includes(OLD_SOURCES_VARIABLE) ? [index] : []
  );
  const left = lines.filter((_, index) => !at.includes(index)).join('\n');
  if (!Bun.deepEquals(parse(left), others))
    return { dropped: false, line: at.map(index => index + 1).join(', ') };
  if (!dryRun) {
    const { mode } = await stat(file);
    await replaceFileAsync(file, left, { permissions: 'owner-only' });
    await chmod(file, mode & 0o777);
  }
  return { dropped: true, line: '' };
}

/** The files the install names, by `--from`, its environment, its wake job and its watcher. */
async function namedFiles(
  from: string | undefined,
  schedules: NativeScheduleOptions
): Promise<string[]> {
  if (from !== undefined) return [resolve(from)];
  const uses = [...(await oldSourcesUses()), ...(await wakeJobSourcesUses(schedules))];
  return [...new Set(uses.map(({ path }) => resolve(path)))];
}

async function presentFiles(named: readonly string[]): Promise<string[]> {
  const present: string[] = [];
  for (const path of named) if (!(await missing(path))) present.push(path);
  return present;
}

/**
 * The old files the install names that are still there. Their bindings are not among the owned
 * ones yet, so nothing may add a binding until they are moved: the move would add it again.
 */
export const unmovedFiles = async (schedules: NativeScheduleOptions): Promise<string[]> =>
  presentFiles(await namedFiles(undefined, schedules));

/** The named files that are still there, refusing one that is neither there nor moved before. */
async function filesToMove(named: readonly string[]): Promise<string[]> {
  const present = await presentFiles(named);
  for (const path of named)
    if (!present.includes(path) && (await missing(movedPath(path))))
      throw new Error(
        `${path} is named, but it is not there. Restore it, name the right file with --from, or remove what names it: ${OLD_SOURCES_VARIABLE}, or --sources in the wake job.`
      );
  return present;
}

/** Every owned file the old ones become, each once, read and compared before anything is written. */
async function readCarried(
  paths: readonly string[]
): Promise<{ carried: CarriedFile[]; notes: string[] }> {
  const carried = new Map<string, CarriedFile & { from: string }>();
  const notes: string[] = [];
  for (const path of paths)
    for (const source of await readOldFile(path)) {
      const { files, note } = await carriedFiles(source);
      if (note !== undefined) notes.push(note);
      for (const file of files) {
        const key = JSON.stringify([file.kind, file.ids.sourceInstanceId, file.ids.bindingId]);
        const other = carried.get(key);
        if (other !== undefined && !Bun.deepEquals(other.document, file.document))
          throw refused('event move', {
            code: 'files_differ',
            message: `${other.from} and ${path} both hold ${nameOf(file)}, and differ. Nothing was changed; name the one to move with --from.`,
          });
        carried.set(key, other ?? { ...file, from: path });
      }
    }
  return { carried: [...carried.values()], notes };
}

/** Writes each carried file whose ids are not owned yet, or with `dryRun` says which it would. */
async function writeCarried(carried: readonly CarriedFile[], dryRun: boolean) {
  const [added, kept, notes]: [string[], string[], string[]] = [[], [], []];
  for (const file of carried) {
    const files = await readEventFiles();
    const held = heldAs(files, file);
    if (held === undefined) {
      added.push(nameOf(file));
      if (dryRun) continue;
      const path = newEventFilePath(files, file.kind, file.ids);
      await placeEventFile(files.directory, path, file.document);
      continue;
    }
    kept.push(nameOf(file));
    if (!Bun.deepEquals(held.value, file.document))
      notes.push(
        `${nameOf(file)} is already owned and differs from the old file's; ${held.file} is kept`
      );
  }
  return { added, kept, notes };
}

/** Renames a moved file, beside an earlier one of that name when it was moved before. */
async function retire(path: string): Promise<void> {
  const target = (await missing(movedPath(path)))
    ? movedPath(path)
    : `${path}.${String(Date.now())}.moved`;
  await rename(path, target);
}

export async function moveEventSources(
  { from, dryRun }: { from?: string; dryRun: boolean },
  schedules: NativeScheduleOptions = {}
): Promise<EventOutcome> {
  const named = await namedFiles(from, schedules);
  if (named.length === 0)
    return {
      result: { moved: [], dryRun },
      text: 'This install names no old sources file, so there is nothing to move. Pass one with --from <file>.',
    };

  const present = await filesToMove(named);
  const { carried, notes } = await readCarried(present);
  const written = await writeCarried(carried, dryRun);
  notes.push(...written.notes);
  if (!dryRun) for (const path of present) await retire(path);

  const moved = new Set(named);
  const wakeJob = await dropWakeJobSources(path => moved.has(resolve(path)), { dryRun, schedules });
  const envFile = join(getArchonHome(), '.env');
  const env = await dropEnvLine(envFile, moved, dryRun);
  const faults = dryRun
    ? []
    : (await createEventSet({ host: 'read', bundled: bundledSourcePlugins }).refresh()).faults;
  const remains = [
    ...(env?.dropped === false
      ? [`Remove ${OLD_SOURCES_VARIABLE} from ${envFile} by hand (line ${env.line}).`]
      : []),
    `Unset ${OLD_SOURCES_VARIABLE} wherever else it is set, such as a shell profile or a service definition.`,
    'Restart archon serve and any watch that started before this Archon was installed: an older one still runs the set it loaded.',
  ];
  const { added, kept } = written;
  const did = {
    ...{ dryRun, moved: present, added, kept, notes, faults, wakeJob, remains },
    envFile: env?.dropped === true ? envFile : null,
  };
  return { result: did, text: moveText(did, named) };
}

function moveText(
  did: {
    dryRun: boolean;
    moved: readonly string[];
    added: readonly string[];
    kept: readonly string[];
    notes: readonly string[];
    faults: readonly TriggerFileReport[];
    wakeJob: boolean;
    envFile: string | null;
    remains: readonly string[];
  },
  named: readonly string[]
): string {
  const { dryRun, moved, added, kept, notes, faults, wakeJob, envFile, remains } = did;
  const say = (now: string, planned: string): string => (dryRun ? planned : now);
  return [
    moved.length === 0
      ? `${named.join(', ')} was moved before; finishing what is left.`
      : `${say('Moved', 'Would move')} ${moved.join(', ')}: ${String(added.length)} added, ${String(kept.length)} already owned.`,
    ...added.map(name => `  add ${name}`),
    ...notes.map(note => `  note: ${note}`),
    ...faults.flatMap(({ reason, fix }) => [`  does not load: ${reason}`, `    fix: ${fix}`]),
    ...(wakeJob ? [`${say('Rewrote', 'Would rewrite')} the wake job without --sources.`] : []),
    ...(envFile === null
      ? []
      : [`${say('Removed', 'Would remove')} ${OLD_SOURCES_VARIABLE} from ${envFile}.`]),
    'What is left for you:',
    ...remains.map(line => `  ${line}`),
    'Then check it: archon trigger check',
  ].join('\n');
}
