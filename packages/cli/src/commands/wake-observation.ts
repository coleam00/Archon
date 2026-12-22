/**
 * Builds what `workflow wake` observes from `ARCHON_WEBHOOK_SOURCES`. Kept apart from the
 * route so the route stays a thin mapping onto commands; loaded only by `wake` and by
 * `trigger check`, which reports what nothing watches.
 */
import { z } from '@hono/zod-openapi';
import { isObservedOnlyEvent } from '@archon/forge';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { SourceEntry } from '@archon/core/workflows/source-config-file';
import type { WebhookSourcePluginHost } from '@archon/core/workflows/source-plugins';
import {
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
import type { WakeObservation } from './workflow-continuations';

/** The sources among `sources` that declare `observe`, loaded as `wake` loads them. */
async function observingHost(
  host: WorkflowHost,
  sources: readonly SourceEntry[]
): Promise<WebhookSourcePluginHost> {
  const [{ loadWebhookSourceEntries }, { sourceBells }, { bundledSourcePlugins }] =
    await Promise.all([
      import('@archon/core/workflows/source-plugins'),
      import('@archon/core/db/source-bells'),
      import('@archon/adapters/sources/bundled'),
    ]);
  const { store } = host.deps;
  return loadWebhookSourceEntries(
    sources,
    {
      acceptReceipt: input => store.acceptStartReceipt(input),
      isKnownUser: async id => (await host.records.users.getUserById(id)) !== null,
      hasDeliveryReceipt: (sourceInstanceId, deliveryId) =>
        store.hasStartReceiptForDelivery(sourceInstanceId, deliveryId),
      getReceipt: id => store.getStartReceipt(id),
      bells: sourceBells,
    },
    // Wake receives no webhooks: a source that does not observe is never loaded here, and one
    // that does needs no webhook secret.
    { observingOnly: true, bundled: bundledSourcePlugins }
  );
}

/**
 * The sources file `trigger check` reads. Without ARCHON_WEBHOOK_SOURCES here, the file the
 * installed job's watcher last loaded: install passes the installing shell's file to the job
 * with `--sources`.
 */
async function checkedSourcesPath(): Promise<string | undefined> {
  const recorded = await readWakeLastPass(wakeLastPassPath());
  return (
    process.env.ARCHON_WEBHOOK_SOURCES ||
    (recorded.kind === 'read' ? recorded.pass.sources : undefined)
  );
}

/**
 * What `trigger check` reports about observation: `observing` (`observingReport`) and
 * `unobservedWakes` (`unobservedWakesIn`). Both are built from one read of the sources file,
 * so an edit to it during a check cannot leave them describing different files.
 */
export async function checkedObservation(host: WorkflowHost, schedules: NativeScheduleOptions) {
  const configPath = await checkedSourcesPath();
  if (!configPath) return { observing: undefined, unobservedWakes: [] };
  const { readSourceConfig } = await import('@archon/core/workflows/source-config-file');
  const { sources } = await readSourceConfig(configPath);
  return {
    unobservedWakes: unobservedWakesIn(sources),
    observing: await observingReport(host, schedules, sources),
  };
}

const wakeBindingSchema = z.object({
  bindingId: z.string(),
  selector: z.object({ kind: z.string() }),
  wake: z.object({}).passthrough(),
});
const sourceBindingsSchema = z.object({ bindings: z.array(z.unknown()) });

/**
 * The wake bindings on a source without `observe` whose event no forge sends, such as
 * settled checks: only observing delivers it, so their waits go overdue. A source's config
 * is its plugin's, so a binding not in the forge shape is skipped.
 */
function unobservedWakesIn(
  sources: readonly SourceEntry[]
): { source: string; bindingId: string; reason: string }[] {
  const found: { source: string; bindingId: string; reason: string }[] = [];
  for (const source of sources) {
    if (source.observe !== undefined) continue;
    const config = sourceBindingsSchema.safeParse(source.config);
    for (const raw of config.success ? config.data.bindings : []) {
      const binding = wakeBindingSchema.safeParse(raw);
      if (!binding.success || !isObservedOnlyEvent(binding.data.selector.kind)) continue;
      found.push({
        source: source.sourceInstanceId,
        bindingId: binding.data.bindingId,
        reason: `no forge sends ${binding.data.selector.kind}: only a source with observe delivers it`,
      });
    }
  }
  return found;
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
 * The sources that observe and whether this
 * host's scheduler runs the wake watcher that reads them; `undefined` when none observes.
 * A report, not a problem: a server started with ARCHON_WEBHOOK_SOURCES observes too, and
 * check cannot tell whether one runs for this install.
 */
async function observingReport(
  host: WorkflowHost,
  schedules: NativeScheduleOptions,
  entries: readonly SourceEntry[]
) {
  const sources = (await observingHost(host, entries)).observing.map(source => ({
    source: source.sourceInstanceId,
    everySeconds: source.everySeconds,
    labels: source.labels,
    openedIssues: source.openedIssues,
    unservedBindings: source.unservedBindings,
  }));
  if (sources.length === 0) return undefined;
  const server = `an Archon server started with ARCHON_WEBHOOK_SOURCES runs for this install`;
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
          sources,
          watcher,
          unwatched: true,
          fix: `${broken}. Until then these sources are observed only while a watcher that started earlier is still running, or while ${server}.`,
        };
      const seen = await registeredWatcher(target, watcher);
      return {
        sources,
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
      sources,
      watcher,
      unwatched: true,
      fix: `Nothing on this host's scheduler runs archon workflow wake --watch, so these sources are observed only while ${server}. Run ${install}.`,
    };
  } catch (error) {
    if (!(error instanceof NativeScheduleUnsupportedError)) throw error;
    return {
      sources,
      watcher: { supported: false },
      unwatched: true,
      fix: `This host has no scheduler Archon can install the wake watcher with, so these sources are observed only while archon workflow wake --watch runs under a supervisor of your own, or while ${server}.`,
    };
  }
}

/**
 * What `workflow wake` observes: the sources in `ARCHON_WEBHOOK_SOURCES` that declare
 * `observe`, or nothing when none does.
 */
export async function wakeObservation(
  host: WorkflowHost,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<WakeObservation | undefined> {
  const configPath = process.env.ARCHON_WEBHOOK_SOURCES;
  if (!configPath) return undefined;
  const { readSourceConfig } = await import('@archon/core/workflows/source-config-file');
  const sources = await observingHost(host, (await readSourceConfig(configPath)).sources);
  const [{ createItemWaitObserver }, { hostSourceForgeReader }] = await Promise.all([
    import('@archon/core/workflows/source-plugins'),
    import('@archon/adapters/forge/source-forge-reader'),
  ]);
  const observer = createItemWaitObserver({
    sources,
    store: host.deps.store,
    forge: hostSourceForgeReader(forgeTrustedEnv, process.env),
  });
  if (!observer) return undefined;
  const { spawnAdmitted } = await import('../utils/spawn-admitted');
  return { observer, dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId) };
}
