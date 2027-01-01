/**
 * The event sources and bindings a process runs, kept in step with the owned files
 * (`event-files.ts`). `refresh` reads the files and, when they changed, builds a new set and
 * swaps it whole: a reader keeps the set it began with, and nothing restarts.
 *
 * A file that stops loading keeps its last good version running, held in memory by file. At a
 * fresh start there is none, so that file is left out and the others still run. A file that is
 * gone is a removal, not a fault. When a source and a binding do not fit each other, the fault
 * is the one's whose change brought it.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '@archon/paths';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { DescribedBinding } from '@archon/workflows/webhook-source-plugin';
import { problemsText } from './config-problems';
import {
  type EventBindingEntry,
  type EventBindingFile,
  type EventFile,
  type EventFileFault,
  eventFileFault,
  type EventFiles,
  type EventSourceEntry,
  type EventSourceFile,
  getEventsPath,
  readEventFiles,
  type RestedOnFile,
} from './event-files';
import {
  type BundledSourcePlugins,
  type LoadedPlugin,
  loadSourcePlugin,
  pluginSourceDigest,
  type RefusedBinding,
} from './load-source-plugin';

const log = createLogger('webhook-sources');

/** A binding of a loaded source, and what its plugin says of it, when it says anything. */
export interface LoadedBinding {
  file: string;
  entry: EventBindingEntry;
  description: DescribedBinding | undefined;
}

/** A source as this process runs it. */
export interface LoadedSource extends LoadedPlugin {
  sourceInstanceId: string;
  /** How often it is polled; undefined for one that does not observe. */
  everySeconds: number | undefined;
  /** Of its file and its bindings', so an observer sees that what it runs has changed. */
  version: string;
  bindings: readonly LoadedBinding[];
}

/**
 * What a process does with one file: runs it, runs its last good version, runs neither, or
 * leaves it to the hosts that need it (`unused`, for a wake and a source it does not observe).
 */
export type EventFileState = 'loaded' | 'last_good' | 'not_loaded' | 'unused';

/** One owned file as this process last read it. `seen` is its digest, whether or not it loaded. */
export interface SeenEventFile extends Partial<EventFileFault> {
  file: string;
  seen: string;
  state: EventFileState;
}

/** The set a process runs. It never changes: `refresh` makes another. */
export interface EventSetSnapshot {
  sources: readonly LoadedSource[];
  files: readonly SeenEventFile[];
  /** Every fault of the files and of what loading them found. */
  faults: readonly TriggerFileReport[];
}

export interface EventSet {
  readonly current: EventSetSnapshot;
  /** Read the files again and take what changed. A file's fault is reported, never thrown. */
  refresh(): Promise<EventSetSnapshot>;
}

/**
 * What a process loads the set for: `server` takes deliveries, so it needs every source with
 * its receiving secret; `wake` runs only the sources that observe, and needs their secrets when
 * it has a webhook address (`rings`); `read` runs nothing, and
 * says what each source is. All three load every source, so they judge a file the same way: a
 * wake that skipped one by its `observe` would miss that taking it out is the fault.
 */
export type EventSetHost = 'server' | 'wake' | 'read';

/** A file's version chosen to run: the one in the file now, or its last good one. */
interface Chosen<Entry> {
  file: string;
  entry: Entry;
  from: 'new' | 'good';
}
interface ChosenSource extends Chosen<EventSourceEntry> {
  bindings: Chosen<EventBindingEntry>[];
}

/** A version its source or its plugin refuses, and why. */
interface Refusal {
  version: Chosen<unknown>;
  reason: string;
  restsOn?: RestedOnFile[];
}

const versionOf = ({ entry, bindings }: ChosenSource): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        entry,
        // Where a binding came from changes nothing it does.
        bindings.map(({ entry: { pack: _pack, ...binding } }) => binding),
      ])
    )
    .digest('hex');

const bindingProblemsText = (problems: RefusedBinding['problems']): string =>
  problems.map(({ path, message }) => `${path}: ${message}`).join('; ');

/** A refused binding, by name and why. */
export const refusalText = ({ bindingId, problems }: RefusedBinding): string =>
  `event binding '${bindingId}': ${bindingProblemsText(problems)}`;

