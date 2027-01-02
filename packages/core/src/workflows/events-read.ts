/**
 * The one read of an install's events, behind `archon event list`, its API route and
 * `archon trigger check`: every owned source and event binding by project, with the workflow
 * it starts, how it is served, when it was last read and what is wrong with it; the clock rules with
 * their next and last time; the attention rules with their last start and how many open entries wait
 * (`waiting`); the fire-only trigger files with the command that starts each; and the watchers that
 * run them. It loads each source's plugin to ask what its bindings are, and starts and records
 * nothing.
 */
import { z } from 'zod';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import {
  triggerFileReportSchema,
  type TriggerFileReport,
} from '@archon/workflows/schemas/run-metadata';
import { triggerProvenanceSchema } from '@archon/workflows/schemas/trigger-provenance';
import { readRecordedStart, recordedStart } from '@archon/workflows/recorded-starts';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import type { IWorkflowStore } from '@archon/workflows/store';
import { shellWord } from '@archon/paths/shell-word';
import {
  eventBindingSettingsSchema,
  type DescribedBinding,
} from '@archon/workflows/webhook-source-plugin';
import {
  registeredProjectForPath,
  type resolveCodebaseForPath,
} from '../services/codebase-checkout-resolver';
import { bindingRefusal, knownUserIn } from './binding-acceptance';
import {
  type EventBindingFile,
  eventFileFault,
  eventFileFaults,
  eventFileIds,
  type EventFiles,
  eventStartOf,
  readEventFiles,
} from './event-files';
import {
  createEventSet,
  type EventFileState,
  type EventSetSnapshot,
  type LoadedSource,
} from './event-set';
import {
  eventFileDifferences,
  eventWatcherName,
  eventWatcherStanding,
  latestBindingReads,
  readEventWatchers,
  type RecordedEventWatcher,
  webhookAddressSchema,
} from './event-watchers';
import { type ClockRule, type ClockStanding, clockRules } from './clock-rules';
import { type BundledSourcePlugins, pluginSourceDigest } from './load-source-plugin';
import { oldSourcesNotices, oldSourcesUses, type OldSourcesUse } from './old-event-sources';
import { deliveryReceiptId } from './seen-markers';
import {
  type AttentionBinding,
  getTriggersPath,
  readFireOnlyBindings,
  readWatchedBindings,
} from './trigger-files';
import { readWakeLastPass, wakerPassPath } from './wake-last-pass';

const repoSchema = z.object({ host: z.string(), path: z.string() });

export const listedEventBindingSchema = z.object({
  sourceInstanceId: z.string(),
  bindingId: z.string(),
  file: z.string(),
  /** What its plugin says it is; all null when its files do not load or it is not described. */
  described: z.boolean(),
  event: z.string().nullable(),
  repo: repoSchema.nullable(),
  workflow: z.string().nullable(),
  cwd: z.string().nullable(),
  /**
   * The labels a read starts it on, each with the logins that alone may add it: null for
   * anyone, empty when its limits admit nobody. As the plugin applies the pack's part and the
   * user's choice together. Empty for a binding no label read serves.
   */
  labels: z.array(z.object({ label: z.string(), labellers: z.array(z.string()).nullable() })),
  /** The user's own choices, kept apart from the part a pack generates. */
  settings: eventBindingSettingsSchema,
  pack: triggerProvenanceSchema.nullable(),
  /** Whether a watcher's reads start it, and how often its source is polled. */
  observed: z.boolean().nullable(),
  everySeconds: z.number().nullable(),
  /** Whether a signed delivery starts it by itself: only one to `archon serve` does. */
  delivered: z.boolean().nullable(),
  /**
   * Which of its events reach it through a watcher's webhook address, which only makes a read
   * happen at once: `some` when a read covers part of them and the rest are `delivered`, `none`
   * when no read covers any, and `refused` when a read does but its source takes no deliveries
   * there. Null when no running watcher has such an address, or the binding is not described.
   */
  addressTakes: z.enum(['all', 'some', 'none', 'refused']).nullable(),
  /** What the address does not take of it, and why, as a sentence; null when nothing is to say. */
  addressNote: z.string().nullable(),
  /** The running watchers that still run the version they loaded, when its files do not load. */
  keptBy: z.array(z.string()),
  /** Why no read serves it, why nothing starts it, or that an earlier version still runs. */
  reason: z.string().nullable(),
  lastRead: z.string().nullable(),
  lastFailure: z.object({ at: z.string(), error: z.string() }).nullable(),
  /** Why its file does not load, or, when it does, why this install refuses every start of it. */
  fault: triggerFileReportSchema.nullable(),
});
export type ListedEventBinding = z.infer<typeof listedEventBindingSchema>;

