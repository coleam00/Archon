/**
 * The server as a resource-start host.
 *
 * The server drains the install's trigger host and the former ids it adopted
 * (`installTriggerHost`), the default `archon pack bindings` writes. It does not drain the
 * other hosts the trigger files name: CLI run ends and wake passes do. Drains run after a
 * webhook receipt commits and on every continuation-scheduler tick, so queued work advances
 * once its blocker ends without an external cron. Admitted runs start in-process through the engine port, on the
 * platform of the conversation they name (`startDelivery`), as a resumed run continues.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { RefusedStartFields } from '@archon/workflows/refused-start';
import type { RetryingStart } from '@archon/workflows/schemas/preparation-retry';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { createLogger } from '@archon/paths';
import { engineChangedSinceLoad } from '@archon/paths/engine-fingerprint';
import {
  queuedStartDrainOf,
  type QueuedStartDrain,
} from '@archon/core/operations/queued-start-drain';
import { deliverSettled, type Delivered } from '@archon/core/workflows/run-settled-delivery';
import { followInParent, startDelivery, type RunDeliveryPlatforms } from './run-delivery';

const log = createLogger('resource-start-hosting');

/**
 * How the pass that covered a drain request ended: the hosts it drained, and one failure per
 * host whose drain failed (each is logged too); and each start that pass, or one it followed
 * without a pause, refused or put back to be prepared again.
 */
export interface ResourceStartDrainOutcome {
  hostIds: string[];
  refusedStarts: RefusedStartFields[];
  retryingStarts: RetryingStart[];
  failures: { hostId: string; error: unknown }[];
}

export interface ServerResourceStartHost {
  /**
   * Run a host pass, or schedule one more if a pass is in flight. Resolves when the
   * pass that covers this request ends, with how it ended; admitted runs keep executing
   * afterwards.
   */
  requestDrain(): Promise<ResourceStartDrainOutcome>;
  /**
   * `requestDrain`, as a capacity change reports it: these hosts, the starts refused or
   * put back to be prepared again, and the failures explained by the same reasons the CLI prints (`queuedStartDrainOf`). The
   * failures behind it are in the log.
   */
  drain(): Promise<QueuedStartDrain>;
}

export function createServerResourceStartHost(
  hostIds: readonly [string, ...string[]],
  host: WorkflowHost,
  platforms: RunDeliveryPlatforms
): ServerResourceStartHost {
  const startAdmitted = async (requestId: string, hostId: string): Promise<StartedExecutor> => {
    let delivered: Delivered | undefined;
    let finish: (() => Promise<void>) | undefined;
    const settled = startAdmittedResourceStart({
      requestId,
      hostId,
      host,
      createDelivery: async (pending, fallbackConversationId) => {
        const { run, delivery } = await startDelivery(
          host,
          pending,
          platforms,
          fallbackConversationId
        );
        if (delivery.kind === 'unavailable') {
          log.warn(
            { requestId, runId: run.id, reason: delivery.reason },
            'resource_start.delivery_unavailable'
          );
          throw new Error(`The run cannot stream to its conversation here: ${delivery.reason}`);
        }
        delivered = { run, destination: delivery.destination };
        finish = await followInParent(delivery.destination);
        return { platform: delivery.platform, conversationId: delivery.conversationId, run };
      },
    });
    // Not awaited: a run can take hours and must not hold the drain or a webhook ACK.
    void deliverSettled(host.deps.store, settled, () => delivered)
      .then(
        result => {
          if (!result.success) {
            log.warn(
              { requestId, runId: result.workflowRunId, error: result.error },
              'resource_start.run_unsuccessful'
            );
          }
        },
        (error: unknown) => {
          // Preparation errors are recorded under ownership; an unowned failure or an
          // ambiguous submission may still need operator recovery through inspection.
          log.error(
            {
              err: error as Error,
              requestId,
              runId: requestId,
              recoveryCommand: `archon start inspect ${requestId}`,
            },
            'resource_start.start_failed'
          );
        }
      )
      // Also after a preparation that failed once delivery followed the run in its parent.
      .finally(() => finish?.())
      .catch((error: unknown) => {
        log.error({ err: error as Error, requestId }, 'resource_start.follow_end_failed');
      });
    // The server runs it in-process, so the executor is this process.
    return { pid: process.pid };
  };

  let running: Promise<ResourceStartDrainOutcome> | undefined;
  let again = false;
  let olderVersionReported = false;
  // Once: the server goes on starting what it can, and drains every few seconds.
  const reportOlderVersion = (): void => {
    if (olderVersionReported || !engineChangedSinceLoad()) return;
    olderVersionReported = true;
    log.warn(
      {
        detail:
          'This server runs an older Archon than the installed one. A start it cannot prepare or load waits for a process on the installed version.',
        remedy: 'Restart `archon serve`.',
      },
      'resource_start.server_older_than_installed'
    );
  };
  // A request made during a pass is covered by the pass after it, so the last pass's
  // outcome is every waiting request's.
  const pass = async (): Promise<ResourceStartDrainOutcome> => {
    reportOlderVersion();
    // Kept over the passes, unlike `failures`: a lasting failure recurs in the last one, and a
    // start is refused once, and put back only once per pause.
    const refusedStarts: RefusedStartFields[] = [];
    const retryingStarts: RetryingStart[] = [];
    let outcome: ResourceStartDrainOutcome;
    do {
      again = false;
      outcome = { hostIds: [...hostIds], refusedStarts, retryingStarts, failures: [] };
      // One host's failure does not keep the others from draining.
      for (const hostId of hostIds) {
        try {
          await drainResourceStartHost({
            ...host,
            hostId,
            startAdmitted: requestId => startAdmitted(requestId, hostId),
            startRefused: start => void refusedStarts.push(start),
            startRetrying: start => void retryingStarts.push(start),
          });
        } catch (error) {
          log.error({ err: error as Error, hostId }, 'resource_start.drain_failed');
          outcome.failures.push({ hostId, error });
        }
      }
    } while (again);
    running = undefined;
    return outcome;
  };

  const requestDrain = (): Promise<ResourceStartDrainOutcome> => {
    if (running) {
      again = true;
      return running;
    }
    running = pass();
    return running;
  };
  return {
    requestDrain,
    async drain(): Promise<QueuedStartDrain> {
      return queuedStartDrainOf(await requestDrain());
    },
  };
}