/** The chosen version of each file, one per id: a new one before another file's last good one. */
function chooseVersions<Entry>(
  files: readonly { file: string; entry?: Entry }[],
  good: ReadonlyMap<string, Entry>,
  refusals: { faults: ReadonlyMap<string, unknown>; exhausted: ReadonlySet<string> },
  identity: (entry: Entry) => string
): Chosen<Entry>[] {
  const chosen = files.flatMap(({ file, entry }): Chosen<Entry>[] => {
    if (entry !== undefined && !refusals.faults.has(file)) return [{ file, entry, from: 'new' }];
    const last = refusals.exhausted.has(file) ? undefined : good.get(file);
    return last === undefined ? [] : [{ file, entry: last, from: 'good' }];
  });
  const byId = new Map<string, Chosen<Entry>>();
  for (const from of ['new', 'good'] as const)
    for (const version of chosen) {
      const id = identity(version.entry);
      if (version.from === from && !byId.has(id)) byId.set(id, version);
    }
  return chosen.filter(version => byId.get(identity(version.entry)) === version);
}

export function createEventSet(options: {
  host: EventSetHost;
  bundled: BundledSourcePlugins;
  directory?: string;
  /** Set for a wake whose webhook address takes deliveries for the sources that observe. */
  rings?: boolean;
}): EventSet {
  const { host, bundled, rings = false } = options;
  const goodSources = new Map<string, EventSourceEntry>();
  const goodBindings = new Map<string, EventBindingEntry>();
  let current: EventSetSnapshot = { sources: [], files: [], faults: [] };
  // What the last build read. A source whose plugin did not load is tried again on every
  // refresh, since what it lacked, such as its module's file, need not be in these files.
  let built: { key: string; retry: boolean } | undefined;
  let turn: Promise<unknown> = Promise.resolve();

  /** The source with these bindings, reusing the plugin that already runs exactly them. */
  const load = async (source: ChosenSource): Promise<LoadedSource> => {
    const version = versionOf(source);
    const running = current.sources.find(entry => entry.version === version);
    const loaded: LoadedPlugin =
      running ??
      (await loadSourcePlugin(
        source.entry,
        source.bindings.map(({ entry: { binding, settings } }) => ({
          binding,
          ...(settings && { settings }),
        })),
        {
          bundled,
          observingOnly: host !== 'server' && !(rings && source.entry.observe !== undefined),
        }
      ));
    return {
      ...loaded,
      sourceInstanceId: source.entry.sourceInstanceId,
      everySeconds: source.entry.observe?.everySeconds,
      version,
      bindings: source.bindings.map(({ file, entry }) => ({
        file,
        entry,
        description: loaded.descriptions.find(
          ({ bindingId }) => bindingId === entry.binding.bindingId
        ),
      })),
    };
  };

  /** The source loaded, unless it cannot, with each version it or its plugin refuses and why. */
  const tryLoad = async (
    source: ChosenSource
  ): Promise<{ loaded?: LoadedSource; refusals: Refusal[] }> => {
    try {
      const loaded = await load(source);
      // Its bindings ran while it observed, so its own change is what they cannot run with.
      const dropped = loaded.refused.filter(({ needsObserve }) => needsObserve);
      if (
        dropped.length > 0 &&
        source.from === 'new' &&
        goodSources.get(source.file)?.observe !== undefined
      )
        return {
          loaded,
          refusals: [
            {
              version: source,
              reason: `observe: is missing. ${dropped.map(refusalText).join('; ')}`,
            },
          ],
        };
      // A last good source is not what its file holds, so its digest would match nothing there.
      const madeFrom =
        source.from === 'new'
          ? [{ file: source.file, seen: pluginSourceDigest(source.entry) }]
          : undefined;
      return {
        loaded,
        refusals: loaded.refused.flatMap(({ bindingId, problems, needsObserve }) =>
          source.bindings
            .filter(({ entry }) => entry.binding.bindingId === bindingId)
            .map(version => ({
              version,
              reason: bindingProblemsText(problems),
              restsOn: needsObserve ? undefined : madeFrom,
            }))
        ),
      };
    } catch (error) {
      return { refusals: [{ version: source, reason: problemsText(error) }] };
    }
  };

  const build = async (files: EventFiles): Promise<{ next: EventSetSnapshot; retry: boolean }> => {
    const all: EventFile[] = [...files.sources, ...files.bindings];
    const byPath = new Map(all.map(file => [file.file, file]));
    const faults = new Map<string, EventFileFault>(
      all.flatMap(({ file, fault, faultRestsOn }) =>
        fault ? [[file, { fault, faultRestsOn }]] : []
      )
    );
    const exhausted = new Set<string>();
    let retry = false;
    // A version that is refused gives way to the file's last good one, and that one to none,
    // so each file is refused at most twice and the loop ends.
    const refuse = ({ version: { file, from }, reason, restsOn }: Refusal): void => {
      const read = byPath.get(file);
      if (from === 'good') exhausted.add(file);
      else if (read !== undefined)
        faults.set(file, { fault: eventFileFault(read, reason), faultRestsOn: restsOn });
    };
    for (;;) {
      const refusals = { faults, exhausted };
      const bindings = chooseVersions(files.bindings, goodBindings, refusals, entry =>
        JSON.stringify([entry.sourceInstanceId, entry.binding.bindingId])
      );
      const chosen = chooseVersions(
        files.sources,
        goodSources,
        refusals,
        entry => entry.sourceInstanceId
      ).map(source => ({
        ...source,
        bindings: bindings.filter(
          ({ entry }) => entry.sourceInstanceId === source.entry.sourceInstanceId
        ),
      }));
      const tried = [];
      for (const source of chosen) tried.push(await tryLoad(source));
      if (tried.some(({ loaded }) => loaded === undefined)) retry = true;
      const refused = tried.flatMap(({ refusals }) => refusals);
      for (const refusal of refused) refuse(refusal);
      if (refused.length > 0) continue;
      const sources = tried.flatMap(({ loaded }) =>
        loaded === undefined || (host === 'wake' && loaded.everySeconds === undefined)
          ? []
          : [loaded]
      );
      keepGood(files.sources, chosen, goodSources);
      keepGood(files.bindings, bindings, goodBindings);
      return {
        next: { sources, ...seenFiles(files, chosen, faults, sources) },
        retry,
      };
    }
  };

  const run = async (): Promise<EventSetSnapshot> => {
    const files = await readEventFiles(options.directory ?? getEventsPath());
    const key = JSON.stringify([
      files.unlisted,
      [...files.sources, ...files.bindings].map(({ file, digest }) => [file, digest]),
    ]);
    if (built?.key === key && !built.retry) return current;
    // What an unlisted directory holds is unknown, so the whole set keeps running.
    const { next, retry } =
      files.unlisted.length > 0
        ? { next: { ...current, faults: files.unlisted }, retry: true }
        : await build(files);
    // Once per fault, by a process that runs the set; a read reports the faults it returns.
    const known = new Set(current.faults.map(({ reason }) => reason));
    for (const fault of host === 'read' ? [] : next.faults)
      if (!known.has(fault.reason)) log.error(fault, 'webhook_source_load_failed');
    current = next;
    built = { key, retry };
    return current;
  };

  return {
    get current() {
      return current;
    },
    refresh() {
      const next = turn.then(run);
      turn = next.catch(() => undefined);
      return next;
    },
  };
}

