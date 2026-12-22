import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { WorkflowResumeOptions } from '@archon/workflows/engine-port';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
import { stat } from 'node:fs/promises';
import { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import {
  wakeDueWorkflowContinuations,
  wakeAdmission,
  type ContinuationWakeOutcome,
  type ContinuationAdmission,
} from '@archon/core/workflows/continuation-resume';
import type { EndedOutcome, SettledOutcome } from '@archon/core/workflows/continuation-outcome';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { recordWakePass, WAKE_PASS_INTERVAL_MS } from '@archon/core/workflows/wake-last-pass';
import { createLogger } from '@archon/paths';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import type { EventSet } from '@archon/core/workflows/event-set';
import type { ItemWaitObserver, ObservedSourceReport } from '@archon/core/workflows/source-plugins';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import { deadlineWaitCursor, type WorkflowResumeCursor } from '@archon/workflows/store';
import { eventWaitRef } from '@archon/workflows/attention-queue';
import { pausedEventWait } from '@archon/workflows/schemas/run-wait';
import { describeOutcome, successful } from './continuation-text';
import { engineFingerprint } from '../utils/engine-fingerprint';
import { writeStdout } from '../utils/stdout';
import { drainFailureReasons } from '@archon/core/operations/queued-start-drain';
import { drainInstallHosts } from '../utils/install-hosts';

import { startRetentionLoop } from './wake-retention';
import {
  followedWakeJob,
  lastPassRecorder,
  recordWakeStartFailure,
  wakeJobChange,
  envChange,
  envChanged,
  watchedEnv,
  type WatchedEnvFile,
  type WakeWatchStop,
  type FollowedWakeJob,
} from './wake-job';

function writeJsonLine(value: unknown): Promise<void> {
  return writeStdout(`${JSON.stringify(value)}\n`);
}

type Values = Record<string, unknown>;
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function admit(
  host: WorkflowHost,
  run: WorkflowRun,
  cursor: WorkflowResumeCursor,
  deferScratchCleanup?: WorkflowResumeOptions['deferScratchCleanup']
): Promise<ContinuationAdmission> {
  return resumeWorkflowContinuation(
    host,
    run.id,
    async freshRun => {
      const historyConversationId = freshRun.conversation_id ?? freshRun.parent_conversation_id;
      const conversation = historyConversationId
        ? await host.records.conversations.getConversationById(historyConversationId)
        : null;
      if (historyConversationId && !conversation)
        return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
      if (
        conversation &&
        conversation.platform_type !== 'cli' &&
        conversation.platform_type !== 'api'
      ) {
        return {
          kind: 'unavailable',
          reason: `CLI cannot deliver results to '${conversation.platform_type}'; use its server host`,
        };
      }
      let workingPathError: string | undefined;
      try {
        if (!freshRun.working_path || !(await stat(freshRun.working_path)).isDirectory()) {
          workingPathError = 'recorded working path is not a directory';
        }
      } catch (error) {
        workingPathError = `recorded working path is unavailable: ${errorMessage(error)}`;
      }
      if (workingPathError) {
        return { kind: 'unavailable', reason: workingPathError };
      }
      return {
        kind: 'ready',
        platform: new HeadlessPlatform(
          historyConversationId
            ? async (message, metadata): Promise<void> => {
                await host.records.messages.addMessage(
                  historyConversationId,
                  'assistant',
                  message,
                  toPersistedMessageMetadata(metadata)
                );
              }
            : undefined,
          CLI_WORKFLOW_SURFACE
        ),
        conversationId: freshRun.conversation_id ?? freshRun.id,
      };
    },
    cursor,
    undefined,
    { deferScratchCleanup }
  );
}

/** How a continuation that neither paused nor handed off ended; a cancel node's end is not a failure. */
function endedStatus(
  runId: string,
  result: Exclude<WorkflowExecutionResult, { paused: true } | { handedOff: true; success: true }>
): EndedOutcome {
  const kind = 'accepted';
  if ('cancelledByNode' in result)
    return { runId, kind, status: 'cancelled_by_node', cancelledByNode: result.cancelledByNode };
  return result.success
    ? { runId, kind, status: 'completed' }
    : { runId, kind, status: 'failed', error: result.error };
}

async function settle(outcome: ContinuationWakeOutcome): Promise<SettledOutcome> {
  const { runId, deferError } = outcome;
  const deferral = deferError === undefined ? {} : { deferError: errorMessage(deferError) };
  if (outcome.kind === 'accepted') {
    try {
      const result = await outcome.settled;
      if ('paused' in result) return { runId, kind: outcome.kind, status: 'paused', ...deferral };
      if ('handedOff' in result && result.success) {
        const { observedStatus } = result;
        return { runId, kind: outcome.kind, status: 'handed_off', observedStatus, ...deferral };
      }
      return { ...endedStatus(runId, result), ...deferral };
    } catch (error) {
      return {
        runId,
        kind: outcome.kind,
        status: 'failed',
        error: errorMessage(error),
        ...deferral,
      };
    }
  }
  if (outcome.kind === 'unavailable')
    return { runId, kind: outcome.kind, reason: outcome.reason, ...deferral };
  if (outcome.kind === 'failed')
    return { runId, kind: outcome.kind, error: errorMessage(outcome.error), ...deferral };
  if (
    outcome.kind === 'waiting_for_capacity' ||
    outcome.kind === 'resource_busy' ||
    outcome.kind === 'run_limit_full'
  ) {
    const { deferError: _deferError, ...refusal } = outcome;
    return { ...refusal, ...deferral };
  }
  return { runId, kind: outcome.kind, ...deferral };
}

/** A pass succeeds when every continuation did and every install host drained. */
function passSucceeded(outcomes: SettledOutcome[], drainErrors: readonly string[]): boolean {
  return outcomes.every(successful) && drainErrors.length === 0;
}

/** The pass result's `drainErrors`, present only when a drain failed. */
function drainFields(drainErrors: readonly string[]): { drainErrors?: readonly string[] } {
  return drainErrors.length === 0 ? {} : { drainErrors };
}

function printDrainErrors(action: string, drainErrors: readonly string[]): void {
  for (const error of drainErrors) console.error(`${action}: ${error}`);
}

async function report(
  action: string,
  outcomes: SettledOutcome[],
  json: boolean,
  drainErrors: readonly string[] = []
): Promise<boolean> {
  const ok = passSucceeded(outcomes, drainErrors);
  const accepted = outcomes.filter(outcome => outcome.kind === 'accepted').length;
  if (json)
    await writeJsonLine({
      ok,
      action,
      accepted,
      outcomes,
      ...drainFields(drainErrors),
    });
  else {
    console.log(
      `${action}: ${String(accepted)} continuation(s) accepted${ok ? '' : '; errors reported'}`
    );
    for (const outcome of outcomes) console.log(describeOutcome(outcome));
    printDrainErrors(action, drainErrors);
  }
  return ok;
}

/**
 * Continue, from this process, the run whose event wait `workflow signal` just recorded at
 * `ref`, as a wake pass continues a due wait: the CLI's `continueSignaledWait` for the signal
 * operation. The signal stands whatever this reports, and a refusal or failure here leaves
 * the run to its owner, a server or `workflow wake`. A run no longer at that wait was
 * continued by someone else, so it is not accepted here.
 */
export async function continueSignaledWait(
  host: WorkflowHost,
  ref: string,
  runId: string
): Promise<SettledOutcome> {
  let outcome: ContinuationWakeOutcome;
  try {
    const run = await host.deps.store.getWorkflowRun(runId);
    const wait = run === null ? undefined : pausedEventWait(run);
    outcome =
      run === null || wait === undefined || eventWaitRef(run) !== ref
        ? { runId, kind: 'not-accepted' }
        : { runId, ...wakeAdmission(await admit(host, run, deadlineWaitCursor(wait))) };
  } catch (error) {
    outcome = { runId, kind: 'failed', error };
  }
  return settle(outcome);
}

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
}

