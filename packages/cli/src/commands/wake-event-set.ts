/** What a wake observes, and what it says of the event set it runs as that set changes. */
import type { EventSet } from '@archon/core/workflows/event-set';
import type { AwaitedPullRequestPass } from '@archon/core/workflows/awaited-pull-requests';
import type { clockPass } from '@archon/core/workflows/clock-pass';
import { installHosts } from '@archon/core/workflows/trigger-host';
import type { ItemWaitObserver } from '@archon/core/workflows/source-plugins';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { startText } from '@archon/workflows/start-commands';
import { writeStdout } from '../utils/stdout';

/**
 * Observes open item waits and the bindings' reads through the owned sources that declare
 * `observe`: on each source's interval, and at once when a delivery a server took
 * rings for them. Hands each start it admits to its executor.
 */
export interface WakeObservation {
  observer: ItemWaitObserver;
  /** The set it runs, whose changes and faults the wake reports. */
  events: Pick<EventSet, 'current'>;
  /** What it says when the process still names the old sources file. */
  notices: readonly TriggerFileReport[];
  /** Records that this watcher ended on its own. */
  stop(): Promise<void>;
  dispatch: (requestId: string, hostId: string) => Promise<StartedExecutor | null>;
  /** Records the starts of the clock times that came (`clockPass`). */
  startClockTimes: ReturnType<typeof clockPass>;
  /** Asks the forge about the pull requests held items wait for (`readAwaitedPullRequests`). */
  readPullRequests(): Promise<AwaitedPullRequestPass>;
}

/**
 * Read the awaited pull requests and, when one merged, owe every host of this install a drain:
 * the held start waits on whichever host its binding names. It never throws, so observation goes
 * on after it, and it needs no event source.
 */
async function oweMergedStarts(
  store: Parameters<typeof installHosts>[0],
  observation: Pick<WakeObservation, 'readPullRequests'>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const failed: unknown[] = [];
  try {
    const pass = await observation.readPullRequests();
    failed.push(...pass.errors);
    if (pass.merged) for (const hostId of (await installHosts(store)).hostIds) owed.add(hostId);
  } catch (error) {
    failed.push(error);
  }
  for (const error of failed) {
    const reason = `awaited pull requests: ${error instanceof Error ? error.message : String(error)}`;
    errors.push(reason);
    if (json)
      await writeStdout(`${JSON.stringify({ ok: false, action: 'observe', error: reason })}\n`);
    else console.error(`observe: ${reason}`);
  }
  return failed.length === 0;
}

/**
 * Record the start of each clock time that came, report it, and owe its host a drain. A failure
 * goes into every pass's `errors` while it lasts and is printed once. It never throws, so
 * observation goes on after it, and it needs no event source.
 */
async function oweClockStarts(
  observation: Pick<WakeObservation, 'startClockTimes'>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const say = async (error: string, file?: string): Promise<void> => {
    if (json)
      await writeStdout(`${JSON.stringify({ ok: false, action: 'observe', file, error })}\n`);
    else console.error(`observe: ${file === undefined ? 'clock times' : file}: ${error}`);
  };
  try {
    const { started, failures, news } = await observation.startClockTimes(new Date());
    for (const { hostId } of started) owed.add(hostId);
    errors.push(...failures.map(({ file, error }) => `${file}: ${error}`));
    if (json && started.length > 0)
      await writeStdout(`${JSON.stringify({ ok: true, action: 'observe', clock: started })}\n`);
    else
      for (const start of started)
        console.log(
          `observe: ${start.bindingId} is due (${start.scheduledFor}), recorded as ${startText(start)}`
        );
    for (const { file, error } of news) await say(error, file);
    return failures.length === 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    errors.push(`clock times: ${reason}`);
    await say(reason);
    return false;
  }
}

/**
 * Owe the starts a pass finds without an event source: the clock times that came, and what
 * merged pull requests let go. Each runs whatever the other does; false when either failed.
 */
export async function oweOwnStarts(
  store: Parameters<typeof installHosts>[0],
  observation: Pick<WakeObservation, 'startClockTimes' | 'readPullRequests'>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const clocks = await oweClockStarts(observation, owed, json, errors);
  return (await oweMergedStarts(store, observation, owed, json, errors)) && clocks;
}

/** Says which sources a watch observes and how often. */
async function announceObserving(
  { observing }: ItemWaitObserver,
  watch: boolean,
  json: boolean
): Promise<void> {
  if (!watch) return;
  const observe = observing.map(({ sourceInstanceId, everySeconds }) => ({
    source: sourceInstanceId,
    everySeconds,
  }));
  if (json) await writeStdout(`${JSON.stringify({ ok: true, action: 'wake', observe })}\n`);
  else
    for (const { source, everySeconds } of observe)
      console.log(`wake: observing source ${source} every ${String(everySeconds)}s`);
}

/**
 * Says what changed in the set a wake runs: the sources it observes, for a watch, and each
 * fault or notice, once until it changes. Every fault goes into the pass's `errors`, so the
 * job's record keeps showing it, while the pass goes on with what does load.
 */
export function eventSetReporter(
  { observer, events, notices }: WakeObservation,
  watch: boolean,
  json: boolean
): (errors: string[]) => Promise<boolean> {
  let observing = JSON.stringify([]);
  let told = new Set<string>();
  return async errors => {
    const now = JSON.stringify(
      observer.observing.map(({ sourceInstanceId, everySeconds }) => [
        sourceInstanceId,
        everySeconds,
      ])
    );
    if (now !== observing) await announceObserving(observer, watch, json);
    observing = now;
    const reports = [...notices, ...events.current.faults];
    for (const { file, reason, fix } of reports) {
      errors.push(reason);
      if (told.has(reason)) continue;
      if (json)
        await writeStdout(
          `${JSON.stringify({ ok: false, action: 'observe', file, error: reason, fix })}\n`
        );
      else console.error(`observe: ${reason}. Fix: ${fix}`);
    }
    told = new Set(reports.map(({ reason }) => reason));
    return reports.length === 0;
  };
}