/** Remembers every chosen new version as its file's last good one, and forgets files that are gone. */
function keepGood<Entry>(
  files: readonly { file: string }[],
  chosen: readonly Chosen<Entry>[],
  good: Map<string, Entry>
): void {
  const present = new Set(files.map(({ file }) => file));
  for (const file of [...good.keys()]) if (!present.has(file)) good.delete(file);
  for (const { file, entry, from } of chosen) if (from === 'new') good.set(file, entry);
}

/** What the built set does with each file, and every fault. */
function seenFiles(
  { sources, bindings }: { sources: EventSourceFile[]; bindings: EventBindingFile[] },
  chosen: readonly ChosenSource[],
  faults: ReadonlyMap<string, EventFileFault>,
  running: readonly LoadedSource[]
): Pick<EventSetSnapshot, 'files' | 'faults'> {
  const runs = new Set(running.map(({ sourceInstanceId }) => sourceInstanceId));
  const states = new Map<string, EventFileState>();
  for (const source of chosen)
    for (const { file, from } of [source, ...source.bindings])
      states.set(
        file,
        !runs.has(source.entry.sourceInstanceId)
          ? 'unused'
          : from === 'new'
            ? 'loaded'
            : 'last_good'
      );
  return {
    files: [...sources, ...bindings].map(({ file, digest }) => ({
      file,
      seen: digest,
      state: states.get(file) ?? 'not_loaded',
      ...faults.get(file),
    })),
    faults: [...faults.values()].map(({ fault }) => fault),
  };
}