/**
 * `workflow wake` from its route, on a workflow host of its own that executes workflows. Wake
 * observation, loaded only when wake asks for it, runs over the same host.
 */
export async function cliWorkflowContinuationCommand(
  args: string[],
  values: Values,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  onFailure?: (reason: string) => void
): Promise<number> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost({ forgeTrustedEnv });
  return workflowContinuationCommand(
    host,
    args,
    values,
    async () => {
      const { wakeObservation } = await import('./wake-observation');
      const sources = typeof values.sources === 'string' ? values.sources.trim() : '';
      return wakeObservation(host, forgeTrustedEnv, {
        kind:
          values.watch !== true
            ? 'once'
            : (await followedWakeJob(true, undefined))
              ? 'job'
              : 'watch',
        ...(sources === '' ? {} : { sources }),
      });
    },
    onFailure
  );
}

export async function workflowContinuationCommand(
  host: WorkflowHost,
  args: string[],
  values: Values,
  observation?: () => Promise<WakeObservation>,
  /** Told the error that fails the command, so a watch's exit record can name it. */
  onFailure?: (reason: string) => void
): Promise<number> {
  const json = values.json === true;
  try {
    return await wake(host, args, values, json, await observation?.());
  } catch (error) {
    onFailure?.(errorMessage(error));
    if (values.watch === true) await recordWakeStartFailure(errorMessage(error));
    if (json) await writeJsonLine({ ok: false, action: 'wake', error: errorMessage(error) });
    else console.error(errorMessage(error));
    return 1;
  }
}