const fireBindingSchema = z.object({
  bindingId: z.string(),
  file: z.string(),
  workflow: z.string(),
  cwd: z.string(),
  pack: triggerProvenanceSchema.nullable(),
  /** The command that starts it. */
  command: z.string(),
});

const listedClockRuleSchema = z.object({
  bindingId: z.string(),
  file: z.string(),
  workflow: z.string(),
  cwd: z.string(),
  pack: triggerProvenanceSchema.nullable(),
  /** The zone the rule's times are in; both times below are on its clock, with their offset. */
  timeZone: z.string(),
  next: z.string(),
  last: z.object({
    scheduledFor: z.string(),
    /**
     * `recorded`: its start is recorded, whatever became of it. `before_rule`: the file was added or
     * changed after it, so it starts nothing. `owed`: it has no start yet; a watcher records it.
     */
    standing: z.enum(['recorded', 'before_rule', 'owed'] satisfies ClockStanding[]),
    /** When its start was recorded, its id and its receipt; null when no pass recorded it. */
    recordedAt: z.string().nullable(),
    startId: startIdSchema,
    receiptId: z.string().nullable(),
  }),
});
export type ListedClockRule = z.infer<typeof listedClockRuleSchema>;

const listedAttentionRuleSchema = z.object({
  bindingId: z.string(),
  file: z.string(),
  workflow: z.string(),
  cwd: z.string(),
  pack: triggerProvenanceSchema.nullable(),
  /** The shortest time between two starts of the rule. */
  minIntervalSeconds: z.number(),
  /** The rule's latest start: when it was recorded, its id and its receipt; null before its first. */
  last: z
    .object({ recordedAt: z.string(), startId: startIdSchema, receiptId: z.string() })
    .nullable(),
  /** How many open entries wait, not counting any the last start was told of, as the last look left them. */
  waiting: z.number(),
});
export type ListedAttentionRule = z.infer<typeof listedAttentionRuleSchema>;

export const eventsReadSchema = z.object({
  directory: z.string(),
  sources: z.array(
    z.object({
      sourceInstanceId: z.string(),
      file: z.string(),
      module: z.string(),
      everySeconds: z.number().nullable(),
      loaded: z.boolean(),
    })
  ),
  /**
   * The bindings by the project their runs launch in. `project` is null for those whose
   * checkout is not registered, and for those whose `cwd` is null: nothing says which project
   * they serve, because they do not load or are not described.
   */
  projects: z.array(
    z.object({
      project: z.object({ id: z.string(), name: z.string() }).nullable(),
      events: z.array(listedEventBindingSchema),
      /** The trigger files with `clock` that read; one that does not is in attention. */
      clocks: z.array(listedClockRuleSchema),
      /** The trigger files with `attention` that read; one that does not is in attention. */
      attention: z.array(listedAttentionRuleSchema),
      fires: z.array(fireBindingSchema),
    })
  ),
  watchers: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      standing: z.enum(['running', 'ended', 'unconfirmed']),
      at: z.string(),
      record: z.string(),
      /** How the files it last read differ from the ones there now. */
      differences: z.array(z.string()),
      /** Where it takes signed deliveries, or why it does not; null for one without an address. */
      webhookAddress: webhookAddressSchema.nullable(),
    })
  ),
  /**
   * The files that do not load as they are, and the bindings whose every start is refused, each
   * with its fix; the others are unaffected.
   */
  faults: z.array(triggerFileReportSchema),
  /** What still names the hand-written sources file, which nothing reads. */
  oldSources: z.array(triggerFileReportSchema),
  /** Running wakers that keep no event record: they run an older Archon. */
  olderWakers: z.array(z.object({ pid: z.number(), at: z.string() })),
  unknownKeys: z.array(z.object({ file: z.string(), keys: z.array(z.string()) })),
});
export type EventsRead = z.infer<typeof eventsReadSchema>;

