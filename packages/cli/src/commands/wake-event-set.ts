/** What a wake observes, and what it says of the event set it runs as that set changes. */
import type { EventSet } from '@archon/core/workflows/event-set';
import type { AwaitedPullRequestPass } from '@archon/core/workflows/awaited-pull-requests';
import type { RulePass } from '@archon/core/workflows/clock-pass';
import type { WatchedRules } from '@archon/core/workflows/watched-rules';
import { installHosts } from '@archon/core/workflows/trigger-host';
import type { ItemWaitObserver } from '@archon/core/workflows/source-plugins';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { RecordedStart } from '@archon/workflows/recorded-starts';
import { startText } from '@archon/workflows/start-commands';
import { writeNdjsonLine } from '../utils/stdout';
import type { WebhookAddress } from './wake-webhook-address';

/**
 * Observes open item waits and the bindings' reads through the owned sources that declare
 * `observe`: on each source's interval, and at once when a delivery rings for them, taken by a
 * server or at a watch's own address. Hands each start it admits to its executor.
 */
export interface WakeObservation {
  observer: ItemWaitObserver;
  /** The set it runs, whose changes and faults the wake reports. */
  events: Pick<EventSet, 'current'>;
  /** What it says when the process still names the old sources file. */
  notices: readonly TriggerFileReport[];
  /** The address a watch takes deliveries on, when the environment switches it on. */
  webhookAddress?: WebhookAddress;
  /** Stops taking deliveries, and records that this watcher ended on its own. */
  stop(): Promise<void>;
  dispatch: (requestId: string, hostId: string) => Promise<StartedExecutor | null>;
  /** Starts the clock and attention rules. */
  rules: WatchedRules;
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
    if (json) await writeNdjsonLine({ ok: false, action: 'observe', error: reason });
    else console.error(`observe: ${reason}`);
  }
  return failed.length === 0;
}

/**
 * Run `pass` over the rules of one form, report the starts it recorded and owe each one's host a
 * drain. A failure goes into every pass's `errors` while it lasts and is printed once. It never
 * throws, so the loop it runs in goes on after it.
 */
async function oweRuleStarts<Start extends RecordedStart & { hostId: string }>(
  {
    form,
    about,
    why,
  }: { form: 'clock' | 'attention'; about: string; why: (start: Start) => string },
  pass: () => Promise<RulePass<Start>>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const say = async (error: string, file?: string): Promise<void> => {
    if (json) await writeNdjsonLine({ ok: false, action: 'observe', file, error });
    else console.error(`observe: ${file ?? about}: ${error}`);
  };
  try {
    const { started, failures, news } = await pass();
    for (const { hostId } of started) owed.add(hostId);
    errors.push(...failures.map(({ file, error }) => `${file}: ${error}`));
    if (json && started.length > 0)
      await writeNdjsonLine({ ok: true, action: 'observe', [form]: started });
    else
      for (const start of started)
        console.log(
          `observe: ${start.bindingId} is due (${why(start)}), recorded as ${startText(start)}`
        );
    for (const { file, error } of news) await say(error, file);
    return failures.length === 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    errors.push(`${about}: ${reason}`);
    await say(reason);
    return false;
  }
}

/** Look at the attention rules once and owe the starts that recorded (`oweRuleStarts`). */
export function oweAttentionStarts(
  { rules }: Pick<WakeObservation, 'rules'>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  return oweRuleStarts(
    {
      form: 'attention',
      about: 'attention rules',
      why: ({ changes }) => `${String(changes)} new in attention`,
    },
    () => rules.attention.look(),
    owed,
    json,
    errors
  );
}

/**
 * Owe the starts a pass finds without an event source: the clock times that came, and what
 * merged pull requests let go. Each runs whatever the other does; false when either failed.
 */
export async function oweOwnStarts(
  store: Parameters<typeof installHosts>[0],
  observation: Pick<WakeObservation, 'rules' | 'readPullRequests'>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const clocks = await oweRuleStarts(
    { form: 'clock', about: 'clock times', why: ({ scheduledFor }) => scheduledFor },
    () => observation.rules.tick(new Date()),
    owed,
    json,
    errors
  );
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
  if (json) await writeNdjsonLine({ ok: true, action: 'wake', observe });
  else
    for (const { source, everySeconds } of observe)
      console.log(`wake: observing source ${source} every ${String(everySeconds)}s`);
}

/**
 * Says what changed in the set a wake runs: the sources it observes, for a watch, and each
 * fault or notice, or why its webhook address is off, once until it changes. Every fault goes into the pass's `errors`, so the
 * job's record keeps showing it, while the pass goes on with what does load.
 */
export function eventSetReporter(
  { observer, events, notices, webhookAddress }: WakeObservation,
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
    const off = webhookAddress?.state().problem;
    const reports = [...notices, ...events.current.faults, ...(off ? [off] : [])];
    for (const { file, reason, fix } of reports) {
      errors.push(reason);
      if (told.has(reason)) continue;
      if (json) await writeNdjsonLine({ ok: false, action: 'observe', file, error: reason, fix });
      else console.error(`observe: ${reason}. Fix: ${fix}`);
    }
    told = new Set(reports.map(({ reason }) => reason));
    return reports.length === 0;
  };
}