/**
 * `wake --watch` exits with this when the installed engine changed under it,
 * so its supervisor restarts it on current code (EX_TEMPFAIL). The installed wake
 * job starts it again on its interval after any exit; the code is nonzero for a
 * supervisor built by hand that restarts only on a failure.
 */
export const WAKE_ENGINE_CHANGED_EXIT = 75;

/**
 * A resident watcher runs every resume, and each run's terminal trigger read,
 * on the engine it loaded; record which one so it can stop once the install
 * moves on. An unreadable engine turns the check off, and says so.
 */
async function loadedEngine(watch: boolean, json: boolean): Promise<string | undefined> {
  if (!watch) return undefined;
  const loaded = engineFingerprint();
  if (loaded !== undefined) return loaded;
  if (json) await writeJsonLine({ ok: true, action: 'wake', engine: 'unknown' });
  else console.error('wake: engine unknown; restart the watcher after updating Archon');
  return undefined;
}

/** The installed engine, when it is no longer the one this watch loaded. */
function movedEngine(loaded: string | undefined): { current: string | undefined } | undefined {
  if (loaded === undefined) return undefined;
  const current = engineFingerprint();
  return current === loaded ? undefined : { current };
}

async function reportEngineChanged(
  loaded: string,
  current: string | undefined,
  json: boolean
): Promise<void> {
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'wake',
      restart: 'engine_changed' satisfies WakeWatchStop,
      loaded,
      current: current ?? null,
    });
  } else console.log(`wake: engine changed (${loaded} -> ${current}), exiting to restart`);
}

/**
 * How many starts the report's new receipts recorded, and why each binding of its receipts that
 * does not read does not: no host is known to owe that start. Adds the host of each start its
 * receipts name, new or replayed, to `owed`, which `drainOwed` empties.
 */