export interface EventsReadDeps {
  /** What an `archon:` module names on this host. */
  bundled: BundledSourcePlugins;
  codebases: Parameters<typeof resolveCodebaseForPath>[1];
  /** Where the starts of clock and attention rules are looked up. */
  store: Pick<
    IWorkflowStore,
    'hasStartReceiptForDelivery' | 'getStartReceipt' | 'readAttentionRule'
  >;
  /** Where the bindings' run-as users are looked up. */
  users: Parameters<typeof knownUserIn>[0];
}

const distinct = (reports: readonly TriggerFileReport[]): TriggerFileReport[] => [
  ...new Map(
    reports.map(report => [JSON.stringify([report.file, report.reason]), report])
  ).values(),
];

/**
 * The faults watchers recorded that still hold: from a watcher that runs, or from the last
 * one-shot wake, which has no other. A fault holds while its own file is the one the watcher
 * read and so is every other file it rests on. Where the record does not name those, a
 * binding's fault can lie in how it fits its source, so it rests on its source's whole file.
 */
function recordedFaults(
  watchers: readonly RecordedEventWatcher[],
  files: EventFiles
): TriggerFileReport[] {
  const now = new Map(
    [...files.sources, ...files.bindings].map(({ file, digest }) => [file, digest])
  );
  const madeFrom = new Map(
    files.sources.flatMap(({ file, entry }) => (entry ? [[file, pluginSourceDigest(entry)]] : []))
  );
  const sourcesNaming = (id: string | undefined): string[] =>
    files.sources.flatMap(({ file, value }) =>
      eventFileIds(value).sourceInstanceId === id ? [file] : []
    );
  const sourcesOf = new Map(
    files.bindings.map(({ file, value }) => {
      const named = sourcesNaming(eventFileIds(value).sourceInstanceId);
      // A source file that does not read names no id, so it may be this binding's.
      return [file, named.length > 0 ? named : sourcesNaming(undefined)];
    })
  );
  return watchers.flatMap(({ watcher }) => {
    if (eventWatcherStanding(watcher) !== 'running' && watcher.kind !== 'once') return [];
    const read = new Map(watcher.files.map(({ file, seen }) => [file, seen]));
    const unchanged = (file: string): boolean => read.get(file) === now.get(file);
    return watcher.files.flatMap(({ file, fault, faultRestsOn }) => {
      if (fault === undefined || !unchanged(file)) return [];
      if (faultRestsOn !== undefined)
        return faultRestsOn.every(
          ({ file: other, seen }) => now.get(other) === seen || madeFrom.get(other) === seen
        )
          ? [fault]
          : [];
      // A source file's own fault needs no other file. A binding left with no source has a
      // fault of its own now (`eventFileFaults`).
      const sources = sourcesOf.get(file) ?? [file];
      return sources.length > 0 && sources.every(unchanged) ? [fault] : [];
    });
  });
}

/** What running watchers say still names the old sources file. */
function recordedNotices(watchers: readonly RecordedEventWatcher[]): TriggerFileReport[] {
  return watchers.flatMap(({ watcher }) =>
    eventWatcherStanding(watcher) === 'running' ? watcher.notices : []
  );
}

/**
 * What an operator must see of the install's events, without loading a plugin: the files that
 * do not read, what its watchers recorded, and an old sources file still named, by `env` too.
 */
export async function eventSourceReports(
  env: NodeJS.ProcessEnv = process.env
): Promise<TriggerFileReport[]> {
  const [files, watchers, uses] = await Promise.all([
    readEventFiles(),
    readEventWatchers(),
    oldSourcesUses(env),
  ]);
  return distinct([
    ...eventFileFaults(files),
    ...recordedFaults(watchers, files),
    ...oldSourcesNotices(uses),
    ...recordedNotices(watchers),
  ]);
}

