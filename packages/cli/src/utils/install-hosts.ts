/**
 * How a CLI process drains the hosts this install covers (`installHosts` in core: the
 * install's trigger host, its adopted ids and every host its trigger files and the bindings of
 * its observing event sources have named, plus the `--host` of a `start execute` process at
 * its run end). A host known only from the store
 * belongs to another machine and is left to its drain. A run end, each `workflow wake` pass,
 * `archon update` and a hold withdrawal or allow all drain through here. `trigger drain`, given
 * its host, and wake observation, which drains the hosts it has just recorded starts on at once,
 * drain through `drainHosts`.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import { installHosts } from '@archon/core/workflows/trigger-host';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { HoldDeps } from '@archon/core/operations/hold-operations';
import { reportedDrain, type QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import type { RefusedStartFields } from '@archon/workflows/refused-start';
import type { RetryingStart } from '@archon/workflows/schemas/preparation-retry';
import { cliPullRequestReader } from './command-host';

/**
 * A start handed to an executor. An admitted request's id is its run's id. The run goes
 * on in its own process, so this says nothing about how far it got.
 */
export interface StartedRun {
  runId: string;
  hostId: string;
}

export interface InstallHostsDrain {
  hostIds: string[];
  /** Each start these drains handed off, also on a host whose drain then failed. */
  startedRuns: StartedRun[];
  /** Each start these drains refused, whether or not that failed its host's drain. */
  refusedStarts: RefusedStartFields[];
  /** Each start these drains put back to be prepared again later. */
  retryingStarts: RetryingStart[];
  /** One per host whose drain failed, and one per trigger file that did not read (no host). */
  failures: { hostId?: string; error: unknown }[];
}

type DispatchStart = (requestId: string, hostId: string) => Promise<StartedExecutor | null>;

/**
 * How an admitted start of `hostId` is handed to `dispatch`, recorded in `startedRuns` once it
 * took it: the one place a CLI process records a run it started, for a drain and for the starts
 * an ended run caused (`startWrittenStarts`). A rejection records nothing.
 */
export function recordedHandOff(
  dispatch: DispatchStart,
  hostId: string,
  startedRuns: StartedRun[]
): (requestId: string) => Promise<StartedExecutor | null> {
  return async requestId => {
    const executor = await dispatch(requestId, hostId);
    startedRuns.push({ runId: requestId, hostId });
    return executor;
  };
}

/**
 * Drain each of `hostIds`, one after another, handing each admitted start to `dispatch`.
 * Admission is the store's, so capacity is checked there and nowhere else. One host's failure
 * does not keep the others from draining; every failure, every start refused or put back to be
 * prepared again and every start `dispatch` took is returned. One whose `dispatch` rejects is its
 * host's failure, not a start.
 */
export async function drainHosts(
  host: WorkflowHost,
  hostIds: string[],
  dispatch: DispatchStart
): Promise<InstallHostsDrain> {
  const startedRuns: StartedRun[] = [];
  const refusedStarts: RefusedStartFields[] = [];
  const retryingStarts: RetryingStart[] = [];
  const failures: InstallHostsDrain['failures'] = [];
  for (const hostId of hostIds) {
    try {
      await drainResourceStartHost({
        ...host,
        hostId,
        startAdmitted: recordedHandOff(dispatch, hostId, startedRuns),
        startRefused: start => void refusedStarts.push(start),
        startRetrying: start => void retryingStarts.push(start),
      });
    } catch (error) {
      failures.push({ hostId, error });
    }
  }
  return { hostIds, startedRuns, refusedStarts, retryingStarts, failures };
}

/** Drain every host `installHosts` names; a trigger file that did not read is a failure too. */
export async function drainInstallHosts(
  host: WorkflowHost,
  options: { executorHost?: string; dispatch: DispatchStart }
): Promise<InstallHostsDrain> {
  const { hostIds, failures: fileFailures } = await installHosts(
    host.deps.store,
    options.executorHost
  );
  const drained = await drainHosts(host, hostIds, options.dispatch);
  return {
    ...drained,
    failures: [...fileFailures.map(error => ({ error })), ...drained.failures],
  };
}

/**
 * What the hold operations read and write for `archon update`, which sets and withdraws the
 * install hold through them. Its host executes workflows: it records the loaded engine, so the
 * drain after the withdrawal, once the code changed, leaves a failed preparation for a process
 * on the new code. Each admitted start runs `archon`, the updated CLI, not this process's own
 * file, which the move may have removed. The drain runs after the hold is withdrawn, so a
 * throw from it is a reported failure (`reportedDrain`): the update reports the hold withdrawn
 * and what to run, instead of failing at a withdrawal that already happened.
 */
export async function installUpdateHoldDeps(
  forgeTrustedEnv: NodeJS.ProcessEnv,
  archon: [string, ...string[]]
): Promise<HoldDeps> {
  const [{ createCliWorkflowHost }, { spawnAdmitted }] = await Promise.all([
    import('./workflow-host'),
    import('./spawn-admitted'),
  ]);
  const host = await createCliWorkflowHost({ forgeTrustedEnv });
  return {
    holds: {
      store: host.deps.store,
      codebases: host.records.codebases,
      readPullRequest: cliPullRequestReader(forgeTrustedEnv),
    },
    drainQueuedStarts: () =>
      reportedDrain(() =>
        drainInstallHosts(host, {
          dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId, archon),
        })
      ),
  };
}

/**
 * What a drain after a change that opened room left undone, and what the operator runs: each
 * start it refused, in attention's lines, which name what starts it again; each it put back to be
 * prepared again, with when and why; then each failure,
 * with the drain to run again. `done` says what the change did; it stands either way. An error
 * comes last, so nothing is appended to text that may end in its own period. A hold withdrawal
 * or allow, `capacity set` and `archon update` print it.
 */
export function queuedStartDrainLines(
  {
    refusedStarts,
    retryingStarts,
    failures,
  }: {
    refusedStarts: readonly Pick<QueuedStartDrain['refusedStarts'][number], 'lines'>[];
    retryingStarts: readonly Pick<QueuedStartDrain['retryingStarts'][number], 'lines'>[];
    failures: readonly QueuedStartDrain['failures'][number][];
  },
  done: string
): string[] {
  return [
    ...[...refusedStarts, ...retryingStarts].map(
      ({ lines }) => `${done}, but ${lines.join('\n  ')}`
    ),
    ...failures.map(({ hostId, notRun, error }) => {
      if (notRun)
        return `${done}, but the drain after it could not run, so no waiting start was drained. Once its cause is fixed, run archon trigger drain --host <host> for each host archon trigger whoami lists under triggerHost.\n  The cause: ${error}`;
      return hostId === undefined
        ? `${done}, but a trigger file did not read. Fix it, then run archon trigger drain --host <host> for the host it names.\n  The cause: ${error}`
        : `${done}, but draining host ${hostId} failed. Once its cause is fixed, retry with: archon trigger drain --host ${hostId}\n  The cause: ${error}`;
    }),
  ];
}
