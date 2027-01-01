/**
 * What each process that watches events runs, in a file of its own in
 * `ARCHON_HOME/event-watchers`, written after each pass: the owned files as it last read them
 * and what it did with each, and when it last read for each binding. The installed job's watch
 * discards its output, so this is where its faults are seen. Each kind of watcher writes one:
 * the job's watch, one started by hand, a one-shot wake and `archon serve`.
 *
 * Older and newer binaries read the same record, so a key or a value one does not know is
 * dropped or kept as text, never refused.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createLogger, getArchonHome } from '@archon/paths';
import { currentProcessOwner, isOwnerProvablyGone } from '@archon/paths/process-owner';
import { replaceFileAsync } from '@archon/paths/replace-file';
import {
  triggerFileReportSchema,
  type TriggerFileReport,
} from '@archon/workflows/schemas/run-metadata';
import { type EventFiles, restedOnFileSchema } from './event-files';
import type { EventSetSnapshot } from './event-set';
import type { ObservedSourceReport } from './source-plugins';
import { readListedFile } from './trigger-files';

const log = createLogger('event-watchers');

export function eventWatchersPath(archonHome = getArchonHome()): string {
  return join(archonHome, 'event-watchers');
}

const bindingReadsSchema = z.object({
  sourceInstanceId: z.string(),
  bindingId: z.string(),
  lastRead: z.string().optional(),
  lastFailure: z.object({ at: z.string(), error: z.string() }).optional(),
});
/** When a watcher last read for a binding, and the last time that failed. */
export type EventBindingReads = z.infer<typeof bindingReadsSchema>;

/**
 * The address on which a watcher takes signed deliveries that only ring: where it listens, or
 * why it does not. Never the key in its path.
 */
export const webhookAddressSchema = z.object({
  /** Its scheme, host and port on this machine. */
  url: z.string().optional(),
  problem: triggerFileReportSchema.optional(),
});
export type WebhookAddressState = z.infer<typeof webhookAddressSchema>;

export const eventWatcherSchema = z.object({
  host: z.string(),
  pid: z.number(),
  instance: z.string(),
  /** An `EventWatcherKind`, or one a newer binary writes. */
  kind: z.string(),
  startedAt: z.string(),
  /** When its last pass ended. */
  at: z.string(),
  /** Set by a watcher that ended cleanly. */
  stoppedAt: z.string().optional(),
  files: z.array(
    z.object({
      file: z.string(),
      seen: z.string(),
      /** An `EventFileState`, or one a newer binary writes. */
      state: z.string(),
      fault: triggerFileReportSchema.optional(),
      /** As `EventFileFault` says; also absent from a record an older binary wrote. */
      faultRestsOn: z.array(restedOnFileSchema).optional(),
    })
  ),
  /** What it says of an install that still names the old sources file. */
  notices: z.array(triggerFileReportSchema),
  bindings: z.array(bindingReadsSchema),
  /** Absent from a watcher without one, and from a record an older binary wrote. */
  webhookAddress: webhookAddressSchema.optional(),
});
export type EventWatcher = z.infer<typeof eventWatcherSchema>;

export type EventWatcherKind = 'job' | 'watch' | 'once' | 'server';

const WATCHER_NAMES: Readonly<Record<EventWatcherKind, string>> = {
  job: 'the installed wake watcher',
  watch: 'a wake watch started by hand',
  once: 'a one-shot archon workflow wake',
  server: 'archon serve',
};

/** The watcher as a report names it. */
export function eventWatcherName({ kind, pid, host }: EventWatcher): string {
  const name = (WATCHER_NAMES as Readonly<Record<string, string>>)[kind] ?? `a ${kind} watcher`;
  return `${name} (pid ${String(pid)} on ${host})`;
}

/** How old another host's record may be and still count as a running watcher's. */
const OTHER_HOST_FRESH_MS = 2 * 60 * 1000;