/**
 * The live wakers of this host whose pass record has no event record beside it. Every waker
 * writes both, so one that does not runs an Archon from before the owned files.
 */
async function olderWakers(
  watchers: readonly RecordedEventWatcher[]
): Promise<EventsRead['olderWakers']> {
  const { host } = currentProcessOwner;
  const recorded = new Set(
    watchers.flatMap(({ watcher }) => (watcher.host === host ? [watcher.pid] : []))
  );
  const passes = [await readWakeLastPass(), await readWakeLastPass(wakerPassPath('watch'))];
  return passes.flatMap(read =>
    read.kind === 'read' &&
    (read.pass.host ?? host) === host &&
    !recorded.has(read.pass.pid) &&
    !isPidProvablyGone(read.pass.pid)
      ? [{ pid: read.pass.pid, at: read.pass.at }]
      : []
  );
}

/** The running watchers that run a version of the binding file: as they read it, or an earlier one. */
function watchersRunning(file: string, watchers: readonly RecordedEventWatcher[]): string[] {
  const runs: readonly string[] = ['loaded', 'last_good'] satisfies EventFileState[];
  return watchers.flatMap(({ watcher }) =>
    eventWatcherStanding(watcher) === 'running' &&
    watcher.files.some(seen => seen.file === file && runs.includes(seen.state))
      ? [eventWatcherName(watcher)]
      : []
  );
}

/** Why nothing, or no read, starts a binding; null when a read serves it. */
function reasonOf(
  fault: TriggerFileReport | undefined,
  keptBy: readonly string[],
  source: LoadedSource | undefined,
  description: DescribedBinding | undefined
): string | null {
  if (source === undefined) {
    const broken = fault === undefined ? 'its source does not load' : 'it does not load';
    return keptBy.length === 0
      ? `${broken}, so nothing starts it`
      : `${broken}, but the version loaded before still runs in ${keptBy.join(' and ')}`;
  }
  if (description === undefined)
    return 'not described: its plugin does not say what it is or how it is served';
  if (description.reads.length === 0) return description.unserved ?? null;
  return source.everySeconds === undefined && !description.delivered
    ? `its source does not observe, so nothing starts it: archon event source set ${source.sourceInstanceId} --every 180`
    : null;
}

/** Which of a binding's events a webhook address takes: those one of its reads covers. */
function addressPart(
  source: LoadedSource | undefined,
  { reads, delivered }: DescribedBinding
): Pick<ListedEventBinding, 'addressTakes' | 'addressNote'> {
  if (reads.length === 0)
    return { addressTakes: 'none', addressNote: 'the webhook address does not take its events' };
  if (source?.bells === undefined)
    return {
      addressTakes: 'refused',
      addressNote: `the webhook address refuses its deliveries: ${source?.noBells ?? "its source's plugin does not ring for them"}`,
    };
  return delivered
    ? {
        addressTakes: 'some',
        addressNote: 'the webhook address takes only its events that a read covers',
      }
    : { addressTakes: 'all', addressNote: null };
}

/** What a binding's plugin says of it, on the source it runs in; nothing when it says nothing. */
function describedPart(
  source: LoadedSource | undefined,
  description: DescribedBinding | undefined
) {
  if (description === undefined)
    return {
      ...{ described: false, event: null, repo: null, workflow: null, cwd: null, labels: [] },
      ...{ observed: null, everySeconds: null, delivered: null },
    };
  const { event, repo = null, workflow, cwd, reads, delivered } = description;
  const everySeconds = reads.length > 0 ? (source?.everySeconds ?? null) : null;
  return {
    ...{ described: true, event, repo, workflow, cwd, delivered },
    labels: reads.flatMap(read =>
      read.kind === 'label'
        ? [{ label: read.label, labellers: read.labellers ? [...read.labellers] : null }]
        : []
    ),
    ...{ observed: everySeconds !== null, everySeconds },
  };
}

