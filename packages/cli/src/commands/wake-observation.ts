/**
 * What `workflow wake` observes, and what `trigger check` says of the wake watcher that would.
 * Kept apart from the route so the route stays a thin mapping onto commands.
 */
import { knownUserIn } from '@archon/core/workflows/binding-acceptance';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { EventWatcherKind } from '@archon/core/workflows/event-watchers';
import {
  type OldSourcesUse,
  oldSourcesNotices,
  oldSourcesPath,
  sourcesArgument,
} from '@archon/core/workflows/old-event-sources';
import {
  inspectInstalledSchedule,
  inspectNativeSchedule,
  NativeScheduleUnsupportedError,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { readWakeLastPass, wakeLastPassPath } from '@archon/core/workflows/wake-last-pass';
import {
  describeWakeJobHealth,
  describeWakeLastPass,
  showArchonCommands,
  WAKE_SCHEDULE_INSTALL_COMMAND,
  wakeJobRepair,
  workflowWakeScheduleTarget,
} from './wake-schedule';
import type { WakeObservation } from './wake-event-set';
import { createWebhookAddress, webhookAddressConfig } from './wake-webhook-address';

/** How the installed wake job's own command line names the old sources file, if it does. */
export async function wakeJobSourcesUses(
  schedules: NativeScheduleOptions = {}
): Promise<OldSourcesUse[]> {
  try {
    const installed = await inspectInstalledSchedule(workflowWakeScheduleTarget(), schedules);
    const path = sourcesArgument(installed?.job?.programArguments ?? []);
    return path === undefined ? [] : [{ by: 'argument', path }];
  } catch (error) {
    if (error instanceof NativeScheduleUnsupportedError) return [];
    throw error;
  }
}

/**
 * A registered wake watcher with the last pass it recorded. The job discards the watcher's
 * output, so its last pass is the one sign of a watcher that runs but fails every pass, for
 * example on a binding's unknown run-as user; a record that does not read is a problem too,
 * never read as no pass. A gap in which the watcher could not write its record
 * (`lastRecordFailure`) is not a problem: a record that holds it was written, so the gap is
 * over, and it stays in the record as history.
 */
async function registeredWatcher(
  target: ReturnType<typeof workflowWakeScheduleTarget>,
  watcher: { installed: boolean; registered: boolean }
) {
  const path = wakeLastPassPath(target);
  const recorded = await readWakeLastPass(path);
  if (recorded.kind === 'unreadable')
    return {
      watcher,
      problem: `The wake watcher runs, but its last-pass record ${path} could not be read: ${recorded.reason}`,
    };
  if (recorded.kind === 'none') return { watcher };
  const lastPass = recorded.pass;
  return {
    watcher: { ...watcher, lastPass },
    ...(!lastPass.ok || lastPass.lastFailure || lastPass.lastExit
      ? {
          problem: `The wake watcher runs, but ${describeWakeLastPass(lastPass).replace(/^Its/, 'its')}`,
        }
      : {}),
  };
}

/**
 * Whether this host's scheduler runs the wake watcher that reads the sources that observe. A
 * report, not a problem: `archon serve` observes too, and a watch may run under a supervisor
 * of the operator's own; the watchers that do run are in the event read.
 */
export async function wakeWatcherReport(schedules: NativeScheduleOptions) {
  const server = 'archon serve runs for this install';
  try {
    const target = workflowWakeScheduleTarget();
    const job = await inspectNativeSchedule(target, schedules);
    const watcher = { installed: job !== undefined, registered: job?.registered ?? false };
    if (job?.registered) {
      // A job stays loaded after its executable is gone, and its last recorded pass may have
      // succeeded, so the executable is checked first.
      const broken = describeWakeJobHealth(job, steps => ` ${showArchonCommands(steps)}`);
      if (broken !== undefined)
        return {
          watcher,
          unwatched: true,
          fix: `${broken}. Until then sources that observe are read only while a watcher that started earlier is still running, or while ${server}.`,
        };
      const seen = await registeredWatcher(target, watcher);
      return {
        watcher: seen.watcher,
        unwatched: false,
        ...(seen.problem === undefined ? {} : { problem: seen.problem }),
      };
    }
    // An installed job keeps its interval: a bare install would render another definition,
    // which install refuses.
    const install =
      job === undefined ? WAKE_SCHEDULE_INSTALL_COMMAND : showArchonCommands(wakeJobRepair(job));
    return {
      watcher,
      unwatched: true,
      fix: `Nothing on this host's scheduler runs archon workflow wake --watch, so sources that observe are read only while ${server}. Run ${install}.`,
    };
  } catch (error) {
    if (!(error instanceof NativeScheduleUnsupportedError)) throw error;
    return {
      watcher: { supported: false },
      unwatched: true,
      fix: `This host has no scheduler Archon can install the wake watcher with, so sources that observe are read only while archon workflow wake --watch runs under a supervisor of your own, or while ${server}.`,
    };
  }
}

/**
 * What `workflow wake` observes: every owned source that declares `observe`, as the files
 * stand at each pass and when a delivery to a watch's own address rings, the pull requests held items wait for, and the clock and attention rules. `sources` is a `--sources`
 * argument, which names the old file and reads nothing.
 */
export async function wakeObservation(
  host: WorkflowHost,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  { kind, sources: argument }: { kind: EventWatcherKind; sources?: string }
): Promise<WakeObservation> {
  const [
    { createItemWaitObserver, createWebhookSourceHost },
    { createEventSet },
    { eventWatcherRecorder },
    { sourceBells },
    { bundledSourcePlugins },
    { hostSourceForgeReader },
    { hostGitHubApp },
    { hostPullRequestReads },
    { readAwaitedPullRequests },
    { watchedRules },
  ] = await Promise.all([
    import('@archon/core/workflows/source-plugins'),
    import('@archon/core/workflows/event-set'),
    import('@archon/core/workflows/event-watchers'),
    import('@archon/core/db/source-bells'),
    import('@archon/adapters/sources/bundled'),
    import('@archon/adapters/forge/source-forge-reader'),
    import('@archon/core/github-auth/process-app'),
    import('@archon/adapters/pull-request-reader'),
    import('@archon/core/workflows/awaited-pull-requests'),
    import('@archon/core/workflows/watched-rules'),
  ]);
  const { store } = host.deps;
  const addressConfig = kind === 'once' ? undefined : webhookAddressConfig(process.env);
  const sources = createWebhookSourceHost(
    // Wake runs only the sources that observe, and needs their webhook secrets only when its
    // address is on.
    createEventSet({
      host: 'wake',
      bundled: bundledSourcePlugins,
      rings: addressConfig !== undefined && !('problem' in addressConfig),
    }),
    {
      acceptReceipt: input => store.acceptStartReceipt(input),
      isKnownUser: knownUserIn(host.records.users),
      hasDeliveryReceipt: (sourceInstanceId, deliveryId) =>
        store.hasStartReceiptForDelivery(sourceInstanceId, deliveryId),
      getReceipt: id => store.getStartReceipt(id),
      bells: sourceBells,
    }
  );
  await sources.events.refresh();
  const variable = oldSourcesPath();
  const notices = oldSourcesNotices([
    ...(variable === undefined ? [] : [{ by: 'variable' as const, path: variable }]),
    ...(argument === undefined ? [] : [{ by: 'argument' as const, path: argument }]),
  ]);
  const webhookAddress = addressConfig && createWebhookAddress(addressConfig, sources);
  const record = eventWatcherRecorder(kind, notices, undefined, () => webhookAddress?.state());
  const { spawnAdmitted } = await import('../utils/spawn-admitted');
  const openReads = hostPullRequestReads(() => host.deps, forgeTrustedEnv, process.env);
  return {
    observer: createItemWaitObserver({
      sources,
      store,
      forge: hostSourceForgeReader(hostGitHubApp, forgeTrustedEnv, process.env),
      record,
    }),
    events: sources.events,
    notices,
    webhookAddress,
    stop: async () => {
      await webhookAddress?.stop();
      await record.stop();
    },
    dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId),
    // A wake drains every host the trigger files name. One pass waits for no change.
    rules: await watchedRules(
      host,
      () => true,
      kind === 'once' ? undefined : store.subscribeAttention
    ),
    readPullRequests: () => readAwaitedPullRequests({ store, openReads }),
  };
}
