import { join } from 'node:path';
import { archonBuild } from '@archon/git/archon-build';
import { createLogger, getArchonHome } from '@archon/paths';
import { getFileStoreRoot } from '@archon/paths/archon-paths';
import {
  assertFileStoreConfiguration,
  loadStoreSelection,
} from '@archon/core/config/store-selection';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type {
  GitCredentialRunStore,
  GitCredentialSource,
} from '@archon/core/github-auth/git-credential-source';
import type { IGitHubAppAuthProvider } from '@archon/core';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StartedRun } from './install-hosts';
import { trackerExit } from './tracker-exit';
import {
  type LoadedEngine,
  loadedEngine,
  recordLoadedEngine,
} from '@archon/paths/engine-fingerprint';

/**
 * A host that executes workflows: it can start, resume or pause runs, so this process owes
 * the item tracker's exit pass. `preparesOnly` is a host that prepares starts with the forge
 * credential and hands each admitted run to a detached executor (`startWrittenStarts`). That
 * executor activates the tracker and makes the pass, so this process makes none. A command that
 * only reads a project's remote or forge takes it too (`createCliGithubDeps`).
 */
export interface CliWorkflowExecution {
  forgeTrustedEnv: NodeJS.ProcessEnv;
  preparesOnly?: true;
  /**
   * Told each run a run end in this process started: a start the ended run caused, or one its
   * drain admitted. A run end is awaited before the run settles, so a caller that awaited the
   * runs it executed has been told all of theirs.
   */
  onRunEndStarts?: (startedRuns: readonly StartedRun[]) => void;
}

/**
 * `executorHost` is set only in a `start execute --host <hostId>` process: a drain of
 * that host handed it its run, so its run end drains that host too, beside the hosts the
 * install covers (`installHosts`). No other process has a host of its own here.
 */
export async function createCliWorkflowHost(
  execution?: CliWorkflowExecution,
  executorHost?: string
): Promise<WorkflowHost> {
  const executesWorkflow = execution !== undefined;
  recordLoadedEngine();
  // Before a run can wait here for hours while the checkout moves.
  if (execution) await archonBuild();
  if (execution && !execution.preparesOnly) await trackerExit.prepare(execution.forgeTrustedEnv);
  // Set once the host exists: what a run's end starts runs through the whole host.
  let host: WorkflowHost | undefined;
  const wrapStore = async <S extends IWorkflowStore>(store: S): Promise<S> => {
    const { drainAfterRunEnds } = await import('@archon/core/workflows/run-end-drain');
    return drainAfterRunEnds(
      store,
      await afterRunEnded(() => host, executorHost, execution?.onRunEndStarts)
    );
  };
  const { createWorkflowDeps } = await import('@archon/core/workflows/store-adapter');
  const { initializeWorkflowGitHubAppAuth } = await import('@archon/core/github-auth/process-app');
  // Only a process that executes runs brings the App up, and so serves their credentials below;
  // any other command must not fail on bad App settings.
  const githubApp = executesWorkflow ? initializeWorkflowGitHubAppAuth() : null;
  if ((await loadStoreSelection()) === 'files') {
    await assertFileStoreConfiguration();
    const { createFileWorkflowHost } = await import('@archon/core/workflows/file-host');
    host = await createFileWorkflowHost(getFileStoreRoot(), wrapStore);
  } else {
    const { createSqlWorkflowHost } = await import('@archon/core/workflows/sql-host');
    const deps = createWorkflowDeps();
    host = createSqlWorkflowHost({ ...deps, store: await wrapStore(deps.store) });
  }
  if (githubApp) await serveGitCredentials(githubApp, host.deps.store);
  return host;
}

let gitCredentialSource: GitCredentialSource | undefined;

/**
 * Serve the runs this process executes their git and `gh` credentials, from the store their
 * credential binding is written to. A CLI process executes on the last host it built (tests
 * build one per command), so a source started for an earlier host stops first rather than
 * leak a listener or keep reading that host's store.
 */
async function serveGitCredentials(
  provider: IGitHubAppAuthProvider,
  store: GitCredentialRunStore
): Promise<void> {
  const { startGitCredentialSource } = await import(
    '@archon/core/github-auth/git-credential-source'
  );
  gitCredentialSource?.stop();
  gitCredentialSource = startGitCredentialSource(provider, store);
}

