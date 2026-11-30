/**
 * Builds what `workflow wake` observes from `ARCHON_WEBHOOK_SOURCES`. Kept apart from the
 * route so the route stays a thin mapping onto commands; loaded only by `wake` and by
 * `trigger check`, which reports what nothing watches.
 */
import { z } from '@hono/zod-openapi';
import { isObservedOnlyEvent } from '@archon/forge';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type {
  ObservingSource,
  WebhookSourcePluginHost,
} from '@archon/core/workflows/source-plugins';
import {
  inspectNativeScheduleRegistrationTargets,
  NativeScheduleUnsupportedError,
  type NativeScheduleOptions,
  type NativeScheduleTarget,
} from '../triggers/native-schedule';
import { readWakeLastPass, wakeLastPassPath } from '@archon/core/workflows/wake-last-pass';
import {
  describeWakeLastPass,
  WAKE_SCHEDULE_INSTALL_COMMAND,
  workflowWakeScheduleTargets,
} from './wake-schedule';
import type { WakeObservation } from './workflow-continuations';

/**
 * The sources in `ARCHON_WEBHOOK_SOURCES` that declare `observe`, loaded as `wake` loads
 * them; `undefined` when the variable is not set.
 */
async function loadObservingSources(
  host: WorkflowHost,
  configPath = process.env.ARCHON_WEBHOOK_SOURCES
): Promise<WebhookSourcePluginHost | undefined> {
  if (!configPath) return undefined;
  const [{ loadWebhookSourcePlugins }, { bundledSourcePlugins }] = await Promise.all([
    import('@archon/core/workflows/source-plugins'),
    import('@archon/adapters/sources/bundled'),
  ]);
  const { store } = host.deps;
  return loadWebhookSourcePlugins(
    configPath,
    {
      acceptReceipt: input => store.acceptStartReceipt(input),
      isKnownUser: async id => (await host.records.users.getUserById(id)) !== null,
      hasDeliveryReceipt: (sourceInstanceId, deliveryId) =>
        store.hasStartReceiptForDelivery(sourceInstanceId, deliveryId),
      getReceipt: id => store.getStartReceipt(id),
    },
    // Wake receives no webhooks: a source that does not observe is never loaded here.
    { observingOnly: true, bundled: bundledSourcePlugins }
  );
}

/**
 * The sources file `trigger check` reads. Without ARCHON_WEBHOOK_SOURCES here, the file the
 * installed job's watcher last loaded: install passes the installing shell's file to the job
 * with `--sources`.
 */
async function checkedSourcesPath(target?: NativeScheduleTarget): Promise<string | undefined> {
  const recorded = await readWakeLastPass(wakeLastPassPath(target));
  return (
    process.env.ARCHON_WEBHOOK_SOURCES ||
    (recorded.kind === 'read' ? recorded.pass.sources : undefined)
  );
}

/** The sources that observe, as `trigger check` reports them; none when nothing observes. */
async function observingSources(
  host: WorkflowHost,
  target?: NativeScheduleTarget
): Promise<readonly ObservingSource[]> {
  return (await loadObservingSources(host, await checkedSourcesPath(target)))?.observing ?? [];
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
export async function unobservedWakes(
  schedules: NativeScheduleOptions
): Promise<{ source: string; bindingId: string; reason: string }[]> {
  const { target } = await selectedWakeTarget(schedules);
  const configPath = await checkedSourcesPath(target);
  if (!configPath) return [];
  const { readSourceConfig } = await import('@archon/core/workflows/source-config-file');
  const found: { source: string; bindingId: string; reason: string }[] = [];
  for (const source of (await readSourceConfig(configPath)).sources) {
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
 * never read as no pass.
 */
async function registeredWatcher(
  target: NativeScheduleTarget,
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
    ...(!lastPass.ok || lastPass.lastFailure
      ? {
          problem: `The wake watcher runs, but ${describeWakeLastPass(lastPass).replace(/^Its/, 'its')}`,
        }
      : {}),
  };
}

/**
 * The sources that observe (event bindings on an install with no webhooks) and whether this
 * host's scheduler runs the wake watcher that reads them; `undefined` when none observes.
 * A report, not a problem: a server started with ARCHON_WEBHOOK_SOURCES observes too, and
 * check cannot tell whether one runs for this install.
 */
async function selectedWakeTarget(schedules: NativeScheduleOptions) {
  const targets = await workflowWakeScheduleTargets(schedules);
  const selected =
    targets.length === 1
      ? undefined
      : await inspectNativeScheduleRegistrationTargets(targets, schedules);
  return { targets, selected, target: selected?.target ?? targets[0] };
}

export async function observingReport(host: WorkflowHost, schedules: NativeScheduleOptions) {
  const { targets, selected, target } = await selectedWakeTarget(schedules);
  const sources = (await observingSources(host, target)).map(source => ({
    source: source.sourceInstanceId,
    everySeconds: source.everySeconds,
    labels: source.labels,
    openedIssues: source.openedIssues,
    unservedBindings: source.unservedBindings,
  }));
  if (sources.length === 0) return undefined;
  const server = `an Archon server started with ARCHON_WEBHOOK_SOURCES runs for this install`;
  try {
    const job =
      selected?.status ??
      (await inspectNativeScheduleRegistrationTargets(targets, schedules)).status;
    const watcher = { installed: job !== undefined, registered: job?.registered ?? false };
    if (watcher.registered) {
      const seen = await registeredWatcher(target, watcher);
      return {
        sources,
        watcher: seen.watcher,
        unwatched: false,
        ...(seen.problem === undefined ? {} : { problem: seen.problem }),
      };
    }
    return {
      sources,
      watcher,
      unwatched: true,
      fix: `Nothing on this host's scheduler runs archon workflow wake --watch, so these sources are observed only while ${server}. Run ${WAKE_SCHEDULE_INSTALL_COMMAND}.`,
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
 * What `workflow wake` observes for an install that receives no webhooks: the sources in
 * `ARCHON_WEBHOOK_SOURCES` that declare `observe`, or nothing when none does.
 */
export async function wakeObservation(
  host: WorkflowHost,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<WakeObservation | undefined> {
  const sources = await loadObservingSources(host);
  if (!sources) return undefined;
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
