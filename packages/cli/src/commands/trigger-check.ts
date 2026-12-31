/** `archon trigger check`: what every binding this install can start would do, read only. */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { getTriggersPath, readOnBindings, type OnBinding } from '@archon/core/workflows/run-ended';
import { runEndedTriggerCheck } from '@archon/core/workflows/run-ended-checks';
import {
  bindingFix,
  readClockBindings,
  readUnknownTriggerKeys,
} from '@archon/core/workflows/trigger-files';
import { runEndedStops } from '@archon/core/workflows/run-ended-stops';
import { asksSettledTriggerCheck } from '@archon/core/workflows/asks-settled';
import { runFailedTriggerCheck } from '@archon/core/workflows/run-failed-checks';
import { type BindingCheck, knownUserIn } from '@archon/core/workflows/binding-acceptance';
import { withOneDefinitionsRead } from '@archon/core/workflows/definition-source';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { checkFireBindings } from '../triggers/fire-binding-check';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { type EventsRead, readEvents } from '@archon/core/workflows/events-read';
import { WAKE_PASS_INTERVAL_MS } from '@archon/core/workflows/wake-last-pass';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';

/**
 * List every trigger binding this install can start, reading only, and check that its
 * started workflow accepts its inputs as a start would. Bindings with `on`: for run-ended,
 * the ended workflow declares the outcome and every input the binding reads from it; for
 * asks-settled, the asking workflow declares `returns.asks` and every input the
 * binding reads; for run-failed, the failed workflow declares every input the binding reads.
 * A binding with a problem refuses only its own starts, and is listed with its `fix`: what
 * removes or reconciles it, or, when a problem has a remedy of its own (its base's remote could
 * not be read, or this install does not know its run-as user, `bindingRefusal`), that remedy.
 * It also reports a missing `launch.cwd`, a run-ended binding that starts the workflow that
 * ended, and two files that start the same stage. Each file with `on` or `clock` that does not
 * read (or that shares its source with another of its form) is listed under `unread`, with why
 * and the command that fixes it, and fails
 * the check. Every other binding, including installed timers' config files
 * wherever they live, is listed under `bindings` (`checkFireBindings`), and so is each installed
 * timer whose file has no `schedule`, which fails the check. `events` is what
 * `archon event list` reads, with the wake job that observes under `wakeJob`: a source or
 * binding file that does not load, an old sources file still named, and a running watcher that
 * runs another set than the files hold each fail the check. `stops`
 * lists the outcomes after which an item would stop (`runEndedStops`), and fails nothing.
 * `unknownKeys` lists each file in the triggers directory with top-level keys this binary ignores,
 * as a warning that fails nothing.
 *
 * `directoryExists` is false when the triggers directory is missing (one that cannot be read
 * fails the check with its error), and `counts` counts the `on` bindings by kind. When none is
 * registered, one plain line on stderr says so, telling a missing directory from an empty one.
 * That passes, since an install may have none on purpose; `requireBindings` makes it fail with
 * that line as its failure instead. A failing check returns 1 after its report; it throws only
 * when it cannot report at all.
 */