/** By file, each binding whose run-as user this install does not know, as a fault of its file. */
async function unknownUserFaults(
  bindings: readonly EventBindingFile[],
  users: EventsReadDeps['users']
): Promise<Map<string, TriggerFileReport>> {
  const isKnownUser = knownUserIn(users);
  const faults = new Map<string, TriggerFileReport>();
  for (const file of bindings) {
    const start = eventStartOf(file);
    const refusal = start && (await bindingRefusal(start.binding, isKnownUser, start));
    if (refusal)
      faults.set(file.file, { ...eventFileFault(file, refusal.problem), fix: refusal.fix });
  }
  return faults;
}

function listedBinding(
  file: EventBindingFile,
  set: EventSetSnapshot,
  userFaults: ReadonlyMap<string, TriggerFileReport>,
  reads: ReturnType<typeof latestBindingReads>,
  watchers: readonly RecordedEventWatcher[]
): ListedEventBinding {
  const source = set.sources.find(entry => entry.bindings.some(held => held.file === file.file));
  const description = source?.bindings.find(held => held.file === file.file)?.description;
  // As loading found it: a plugin may refuse a binding whose file reads.
  const fault = set.files.find(seen => seen.file === file.file)?.fault;
  const ids = eventFileIds(file.value);
  const { sourceInstanceId = '(unreadable)', bindingId = '(unreadable)' } = ids;
  const last = reads(sourceInstanceId, bindingId);
  const keptBy = source === undefined ? watchersRunning(file.file, watchers) : [];
  const hasAddress = watchers.some(
    ({ watcher }) =>
      watcher.webhookAddress !== undefined && eventWatcherStanding(watcher) === 'running'
  );
  return {
    sourceInstanceId,
    bindingId,
    file: file.file,
    ...describedPart(source, description),
    ...(hasAddress && description
      ? addressPart(source, description)
      : { addressTakes: null, addressNote: null }),
    settings: file.entry?.settings ?? {},
    pack: file.entry?.pack ?? null,
    keptBy,
    reason: reasonOf(fault, keptBy, source, description),
    lastRead: last?.lastRead ?? null,
    lastFailure: last?.lastFailure ?? null,
    fault: fault ?? userFaults.get(file.file) ?? null,
  };
}

/** A clock rule as it is listed. A start fired by hand under the time's delivery id has no id to read. */
async function listedClockRule(
  { file, last, standing, next }: ClockRule,
  store: EventsReadDeps['store']
): Promise<ListedClockRule> {
  const receiptId = deliveryReceiptId(file.sourceInstanceId, last.deliveryId);
  const receipt = standing === 'recorded' ? await store.getStartReceipt(receiptId) : null;
  const { bindingId, launch } = file.binding;
  return {
    ...{ bindingId, file: file.file, workflow: launch.workflowName, cwd: launch.cwd },
    pack: file.pack ?? null,
    timeZone: file.clock.timeZone,
    next: next.scheduledFor,
    last: {
      scheduledFor: last.scheduledFor,
      standing,
      recordedAt: receipt?.receivedAt ?? null,
      startId: recordedStart(receipt, receiptId, bindingId).startId,
      receiptId: receipt === null ? null : receiptId,
    },
  };
}

/** An attention rule as it is listed, from what it remembers. */
async function listedAttentionRule(
  { file, sourceInstanceId, binding, pack, attention }: AttentionBinding,
  store: EventsReadDeps['store']
): Promise<ListedAttentionRule> {
  const memory = await store.readAttentionRule(sourceInstanceId);
  const { bindingId, launch } = binding;
  const last = memory?.lastStart ?? null;
  return {
    ...{ bindingId, file, workflow: launch.workflowName, cwd: launch.cwd, pack: pack ?? null },
    minIntervalSeconds: attention.minIntervalSeconds,
    last: last && {
      recordedAt: last.at,
      startId: (await readRecordedStart(store, last.receiptId, bindingId)).startId,
      receiptId: last.receiptId,
    },
    waiting: memory?.entries.filter(({ standing }) => standing === 'waiting').length ?? 0,
  };
}