/**
 * Start the starts this process wrote, each on the host its binding names, as `trigger fire`
 * starts its receipt: only these receipts are prepared, so other work on a host waits for its
 * drain. Each admitted run starts in its own detached `start execute` process. A failure on
 * one host does not keep the others from starting; the runs started and the failures are returned.
 */
export async function startWrittenStarts(
  host: WorkflowHost,
  written: readonly SourceReceiptAcceptance[]
): Promise<{ startedRuns: StartedRun[]; failures: unknown[] }> {
  const startedRuns: StartedRun[] = [];
  const failures: unknown[] = [];
  const byHost = new Map<string, Set<string>>();
  for (const { receipt, bindings } of written)
    for (const binding of bindings) {
      const ids = byHost.get(binding.hostId) ?? new Set<string>();
      ids.add(receipt.id);
      byHost.set(binding.hostId, ids);
    }
  if (byHost.size === 0) return { startedRuns, failures };
  // Loaded only when a start was written, so a process that writes none pays nothing.
  const [{ startReceiptBindings }, { spawnAdmitted }, { recordedHandOff }] = await Promise.all([
    import('@archon/core/workflows/resource-start-host'),
    import('./spawn-admitted'),
    import('./install-hosts'),
  ]);
  const dispatch = (requestId: string, hostId: string) => spawnAdmitted(host, requestId, hostId);
  for (const [hostId, receiptIds] of byHost)
    await startReceiptBindings(
      {
        ...host,
        hostId,
        startAdmitted: recordedHandOff(dispatch, hostId, startedRuns),
      },
      receiptIds
    ).catch((error: unknown) => {
      failures.push(error);
    });
  return { startedRuns, failures };
}

/**
 * Start what an operation wrote here, before the operation reads it back, as a settlement's
 * starts are after the close. Their receipts are durable either way: a preparation that refused
 * or that a fault stopped is recorded on its binding, which the operation reports, so the failure
 * is logged with the receipts rather than thrown over that report. It is logged at info: the
 * operation's translated refusal is what the operator reads, and the CLI prints warn and above by
 * default. One whose outcome the store did not take is thrown, since the binding says nothing of it.
 * It returns once no preparation is to be tried again (`followRetries`), which can take minutes.
 */
export function startedHere(
  host: WorkflowHost,
  operation: 'start_retry' | 'trigger_retry_hand_off' | 'run_restart' | 'run_start' | 'item_order'
): (written: readonly SourceReceiptAcceptance[]) => Promise<void> {
  const start = async (written: readonly SourceReceiptAcceptance[]): Promise<void> => {
    const { failures } = await startWrittenStarts(host, written);
    if (failures.length === 0) return;
    // Loaded only when a start failed, so one that did not pays nothing.
    const [{ drainFailureReasons }, { unrecordedFaults }] = await Promise.all([
      import('@archon/core/operations/queued-start-drain'),
      import('@archon/core/workflows/resource-start-drain-error'),
    ]);
    const receiptIds = written.map(({ receipt }) => receipt.id);
    createLogger(`cli.${operation}`).info(
      { receiptIds, reasons: drainFailureReasons(failures) },
      `${operation}.start_failed`
    );
    const unrecorded = unrecordedFaults(failures);
    if (unrecorded.length === 0) return;
    const [{ readRecordedStarts }, { inspectStartCommand, startSubject }] = await Promise.all([
      import('@archon/workflows/recorded-starts'),
      import('@archon/workflows/start-commands'),
    ]);
    const starts = await Promise.all(written.map(one => readRecordedStarts(host.deps.store, one)));
    const recorded = starts
      .flat()
      .map(
        start =>
          `${startSubject(start)} is recorded, but whether it began is not known. Do not start it again. See where it stands: ${inspectStartCommand(start)}.`
      );
    throw new Error(`${recorded.join(' ')} The cause: ${drainFailureReasons(unrecorded)}`);
  };
  return async written => {
    if (written.length === 0) return;
    await start(written);
    const { followRetries } = await import('./preparation-retries');
    const receiptIds = written.map(({ receipt }) => receipt.id);
    await followRetries(host.deps.store, receiptIds, () => start(written));
  };
}

/**
 * After a run this process ended, or a set of asks this process settled: start the starts
 * its completion or settlement wrote (`startWrittenStarts`); then drain every host this
 * install serves (`drainInstallHosts`), so a start queued behind the slot the run released is
 * admitted whoever started that run. `onStarts` is told each run either started.
 */
