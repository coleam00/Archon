/**
 * The server as a resource-start host.
 *
 * The server drains one host ID: `ARCHON_TRIGGER_HOST`, or the machine's host name, the
 * same default `archon pack bindings` writes (`defaultTriggerHost`). Drains run after a webhook receipt commits and on
 * every continuation-scheduler tick, so queued work advances once its blocker ends
 * without an external cron. Admitted runs start in-process through the engine port, on the
 * platform of the conversation they name (`startDelivery`), as a resumed run continues.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { createLogger } from '@archon/paths';
import {
  queuedStartDrainOf,
  type QueuedStartDrain,
} from '@archon/core/operations/queued-start-drain';
import {
  deliverSettled,
  followInParent,
  startDelivery,
  type Delivered,
  type RunDeliveryPlatforms,
} from './run-delivery';

const log = createLogger('resource-start-hosting');

/** How the pass that covered a drain request ended: `error` when it failed (it is logged too). */
export interface ResourceStartDrainOutcome {
  hostId: string;
  error?: unknown;
}

export interface ServerResourceStartHost {
  /**
   * Run a host pass, or schedule one more if a pass is in flight. Resolves when the
   * pass that covers this request ends, with how it ended; admitted runs keep executing
   * afterwards.
   */
  requestDrain(): Promise<ResourceStartDrainOutcome>;
  /**
   * `requestDrain`, as a capacity change reports it: this host, and its failure explained by
   * the same reasons the CLI prints (`queuedStartDrainOf`). The failures behind it are in the log.
   */
  drain(): Promise<QueuedStartDrain>;
}

export function createServerResourceStartHost(
  hostId: string,
  host: WorkflowHost,
  platforms: RunDeliveryPlatforms
): ServerResourceStartHost {
  const startAdmitted = async (requestId: string): Promise<StartedExecutor> => {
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
              recoveryCommand: `archon trigger inspect ${requestId}`,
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
  // A request made during a pass is covered by the pass after it, so the last pass's
  // outcome is every waiting request's.
  const pass = async (): Promise<ResourceStartDrainOutcome> => {
    let outcome: ResourceStartDrainOutcome;
    do {
      again = false;
      outcome = { hostId };
      try {
        await drainResourceStartHost({ ...host, hostId, startAdmitted });
      } catch (error) {
        log.error({ err: error as Error, hostId }, 'resource_start.drain_failed');
        outcome = { hostId, error };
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
      const { error } = await requestDrain();
      return queuedStartDrainOf({
        hostIds: [hostId],
        failures: error === undefined ? [] : [{ hostId, error }],
      });
    },
  };
}