export async function checkTriggers(
  host: WorkflowHost,
  schedules: NativeScheduleOptions,
  /** `settleMs` is how long a running watcher gets to read a file just changed. */
  options: { requireBindings: boolean; settleMs?: number }
): Promise<PlainExit> {
  const triggersPath = getTriggersPath();
  const directory = await readOnBindings(triggersPath);
  const { bindings } = directory;
  const clock = await readClockBindings(triggersPath);
  const unread = [...directory.unread, ...clock.unread].map(({ file, reason, fix }) => ({
    file,
    reason,
    fix,
  }));
  // The file store has no items, so a binding with `on` can never start anything there.
  if (host.deps.credentialStore === 'files' && bindings.length > 0)
    throw new FileStoreUnsupportedError(
      `Run-ended, run-failed and asks-settled triggers (${bindings.map(entry => entry.file).join(', ')})`
    );
  // One read of each base and project for the whole check, not one per binding.
  const deps = withOneDefinitionsRead({
    ...host.deps,
    projectKeyOf: (cwd: string) => registeredProjectKeyForPath(cwd, host.records.codebases),
    projectOf: (cwd: string) => registeredProjectForPath(cwd, host.records.codebases),
    isKnownUser: knownUserIn(host.records.users),
    githubDeps: () => host.deps,
  });
  const runEnded = bindings.filter(entry => 'runEnded' in entry);
  const runFailed = bindings.filter(entry => 'runFailed' in entry);
  const asksSettled = bindings.filter(entry => 'asksSettled' in entry);
  const runEndedChecks = await runEndedTriggerCheck(runEnded, deps);
  const runFailedChecks = await runFailedTriggerCheck(runFailed, deps);
  const asksSettledChecks = await asksSettledTriggerCheck(asksSettled, deps);
  const listed = (entry: OnBinding, { problems, fix }: BindingCheck) => ({
    file: entry.file,
    sourceInstanceId: entry.sourceInstanceId,
    bindingId: entry.binding.bindingId,
    hostId: entry.binding.hostId,
    ...('runEnded' in entry
      ? { runEnded: entry.runEnded }
      : 'runFailed' in entry
        ? { runFailed: entry.runFailed }
        : { asksSettled: entry.asksSettled }),
    workflowName: entry.binding.launch.workflowName,
    cwd: entry.binding.launch.cwd,
    problems,
    // What fixes a binding that cannot start, such as one whose started workflow is gone,
    // unless the check says the binding is not what is broken.
    ...(problems.length > 0 ? { fix: fix ?? bindingFix(entry) } : {}),
  });
  const fire = await checkFireBindings(deps, schedules, new Set(unread.map(({ file }) => file)));
  const unknownKeys = await readUnknownTriggerKeys(triggersPath);
  const observation = await import('./wake-observation');
  const events = await settledEvents(
    async () =>
      readEvents(
        {
          bundled: bundledSourcePlugins,
          codebases: host.records.codebases,
          store: host.deps.store,
        },
        await observation.wakeJobSourcesUses(schedules)
      ),
    options.settleMs ?? 2 * WAKE_PASS_INTERVAL_MS
  );
  const checked = {
    runEnded: runEnded.map((entry, index) => listed(entry, runEndedChecks[index])),
    runFailed: runFailed.map((entry, index) => listed(entry, runFailedChecks[index])),
    asksSettled: asksSettled.map((entry, index) => listed(entry, asksSettledChecks[index])),
    bindings: fire.checked,
  };
  await writeJsonLine({
    directory: triggersPath,
    directoryExists: directory.exists,
    counts: {
      runEnded: runEnded.length,
      runFailed: runFailed.length,
      asksSettled: asksSettled.length,
    },
    // A standalone check has no item, so it cannot know an item's landing branch.
    definitions:
      "Each binding is checked against the definitions a start without an item reads: the binding's base, else its project's default branch, as fetched now by the binding's run-as user, with the launch checkout's uncommitted changes on top. A start on an item reads the definitions of its own launch, so a binding with a problem here refuses its own starts.",
    // So a clean check is not read as a promise that a start is accepted.
    notChecked:
      'The check does not look at what needs a live credential or a forge: the forge access a pack requires, and the pull request that a start with checkout: pr-head reads. Nor does it look up the run-as user of a rule under events. A start can still be refused for each.',
    // Each starts nothing, and fails nothing else.
    unread,
    ...checked,
    // Not a problem: the exit status ignores it, and attention lists such an item.
    stopsExplained:
      'Outcomes of the workflows the bindings above name, started by any of them or ended or asking in an on binding, that do not end the item (returns.ends) and that no run-ended file without problems binds to a step on the item itself (a linked file starts on other items, and a file that starts a workflow declaring observes: true starts no step), of a workflow that is a step of its item (not observes: true). A run on an item that ends in one stops the item, and `archon workflow attention` lists it as stopped; `unless` names the asks or waits the workflow can leave instead, and then it stops only when the run leaves none.',
    stops: await runEndedStops([...bindings, ...fire.readable], deps),
    events: {
      ...events,
      // Not a problem: archon serve observes too.
      ...(events.sources.some(({ everySeconds }) => everySeconds !== null)
        ? { wakeJob: await observation.wakeWatcherReport(schedules) }
        : {}),
    },
    ...(unknownKeys.length > 0 ? { unknownKeys } : {}),
  });
  await warnUnknownKeys([...unknownKeys, ...events.unknownKeys]);
  const none =
    bindings.length > 0 || unread.length > 0
      ? undefined
      : noBindingsLine(triggersPath, directory.exists);
  // With --require-bindings the same line is the error, so it is said once.
  if (none !== undefined && !options.requireBindings) await writeStderr(`${none}\n`);
  const broken = [
    ...checked.runEnded,
    ...checked.runFailed,
    ...checked.asksSettled,
    ...checked.bindings,
  ].filter(entry => entry.problems.length > 0).length;
  // One line naming every reason the check fails, so a broken fire-only file does not hide
  // that no `on` binding is registered. The report is already printed, so the check returns
  // its status rather than throwing: a thrown error would add a second document under --json.
  const failures = [
    ...(unread.length > 0
      ? [`${String(unread.length)} trigger file(s) do not read; see "unread" above.`]
      : []),
    ...(broken > 0
      ? [`${String(broken)} trigger binding(s) have problems; see "problems" above.`]
      : []),
    ...eventFailures(events),
    ...(none !== undefined && options.requireBindings
      ? [`${none} --require-bindings asks for at least one.`]
      : []),
  ];
  if (failures.length === 0) return 0;
  await writeStderr(`${failures.join(' ')}\n`);
  return 1;
}