async function afterRunEnded(
  getHost: () => WorkflowHost | undefined,
  executorHost: string | undefined,
  onStarts: CliWorkflowExecution['onRunEndStarts']
): Promise<(runId: string, caused: readonly SourceReceiptAcceptance[]) => Promise<void>> {
  const { serializedDrain } = await import('@archon/core/workflows/run-end-drain');
  const drainInstall = serializedDrain(async () => {
    const host = getHost();
    if (!host) return;
    // Loaded only when an end happens, so a process that ends no run pays nothing.
    const [{ spawnAdmitted }, { drainInstallHosts }] = await Promise.all([
      import('./spawn-admitted'),
      import('./install-hosts'),
    ]);
    const { startedRuns, failures } = await drainInstallHosts(host, {
      executorHost,
      dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId),
    });
    onStarts?.(startedRuns);
    if (failures.length > 0)
      throw new AggregateError(
        failures.map(failure => failure.error),
        "Draining this install's hosts failed"
      );
  });
  return async (runId, caused) => {
    // Called for every run end this process wrote, from any host it built.
    trackerExit.markOwed();
    const host = getHost();
    if (!host) return;
    createLogger('cli.run-end-drain').debug(
      { workflowRunId: runId, executorHost, caused: caused.length },
      'run_end_drain'
    );
    const engine = loadedEngine();
    if (engine?.changed()) {
      const causedHosts = caused.flatMap(({ bindings }) => bindings.map(({ hostId }) => hostId));
      await handOffToInstalledEngine(host, runId, [...new Set(causedHosts)], executorHost, engine);
      return;
    }
    // One host's failure must not keep the others, or the install's drain, from running.
    const { startedRuns, failures } = await startWrittenStarts(host, caused);
    onStarts?.(startedRuns);
    await drainInstall().catch((error: unknown) => {
      failures.push(error);
    });
    if (failures.length > 0)
      throw new AggregateError(failures, 'A start after the run ended failed');
  };
}

/**
 * The hand-off of a run that ended on an engine the install has since replaced: this
 * process prepares nothing, since its code may not load definitions written for the new
 * engine. Its starts stay pending, and it starts the installed CLI's `trigger drain` for
 * each host they or this install name, in the background, so a CLI-only install with no
 * wake job still hands off. The drain runs through the argv `engine` resolved when it
 * loaded: the file this process runs may be the one the upgrade deleted. Inside a Windows
 * run the broker runs it by the executable path the owner started from, which a Windows
 * upgrade replaces in place. A drain that cannot be started leaves the starts pending for
 * the next drain of their host (a run end, a wake pass, `trigger drain`), and is logged and
 * recorded as the host's failed drain (`recordHostDrain`), which attention lists while
 * starts wait on that host.
 */
async function handOffToInstalledEngine(
  host: WorkflowHost,
  runId: string,
  causedHosts: readonly string[],
  executorHost: string | undefined,
  engine: LoadedEngine
): Promise<void> {
  const log = createLogger('cli.run-end-drain');
  const [
    { installHosts },
    { recordHostDrain },
    { startTriggerExecutor },
    { detachedChildEnv },
    { mkdir },
  ] = await Promise.all([
    import('@archon/core/workflows/trigger-host'),
    import('@archon/core/workflows/host-drain-record'),
    import('./run-job-escape'),
    import('./detached-run-control'),
    import('node:fs/promises'),
  ]);
  const hostIds = [
    ...new Set([...causedHosts, ...(await installHosts(host.deps.store, executorHost)).hostIds]),
  ];
  log.info({ workflowRunId: runId, hostIds }, 'run_end_drain.engine_changed');
  const logDirectory = join(getArchonHome(), 'logs');
  await mkdir(logDirectory, { recursive: true });
  for (const hostId of hostIds) {
    try {
      await startTriggerExecutor(
        {
          command: { kind: 'drain', hostId },
          cwd: getArchonHome(),
          env: detachedChildEnv(false),
          log: join(logDirectory, `run-end-drain-${runId}.log`),
        },
        engine.programArguments
      );
    } catch (error) {
      log.error(
        { err: error as Error, workflowRunId: runId, hostId },
        'run_end_drain.installed_engine_spawn_failed'
      );
      // Logged, not thrown: a failed record must not keep the other hosts' drains from starting.
      await recordHostDrain(host.deps.store, hostId, { error }).catch((recordError: unknown) => {
        log.error(
          { err: recordError as Error, workflowRunId: runId, hostId },
          'resource_start.drain_record_failed'
        );
      });
    }
  }
}
