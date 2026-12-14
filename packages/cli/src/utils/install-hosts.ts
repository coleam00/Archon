/**
 * Which trigger hosts a CLI process drains on its own, in one place: the hosts this
 * install's trigger files name (`ARCHON_HOME/triggers`). The one exception is the run end
 * of a `trigger execute --host <hostId>` process, which also drains `<hostId>`: a drain of
 * that host handed it its run. A host known only from the store, or from a setting such as
 * `ARCHON_TRIGGER_HOST`, belongs to another machine or process and is left to its drain.
 * A run end, each `workflow wake` pass, `archon update` and a hold lift or allow all drain
 * through here, so a policy on who may drain a host has one place to apply.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import { getTriggersPath, readTriggerFileHosts } from '@archon/core/workflows/run-ended';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { engineChangedSinceLoad } from './engine-fingerprint';
import { redactCredentialText } from '@archon/paths/credential-redaction';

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
 * The messages behind drain failures, for the operator's terminal. The store keeps only
 * the failed stage because configuration and provider errors can carry credentials, so
 * the text is redacted by `redactCredentialText` before it is shown.
 * Flattens the nested `AggregateError`s the drain builds, which carry no reason of their own.
 */
export function drainFailureReasons(errors: readonly unknown[]): string {
  const messages = (error: unknown): string[] =>
    error instanceof AggregateError
      ? error.errors.flatMap(messages)
      : [error instanceof Error ? error.message : String(error)];
  return errors
    .flatMap(messages)
    .map(message => redactCredentialText(message))
    .join('; ');
}

/**
 * An install drain as an operation reports it (`QueuedStartDrain`): the hosts that drained,
 * leaving out each whose drain failed, and each failure with its reason redacted.
 */
export function queuedStartDrainOf(drain: InstallHostsDrain): QueuedStartDrain {
  const failed = new Set(drain.failures.map(failure => failure.hostId));
  return {
    hostIds: drain.hostIds.filter(hostId => !failed.has(hostId)),
    failures: drain.failures.map(failure => ({
      ...(failure.hostId === undefined ? {} : { hostId: failure.hostId }),
      error: drainFailureReasons([failure.error]),
    })),
  };
}

/**
 * What the operator runs when a drain after a change that opened room failed. `done` says
 * what the change did; it stands either way. A hold lift or allow, `capacity set` and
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