async function owedStarts(
  host: WorkflowHost,
  report: Pick<ObservedSourceReport, 'receipts' | 'replayed'>,
  owed: Set<string>
): Promise<{ started: number; unread: string[] }> {
  let started = 0;
  const unread: string[] = [];
  const fresh = new Set(report.receipts);
  for (const receiptId of [...report.receipts, ...report.replayed]) {
    const receipt = await host.deps.store.getStartReceipt(receiptId);
    unread.push(...(receipt?.damagedBindings ?? []).map(({ error }) => error));
    for (const binding of receipt?.bindings ?? []) {
      // A binding recorded as unmatched or rejected has no host and starts nothing.
      if (!binding.hostId) continue;
      if (fresh.has(receiptId)) started += 1;
      owed.add(binding.hostId);
    }
  }
  return { started, unread };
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
  if (json) await writeJsonLine({ ok: true, action: 'wake', observe });
  else
    for (const { source, everySeconds } of observe)
      console.log(`wake: observing source ${source} every ${String(everySeconds)}s`);
}

/**
 * Says what changed in the set a wake runs: the sources it observes, for a watch, and each
 * fault or notice, once until it changes. Every fault goes into the pass's `errors`, so the
 * job's record keeps showing it, while the pass goes on with what does load.
 */
function eventSetReporter(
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
      if (json) await writeJsonLine({ ok: false, action: 'observe', file, error: reason, fix });
      else console.error(`observe: ${reason}. Fix: ${fix}`);
    }
    told = new Set(reports.map(({ reason }) => reason));
    return reports.length === 0;
  };
}

/**
 * One observation pass: report what changed in the set and each source, then hand on the
 * starts it owes.
 */
async function observePass(
  host: WorkflowHost,
  observation: WakeObservation,
  reportSet: ReturnType<typeof eventSetReporter>,
  owed: Set<string>,
  json: boolean,
  errors: string[]
): Promise<boolean> {
  const reports = await observation.observer.pass(new Date());
  let ok = await reportSet(errors);
  for (const observed of reports) {
    const { started, unread } = await owedStarts(host, observed, owed);
    const error = [observed.error ?? [], unread].flat().join('; ') || undefined;
    if (error !== undefined) errors.push(`${observed.source}: ${error}`);
    ok = (await reportObserved({ ...observed, error }, started, json)) && ok;
  }
  return (await drainOwed(host, observation, owed, json, errors)) && ok;
}

async function reportObserved(
  report: ObservedSourceReport,
  started: number,
  json: boolean
): Promise<boolean> {
  const {
    source,
    cause,
    waits,
    labels,
    openedIssues,
    reads,
    conflicts,
    unserved,
    unservedBindings,
    error,
  } = report;
  const ok = error === undefined;
  if (json)
    await writeJsonLine({
      ok,
      action: 'observe',
      source,
      cause,
      waits,
      labels,
      openedIssues,
      reads,
      started,
      conflicts,
      unserved,
      unservedBindings,
      ...(ok ? {} : { error }),
    });
  else {
    console.log(
      `observe ${source} (${cause}): ${String(waits)} wait(s), ${String(labels)} label(s), ${openedIssues ? `${String(openedIssues)} opened-issue read(s), ` : ''}${String(reads)} read(s), ${String(started)} start(s)${conflicts ? `, ${String(conflicts)} conflicting deliveries` : ''}${ok ? '' : `; ${error}`}`
    );
    for (const { wait, reason } of unserved)
      console.log(
        `  not observed: ${wait.event} about ${waitAboutText(wait.about)} on ${wait.itemKey} from ${wait.workflowName}: ${reason}`
      );
    for (const { bindingId, reason } of unservedBindings)
      console.log(`  not observed: binding ${bindingId}: ${reason}`);
  }
  return ok;
}

/**
 * Hand the starts observation recorded to their executors, host by host. A met wait is
 * closed when its receipt is recorded, so a later pass never observes it again: a host
 * whose drain fails stays owed and is drained again on this process's next pass. Every wake
 * pass also drains the hosts this install's trigger files name (`wakePass`), but a source
 * binding's host is named in the source configuration and may be in no trigger file, so
 * observation drains its own. A drain that leaves a start queued at capacity succeeds, and
 * a run that frees the slot may end in a process that does not drain this host, such as
 * this watch's own resume. So each pass also owes the hosts of the label starts it observes
 * again: while the label is on its item, a start queued at capacity is admitted on the pass
 * after its slot frees, in this watch or in one started after it.
 */