/** A record written before this host last started: its process went with that boot. */
function beforeBoot(watcher: EventWatcher, now: Date): boolean {
  return (
    watcher.host === currentProcessOwner.host &&
    Date.parse(watcher.at) < now.getTime() - uptime() * 1000
  );
}

/**
 * Whether the watcher runs: `ended` when it said so or its process is provably gone;
 * `unconfirmed` for another host's record that has gone quiet, which this host cannot check.
 */
export function eventWatcherStanding(
  watcher: EventWatcher,
  now = new Date()
): 'running' | 'ended' | 'unconfirmed' {
  if (watcher.stoppedAt !== undefined || isOwnerProvablyGone(watcher) || beforeBoot(watcher, now))
    return 'ended';
  return watcher.host === currentProcessOwner.host ||
    now.getTime() - Date.parse(watcher.at) < OTHER_HOST_FRESH_MS
    ? 'running'
    : 'unconfirmed';
}

/** A record as read, and its file. One that does not read is left out and logged. */
export interface RecordedEventWatcher {
  path: string;
  watcher: EventWatcher;
}

export async function readEventWatchers(
  directory = eventWatchersPath()
): Promise<RecordedEventWatcher[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    // Diagnostics: a directory that cannot be listed must not fail the reads that show them.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err: error as Error, directory }, 'event_watcher_records_unreadable');
      tellOperator(`What watches for events could not be read: ${(error as Error).message}`);
    }
    return [];
  }
  const records = await Promise.all(
    names.map(async (name): Promise<RecordedEventWatcher[]> => {
      const path = join(directory, name);
      try {
        const text = await readListedFile(path);
        if (text === undefined) return [];
        return [{ path, watcher: eventWatcherSchema.parse(JSON.parse(text)) }];
      } catch (error) {
        log.warn({ err: error as Error, path }, 'event_watcher_record_unreadable');
        tellOperator(
          `What watches for events could not be read in full, ${path}: ${(error as Error).message}`
        );
        return [];
      }
    })
  );
  return records.flat();
}

const bindingKey = (sourceInstanceId: string, bindingId: string): string =>
  JSON.stringify([sourceInstanceId, bindingId]);

const later = <T>(a: T | undefined, b: T | undefined, at: (value: T) => string): T | undefined =>
  a === undefined || (b !== undefined && at(b) > at(a)) ? b : a;

/** The latest read and failure of each binding that any of `watchers` recorded, by its ids. */
export function latestBindingReads(
  watchers: readonly EventWatcher[]
): (sourceInstanceId: string, bindingId: string) => EventBindingReads | undefined {
  const latest = new Map<string, EventBindingReads>();
  for (const reads of watchers.flatMap(watcher => watcher.bindings)) {
    const key = bindingKey(reads.sourceInstanceId, reads.bindingId);
    const known = latest.get(key);
    latest.set(key, {
      ...reads,
      lastRead: later(known?.lastRead, reads.lastRead, at => at),
      lastFailure: later(known?.lastFailure, reads.lastFailure, ({ at }) => at),
    });
  }
  return (sourceInstanceId, bindingId) => latest.get(bindingKey(sourceInstanceId, bindingId));
}

export interface EventWatcherRecorder {
  /**
   * Record the set the process runs now, before the reads of a pass, so that a slow read does
   * not leave the record on the old set. A set already recorded is not written again.
   */
  runs(set: EventSetSnapshot): Promise<void>;
  /** Record a pass: the set, and what it read. */
  pass(set: EventSetSnapshot, reports: readonly ObservedSourceReport[]): Promise<void>;
  /** Record that the process ended on its own, so its record is no longer a running watcher's. */
  stop(): Promise<void>;
}

/**
 * This process's watcher record. Its first pass removes this host's records of watchers that
 * ended, taking over when each last read. A record that cannot be written never fails a pass:
 * it is logged, once per distinct error. `notices` are what the process says of an old sources
 * file, fixed when it starts; `webhookAddress` is asked at each pass.
 */
