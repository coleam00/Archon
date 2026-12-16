/**
 * Which trigger hosts a CLI process drains on its own, in one place: the hosts this
 * install's trigger files name (`ARCHON_HOME/triggers`). The one exception is the run end
 * of a `trigger execute --host <hostId>` process, which also drains `<hostId>`: a drain of
 * that host handed it its run. A host known only from the store, or from a setting such as
 * `ARCHON_TRIGGER_HOST`, belongs to another machine or process and is left to its drain.
 * A run end, each `workflow wake` pass, `archon update` and a hold withdrawal or allow all drain
 * through here, so a policy on who may drain a host has one place to apply.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import { getTriggersPath, readTriggerFileHosts } from '@archon/core/workflows/run-ended';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { HoldDeps } from '@archon/core/operations/hold-operations';
import {
  queuedStartDrainOf,
  type QueuedStartDrain,
} from '@archon/core/operations/queued-start-drain';
import { engineChangedSinceLoad } from './engine-fingerprint';

/**
 * The hosts a drain from this process covers, and the trigger files that did not read.
 * `executorHost` is the `--host` of a `trigger execute` process, for its run end only.
 */
export async function installHosts(
  executorHost?: string
): Promise<{ hostIds: string[]; failures: Error[] }> {
  const named = await readTriggerFileHosts(getTriggersPath());
  return {
    hostIds: [
      ...new Set([...(executorHost === undefined ? [] : [executorHost]), ...named.hostIds]),
    ],
    failures: named.failures,
  };
}

/**
 * The hosts this install's run ends and wake passes drain, for a reader that tells an
 * operator what admits a waiting start. A trigger file that does not read is reported by
 * the drains.
 */
export async function servedHosts(): Promise<ReadonlySet<string>> {
  return new Set((await installHosts()).hostIds);
}

export interface InstallHostsDrain {
  hostIds: string[];
  /** One per host whose drain failed, and one per trigger file that did not read (no host). */
  failures: { hostId?: string; error: unknown }[];
}

/**
 * Drain every host `installHosts` names, one after another, handing each admitted start
 * to `dispatch`. Admission is the store's, so capacity is checked there and nowhere else.
 * One host's failure does not keep the others from draining; every failure is returned.
 */
export async function drainInstallHosts(
  host: WorkflowHost,
  options: {
    executorHost?: string;
    dispatch: (requestId: string, hostId: string) => Promise<StartedExecutor | null>;
  }
): Promise<InstallHostsDrain> {
  const { hostIds, failures: fileFailures } = await installHosts(options.executorHost);
  const failures: InstallHostsDrain['failures'] = fileFailures.map(error => ({ error }));
  for (const hostId of hostIds) {
    try {
      await drainResourceStartHost({
        ...host,
        hostId,
        startAdmitted: requestId => options.dispatch(requestId, hostId),
        // A resident process (a wake watch) updated under it leaves a failed preparation
        // pending for a process on the installed engine.
        engineChanged: engineChangedSinceLoad,
      });
    } catch (error) {
      failures.push({ hostId, error });
    }
  }
  return { hostIds, failures };
}

/**
 * What the hold operations read and write for `archon update`, which sets and withdraws the
 * install hold through them. Its host executes workflows: it records the loaded engine, so the
 * drain after the withdrawal, once the code changed, leaves a failed preparation for a process
 * on the new code. Each admitted start runs `archon`, the updated CLI, not this process's own
 * file, which the move may have removed. The drain runs after the hold is withdrawn, so a
 * throw from it is returned as a failure: the update reports the hold withdrawn and what to
 * run, instead of failing at a withdrawal that already happened.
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
    holds: { store: host.deps.store, codebases: host.records.codebases },
    drainQueuedStarts: async () =>
      queuedStartDrainOf(
        await drainInstallHosts(host, {
          dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId, archon),
        }).catch((error: unknown) => ({ hostIds: [], failures: [{ error }] }))
      ),
  };
}

/**
 * What the operator runs when a drain after a change that opened room failed. `done` says
 * what the change did; it stands either way. A hold withdrawal or allow, `capacity set` and
 * `archon update` name it.
 */
export function drainFailureAdvice(
  failure: QueuedStartDrain['failures'][number],
  done: string
): string {
  return failure.hostId === undefined
    ? `${done}, but a trigger file did not read: ${failure.error}. Fix it, then run archon trigger drain --host <host> for the host it names.`
    : `${done}, but draining host ${failure.hostId} failed: ${failure.error}. Retry with: archon trigger drain --host ${failure.hostId}`;
}