async function drainOwed(
  host: WorkflowHost,
  observation: WakeObservation,
  owed: Set<string>,
  json: boolean,
  errors: string[] = []
): Promise<boolean> {
  let ok = true;
  for (const hostId of [...owed]) {
    try {
      await drainResourceStartHost({
        ...host,
        hostId,
        startAdmitted: requestId => observation.dispatch(requestId, hostId),
      });
      owed.delete(hostId);
    } catch (drainError) {
      ok = false;
      const error = `host '${hostId}' drain failed: ${errorMessage(drainError)}`;
      const hint = `A running watch retries it on its next pass; otherwise run archon trigger drain --host ${hostId}.`;
      errors.push(error);
      if (json) await writeJsonLine({ ok, action: 'observe', drain: hostId, error, hint });
      else console.error(`observe: ${error}. ${hint}`);
    }
  }
  return ok;
}

/** What the two loops of one `wake` share: whether it is stopping, and a sleep stop ends. */
interface WakeControl {
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
  /**
   * Whether the installed engine changed since the watch loaded it. Either loop checks it
   * before each pass; the first to see a change reports it once and stops both, so no pass
   * of either starts on old code.
   */
  engineMoved(): Promise<boolean>;
  /** Whether `engineMoved` has seen a change, without checking again. */
  moved(): boolean;
  /**
   * Whether the watch must stop for a file it follows: the wake job was removed or replaced,
   * or an env file it loaded changed; reported and stopped as above. The
   * job starts a new watcher on its interval, which loads the files again. A watch that
   * follows no job is not restarted by anything, so it does not stop on an env change: it
   * warns once per change, naming the file, and keeps the env it loaded.
   */
  watchedChanged(): Promise<boolean>;
}

/** A stop flag for both loops, sleeps that a stop ends at once, and the engine check. */
function wakeControl(
  loaded: string | undefined,
  job: FollowedWakeJob | undefined,
  env: WatchedEnvFile[],
  json: boolean
): { control: WakeControl; stop: () => void } {
  let stopped = false;
  let moved = false;
  let changed = false;
  const sleeps = new Set<() => void>();
  const stop = (): void => {
    stopped = true;
    for (const done of [...sleeps]) done();
  };
  return {
    control: {
      engineMoved: async () => {
        if (moved) return true;
        const change = movedEngine(loaded);
        if (loaded === undefined || change === undefined) return false;
        moved = true;
        stop();
        await reportEngineChanged(loaded, change.current, json);
        return true;
      },
      moved: () => moved,
      watchedChanged: async () => {
        if (changed) return true;
        const file = envChange(env);
        const change = job && wakeJobChange(job, file);
        if (change) {
          changed = true;
          stop();
          if (json) await writeJsonLine({ ok: true, action: 'wake', ...change });
          else console.log(`wake: ${change.stop} (${change.path}), stopping`);
          return true;
        }
        if (file === undefined) return false;
        // No job follows this watch to restart it. The changed file becomes the baseline
        // before any await, so the two loops, which both check, warn once for this change, and
        // the next change to the file warns again.
        env[env.findIndex(entry => entry.path === file.path)] = file;
        if (json) {
          const { stop: warning, path } = envChanged(file);
          await writeJsonLine({ ok: true, action: 'wake', warning, path });
        } else
          console.log(
            `wake: env changed (${file.path}); runs this watch resumes keep the env it loaded at start, restart it to load the new one`
          );
        return false;
      },
      stopped: () => stopped,
      sleep: ms =>
        new Promise<void>(resolve => {
          const done = (): void => {
            clearTimeout(timer);
            sleeps.delete(done);
            resolve();
          };
          const timer = setTimeout(done, ms);
          sleeps.add(done);
        }),
    },
    stop,
  };
}