/** `entries` by the project registered at each one's checkout, unregistered ones last. */
async function byProject(
  events: readonly ListedEventBinding[],
  clocks: readonly ListedClockRule[],
  attention: readonly ListedAttentionRule[],
  fires: EventsRead['projects'][number]['fires'],
  codebases: EventsReadDeps['codebases']
): Promise<EventsRead['projects']> {
  const groups = new Map<string | null, EventsRead['projects'][number]>();
  const resolved = new Map<string, Promise<{ id: string; name: string } | null>>();
  const groupOf = async (cwd: string | null): Promise<EventsRead['projects'][number]> => {
    let found = resolved.get(cwd ?? '');
    if (found === undefined) {
      found =
        cwd === null
          ? Promise.resolve(null)
          : registeredProjectForPath(cwd, codebases).then(
              project => (project === null ? null : { id: project.id, name: project.name }),
              // A checkout that is gone belongs to no project; the other bindings still list.
              () => null
            );
      resolved.set(cwd ?? '', found);
    }
    const project = await found;
    const group = groups.get(project?.id ?? null) ?? {
      project,
      events: [],
      clocks: [],
      attention: [],
      fires: [],
    };
    groups.set(project?.id ?? null, group);
    return group;
  };
  for (const event of events) (await groupOf(event.cwd)).events.push(event);
  for (const clock of clocks) (await groupOf(clock.cwd)).clocks.push(clock);
  for (const rule of attention) (await groupOf(rule.cwd)).attention.push(rule);
  for (const fire of fires) (await groupOf(fire.cwd)).fires.push(fire);
  return [...groups.values()].sort((a, b) =>
    a.project === null || b.project === null
      ? Number(a.project === null) - Number(b.project === null)
      : a.project.name.localeCompare(b.project.name)
  );
}

/** Every source, binding and watcher of the install. `uses` are more ways it names the old file. */
export async function readEvents(
  deps: EventsReadDeps,
  uses: readonly OldSourcesUse[] = []
): Promise<EventsRead> {
  const set = await createEventSet({ host: 'read', bundled: deps.bundled }).refresh();
  const files = await readEventFiles();
  const userFaults = await unknownUserFaults(files.bindings, deps.users);
  const watchers = await readEventWatchers();
  const reads = latestBindingReads(watchers.map(({ watcher }) => watcher));
  const watched = await readWatchedBindings(getTriggersPath());
  const clocks = await Promise.all(
    (await clockRules(deps.store, watched.clock, new Date())).map(rule =>
      listedClockRule(rule, deps.store)
    )
  );
  const attention = await Promise.all(
    watched.attention.map(rule => listedAttentionRule(rule, deps.store))
  );
  const fires = (await readFireOnlyBindings(getTriggersPath())).map(({ file, config }) => ({
    bindingId: config.binding.bindingId,
    file,
    workflow: config.binding.launch.workflowName,
    cwd: config.binding.launch.cwd,
    pack: config.pack ?? null,
    command: `archon trigger fire --binding ${shellWord(file)}`,
  }));
  return {
    directory: files.directory,
    sources: files.sources.flatMap(({ file, entry }) =>
      entry === undefined
        ? []
        : [
            {
              sourceInstanceId: entry.sourceInstanceId,
              file,
              module: entry.module,
              everySeconds: entry.observe?.everySeconds ?? null,
              loaded: set.files.some(seen => seen.file === file && seen.state === 'loaded'),
            },
          ]
    ),
    projects: await byProject(
      files.bindings.map(file => listedBinding(file, set, userFaults, reads, watchers)),
      clocks,
      attention,
      fires,
      deps.codebases
    ),
    watchers: watchers.map(({ path, watcher }) => ({
      name: eventWatcherName(watcher),
      kind: watcher.kind,
      standing: eventWatcherStanding(watcher),
      at: watcher.at,
      record: path,
      differences: eventFileDifferences(watcher, files),
      webhookAddress: watcher.webhookAddress ?? null,
    })),
    faults: distinct([...set.faults, ...userFaults.values(), ...recordedFaults(watchers, files)]),
    oldSources: distinct([
      ...oldSourcesNotices([...(await oldSourcesUses()), ...uses]),
      ...recordedNotices(watchers),
    ]),
    olderWakers: await olderWakers(watchers),
    unknownKeys: [...files.sources, ...files.bindings].flatMap(({ file, unknownKeys }) =>
      unknownKeys.length > 0 ? [{ file, keys: unknownKeys }] : []
    ),
  };
}