/** Says that nothing hands an item on, telling an empty directory from a missing one. */
function noBindingsLine(triggersPath: string, exists: boolean): string {
  return exists
    ? `No run-ended, run-failed or asks-settled binding in ${triggersPath} (0 of each); nothing starts a stage when a run on an item ends, fails or has its asks settled.`
    : `No trigger directory at ${triggersPath}: no run-ended, run-failed or asks-settled binding is registered, so nothing starts a stage when a run on an item ends, fails or has its asks settled.`;
}

/**
 * The events as they stand, once each running watcher has had two passes to read a file just
 * changed: a check right after an edit must not report a watcher that is about to take it.
 */
async function settledEvents(
  read: () => Promise<EventsRead>,
  settleMs: number
): Promise<EventsRead> {
  const until = Date.now() + settleMs;
  for (;;) {
    const events = await read();
    const settled = watcherFailures(events).length === 0;
    if (settled || Date.now() >= until) return events;
    await Bun.sleep(1_000);
  }
}

/** Each running watcher that runs another set than the one configured, and how it differs. */
function watcherFailures({ watchers, olderWakers }: EventsRead): string[] {
  return [
    ...watchers.flatMap(({ name, standing, differences, record }) =>
      standing === 'running' && differences.length > 0
        ? [
            `${name} runs another set of event files than the one configured: ${differences.join('; ')}. Restart it; if no such process runs, delete ${record}.`,
          ]
        : []
    ),
    ...olderWakers.map(
      ({ pid }) =>
        `A waker (pid ${String(pid)}) runs an older Archon, which does not read the event files; restart it.`
    ),
  ];
}

/** Why the events fail the check, each naming what fixes it. */
function eventFailures(events: EventsRead): string[] {
  return [
    ...[...events.faults, ...events.oldSources].map(({ reason, fix }) => `${reason}. Fix: ${fix}.`),
    ...watcherFailures(events),
  ];
}

/** A warning per file, never a failure: a newer binary's file must not refuse runs on this one. */
async function warnUnknownKeys(found: readonly { file: string; keys: string[] }[]): Promise<void> {
  for (const { file, keys } of found)
    await writeStderr(
      `warning: ${file} has top-level ${keys.length === 1 ? 'key' : 'keys'} ${keys.map(key => `'${key}'`).join(', ')} that this binary does not read and ignores; a misspelled key such as 'schedul' or 'onn' leaves the binding without it.\n`
    );
}