/** How often a watch makes an observation pass, and how often between them it asks for one. */
const OBSERVE_PASS_SECONDS = 5;

/**
 * Sleep until the next observation pass: `OBSERVE_PASS_SECONDS`, or less when a delivery rang
 * or a wait opened. When that cannot be asked, the pass goes ahead and reports what is wrong.
 */
async function untilNextPass(observer: ItemWaitObserver, control: WakeControl): Promise<void> {
  for (let second = 0; second < OBSERVE_PASS_SECONDS; second++) {
    await control.sleep(1_000);
    if (control.stopped() || (await observer.rung(new Date()).catch(() => true))) return;
  }
}

/**
 * Observation's own loop. It runs beside the continuation loop, not inside it, because a
 * continuation pass awaits every resumed run to its end: a run that takes twenty minutes
 * must not hold the waits it is not part of for twenty minutes. A one-shot wake observes
 * once.
 */
async function observeLoop(
  host: WorkflowHost,
  observation: WakeObservation | undefined,
  watch: boolean,
  json: boolean,
  control: WakeControl,
  record: ReturnType<typeof lastPassRecorder> = async () => undefined
): Promise<boolean> {
  if (!observation) return true;
  // Hosts whose observed starts are not yet handed on; see `drainOwed`.
  const owed = new Set<string>();
  const reportSet = eventSetReporter(observation, watch, json);
  let ok = true;
  do {
    if ((await control.engineMoved()) || (await control.watchedChanged())) break;
    const errors: string[] = [];
    let passOk = false;
    try {
      passOk = await observePass(host, observation, reportSet, owed, json, errors);
    } catch (error) {
      errors.push(errorMessage(error));
      if (json) await writeJsonLine({ ok: false, action: 'observe', error: errorMessage(error) });
      else console.error(`observe: ${errorMessage(error)}`);
    }
    ok = passOk && ok;
    await record('observe', passOk, errors);
    if (!watch || control.stopped()) break;
    await untilNextPass(observation.observer, control);
  } while (!control.stopped());
  await observation.stop();
  return ok;
}

/**
 * Drain every host this install serves (`drainInstallHosts`), returning each failure as
 * redacted text for the pass's one result.
 */
async function drainPass(host: WorkflowHost): Promise<string[]> {
  let failures: { hostId?: string; error: unknown }[];
  try {
    ({ failures } = await drainInstallHosts(host, {
      // Loaded only when a start is admitted, so a pass that admits nothing pays nothing.
      dispatch: async (requestId, hostId) =>
        (await import('../utils/spawn-admitted')).spawnAdmitted(host, requestId, hostId),
    }));
  } catch (error) {
    failures = [{ error }];
  }
  return failures.map(
    failure =>
      `${failure.hostId === undefined ? '' : `draining host ${failure.hostId}: `}${drainFailureReasons([failure.error])}`
  );
}

/** A pass whose continuation scan threw: one failed result, with the pass's drain errors. */
async function reportPassError(
  error: unknown,
  drainErrors: readonly string[],
  json: boolean
): Promise<void> {
  if (json)
    await writeJsonLine({
      ok: false,
      action: 'wake',
      error: errorMessage(error),
      ...drainFields(drainErrors),
    });
  else {
    console.error(`wake: ${errorMessage(error)}`);
    printDrainErrors('wake', drainErrors);
  }
}

/**
 * One wake pass, reported as one result: try to admit the due continuations, then drain
 * this install's hosts, then await the continuations' settlement. Admission goes first so a
 * paused run that is due takes a freed slot before a queued new start does, as admission
 * orders them everywhere else; the drain does not wait for those runs to finish. The drain
 * still runs when the continuation scan throws, so a start whose admitter died waits one
 * pass at most. A report that throws becomes the pass's failed result, as before.
 */