export function eventWatcherRecorder(
  kind: EventWatcherKind,
  notices: readonly TriggerFileReport[],
  directory = eventWatchersPath(),
  webhookAddress: () => WebhookAddressState | undefined = () => undefined
): EventWatcherRecorder {
  const path = join(directory, `${currentProcessOwner.instance}.json`);
  const startedAt = new Date().toISOString();
  const reads = new Map<string, EventBindingReads>();
  let last: EventWatcher | undefined;
  let recorded: EventSetSnapshot | undefined;
  let logged: string | undefined;

  const takeOver = async (): Promise<void> => {
    const records = await readEventWatchers(directory);
    const ended = records.filter(
      ({ watcher }) =>
        watcher.host === currentProcessOwner.host && eventWatcherStanding(watcher) === 'ended'
    );
    const latest = latestBindingReads(ended.map(({ watcher }) => watcher));
    for (const { sourceInstanceId, bindingId } of ended.flatMap(
      ({ watcher }) => watcher.bindings
    )) {
      const key = bindingKey(sourceInstanceId, bindingId);
      const taken = latest(sourceInstanceId, bindingId);
      // This process's own reads are later than an ended one's.
      if (taken) reads.set(key, { ...taken, ...reads.get(key) });
    }
    for (const record of ended) await rm(record.path, { force: true });
  };

  const write = async (watcher: EventWatcher): Promise<void> => {
    try {
      if (last === undefined) {
        await mkdir(directory, { recursive: true });
        await takeOver();
      }
      last = watcher;
      await replaceFileAsync(
        path,
        `${JSON.stringify({ ...watcher, bindings: [...reads.values()] })}\n`
      );
      logged = undefined;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (logged !== text) log.warn({ path, error: text }, 'event_watcher_record_failed');
      logged = text;
    }
  };

  // Passes of one process may overlap, and a record queued behind another must not undo it.
  let writing: Promise<void> = Promise.resolve();
  const queued = (record: () => Promise<void>): Promise<void> => (writing = writing.then(record));

  const record = async (
    set: EventSetSnapshot,
    reports: readonly ObservedSourceReport[]
  ): Promise<void> => {
    const at = new Date().toISOString();
    for (const { source, bindings } of reports)
      for (const { bindingId, error } of bindings) {
        const key = bindingKey(source, bindingId);
        reads.set(key, {
          ...reads.get(key),
          sourceInstanceId: source,
          bindingId,
          lastRead: at,
          ...(error === undefined ? {} : { lastFailure: { at, error } }),
        });
      }
    const { host, pid, instance } = currentProcessOwner;
    await write({
      ...{ host, pid, instance, kind, startedAt, at },
      files: set.files.map(file => ({ ...file })),
      notices: [...notices],
      bindings: [],
      webhookAddress: webhookAddress(),
    });
    recorded = set;
  };

  return {
    runs: set =>
      queued(async () => {
        if (set !== recorded) await record(set, []);
      }),
    pass: (set, reports) => queued(() => record(set, reports)),
    stop: () =>
      queued(async () => {
        if (last !== undefined) await write({ ...last, stoppedAt: new Date().toISOString() });
      }),
  };
}

/** How the files a watcher last read differ from the ones there now, one line per file. */
export function eventFileDifferences(watcher: EventWatcher, files: EventFiles): string[] {
  const seen = new Map(watcher.files.map(({ file, seen }) => [file, seen]));
  const now = new Map(
    [...files.sources, ...files.bindings].map(({ file, digest }) => [file, digest])
  );
  return [
    ...[...now].flatMap(([file, digest]) =>
      !seen.has(file)
        ? [`it has not read ${file}`]
        : seen.get(file) === digest
          ? []
          : [`it read an earlier version of ${file}`]
    ),
    ...[...seen.keys()]
      .filter(file => !now.has(file))
      .map(file => `it still has ${file}, which is gone`),
  ];
}
