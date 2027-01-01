/**
 * What registering an event binding takes, for the commands that change the owned event files
 * (`event`) and for `pack bindings --apply` (`pack-apply-events`): finding the files, choosing
 * the source, keeping the user's settings, and checking the result with the source's plugin.
 */
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { problemsText } from '@archon/core/workflows/config-problems';
import {
  type EventBindingFile,
  type EventFiles,
  eventFileIds,
  type EventSourceEntry,
  type EventSourceFile,
  newEventFilePath,
  readEventFiles,
} from '@archon/core/workflows/event-files';
import { refusalText } from '@archon/core/workflows/event-set';
import { loadSourcePlugin } from '@archon/core/workflows/load-source-plugin';
import type { TriggerProvenance } from '@archon/workflows/schemas/trigger-provenance';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { isRecord } from '@archon/paths/record';

export type Document = Record<string, unknown>;

/** The files as they are, refusing to edit a set that cannot be listed. */
export async function editableFiles(): Promise<EventFiles> {
  const files = await readEventFiles();
  const [unlisted] = files.unlisted;
  if (unlisted !== undefined) throw new Error(`${unlisted.reason}. ${unlisted.fix}.`);
  return files;
}

export const sourceIds = (sources: readonly EventSourceFile[]): string =>
  sources.map(({ file, value }) => eventFileIds(value).sourceInstanceId ?? file).join(', ') ||
  'none';

export function bindingFiles(
  { bindings }: EventFiles,
  id: string,
  source?: string
): EventBindingFile[] {
  return bindings.filter(({ value }) => {
    const ids = eventFileIds(value);
    return ids.bindingId === id && (source === undefined || ids.sourceInstanceId === source);
  });
}

/** A registered binding, as the choice of a source for another one reads it. */
export interface HeldBinding {
  sourceInstanceId: string | undefined;
  pack: Pick<TriggerProvenance, 'key' | 'repository'> | undefined;
}

/** The one source all of `held` are with; undefined for none, or for several. */
export function oneSource(held: readonly HeldBinding[]): string | undefined {
  const [source, ...others] = new Set(
    held.flatMap(({ sourceInstanceId }) => sourceInstanceId ?? [])
  );
  return others.length === 0 ? source : undefined;
}

/** The one source that has the pack's other bindings for the repository. */
export function packSource(
  held: readonly HeldBinding[],
  pack: HeldBinding['pack']
): string | undefined {
  return oneSource(
    held.filter(
      other =>
        pack !== undefined &&
        other.pack?.key === pack.key &&
        other.pack.repository === pack.repository
    )
  );
}

/** The source a binding is written to; `created` when it is added with the binding. */
export interface PlannedSource {
  entry: EventSourceEntry;
  file: string;
  created: boolean;
}

/** Why a source cannot be used, and which case that is. */
export interface UnusableSource {
  refused: string;
  why: 'unknown_source' | 'source_ambiguous' | 'unreadable';
}

/** The source `id` names, the default one to add, or why it cannot be used. */
export function plannedSource(
  files: EventFiles,
  id: string,
  defaultSource: EventSourceEntry
): PlannedSource | UnusableSource {
  const [source, ...others] = files.sources.filter(
    ({ value }) => eventFileIds(value).sourceInstanceId === id
  );
  if (source === undefined)
    return id === defaultSource.sourceInstanceId
      ? {
          entry: defaultSource,
          file: newEventFilePath(files, 'source', { sourceInstanceId: id }),
          created: true,
        }
      : {
          refused: `No event source '${id}' is configured. Configured: ${sourceIds(files.sources)}.`,
          why: 'unknown_source',
        };
  if (source.entry === undefined || others.length > 0)
    return {
      refused: `${source.fault?.reason ?? source.file}. ${source.fault?.fix ?? ''}.`,
      why: others.length > 0 ? 'source_ambiguous' : 'unreadable',
    };
  return { entry: source.entry, file: source.file, created: false };
}

/**
 * An owned binding file's document: the generated part and provenance of `generated`, the
 * settings given, and every other key `held`, the file it takes the place of, has at its top.
 */
export function registeredDocument(
  held: unknown,
  generated: Document,
  sourceInstanceId: string,
  settings: Document | undefined
): Document {
  const { pack: _pack, settings: _held, ...rest } = isRecord(held) ? held : {};
  const { settings: _generated, ...part } = generated;
  return { ...rest, ...part, version: 1, sourceInstanceId, ...(settings && { settings }) };
}

/** Why `source` with `bindings`, or one of them, does not load; undefined when all do. */
export async function loadProblem(
  source: EventSourceEntry,
  bindings: readonly ConfiguredBinding[]
): Promise<string | undefined> {
  try {
    const { refused } = await loadSourcePlugin(source, bindings, {
      bundled: bundledSourcePlugins,
      observingOnly: true,
    });
    return refused.length === 0 ? undefined : refused.map(refusalText).join('. ');
  } catch (error) {
    return `event source '${source.sourceInstanceId}': ${problemsText(error)}`;
  }
}