async function wakePass(
  host: WorkflowHost,
  json: boolean,
  errors: string[] = []
): Promise<boolean> {
  // Deferred cleanup runs only after the pass is reported, as `admit` requires.
  const cleanups: (() => Promise<void>)[] = [];
  let drainErrors: string[] | undefined;
  try {
    const outcomes = await wakeDueWorkflowContinuations(
      host.deps.store,
      new Date(),
      (run, cursor) => admit(host, run, cursor, cleanup => cleanups.push(cleanup))
    );
    // Drained once admission was attempted, before settlement is awaited: a resumed run
    // may take half an hour, and a queued start must not wait for it to finish.
    drainErrors = await drainPass(host);
    errors.push(...drainErrors);
    const settled = await Promise.all(outcomes.map(settle));
    const ok = await report('wake', settled, json, drainErrors);
    if (!ok && errors.length === 0)
      errors.push('a continuation failed; archon workflow runs shows which');
    return ok;
  } catch (error) {
    // A scan that threw has not drained yet; a settlement or report that threw already has.
    if (drainErrors === undefined) {
      drainErrors = await drainPass(host);
      errors.push(...drainErrors);
    }
    errors.push(errorMessage(error));
    await reportPassError(error, drainErrors, json);
    return false;
  } finally {
    await Promise.all(cleanups.map(cleanup => cleanup()));
  }
}

async function wake(
  host: WorkflowHost,
  args: string[],
  values: Values,
  json: boolean,
  observation?: WakeObservation
): Promise<number> {
  if (args.length) throw new Error('Usage: archon workflow wake [--watch] [--json]');
  const loaded = await loadedEngine(values.watch === true, json);
  const job = await followedWakeJob(values.watch === true, loaded);
  const record = lastPassRecorder(job);
  const { control, stop } = wakeControl(loaded, job, watchedEnv(values.watch === true), json);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let ok = true;
  let observedOk = true;
  let retainedOk = true;
  const retaining =
    values.watch === true ? (await startRetentionLoop(host, json, control, record)).done : true;
  const observing = observeLoop(host, observation, values.watch === true, json, control, record);
  try {
    do {
      // Checked before every pass, so an update during the sleep never gets
      // another pass on the old engine.
      if ((await control.engineMoved()) || (await control.watchedChanged())) break;
      const errors: string[] = [];
      const passOk = await wakePass(host, json, errors);
      await record('wake', passOk, errors);
      // A wake no job started records its passes apart, so attention can tell one passes.
      if (job === undefined)
        await recordWakePass(values.watch === true ? 'watch' : 'once', passOk, errors).catch(
          (error: unknown) => {
            createLogger('cli.wake').warn({ err: error }, 'wake.waker_pass_record_failed');
          }
        );
      ok = passOk && ok;
      if (!values.watch || control.stopped()) break;
      await control.sleep(WAKE_PASS_INTERVAL_MS);
    } while (!control.stopped());
  } finally {
    // The observation loop ends with this one, after the pass it is in.
    stop();
    observedOk = await observing;
    retainedOk = await retaining;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return wakeExitCode(values.watch === true, control.moved(), [ok, observedOk, retainedOk]);
}

/**
 * 75 when the engine changed under the watch, so its supervisor restarts it. A watch ends
 * only when it is told to stop (a signal, or for the installed job's watch its job removed or
 * replaced, or its env file changed), which is not a failure: its failed passes are in its record. A one-shot wake
 * exits 1 when its pass failed.
 */
function wakeExitCode(watch: boolean, engineMoved: boolean, passes: readonly boolean[]): number {
  if (engineMoved) return WAKE_ENGINE_CHANGED_EXIT;
  if (watch) return 0;
  return passes.every(Boolean) ? 0 : 1;
}

/** Routed here by `workflow wake schedule`; it lives apart so `trigger check` can read the job. */
export { workflowWakeScheduleCommand } from './wake-schedule';
