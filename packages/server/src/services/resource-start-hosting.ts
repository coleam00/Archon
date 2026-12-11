import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
/**
 * The server as a resource-start host.
 *
 * The server drains one host ID: `ARCHON_TRIGGER_HOST`, or the machine's host name, the
 * same default `archon pack bindings` writes (`defaultTriggerHost`). Drains run after a webhook receipt commits and on
 * every continuation-scheduler tick, so queued work advances once its blocker ends
 * without an external cron. Admitted runs start in-process through the engine port.
 */
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { createLogger } from '@archon/paths';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';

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
   * `requestDrain`, as a capacity change reports it: this host, and its failure redacted for
   * whoever reads it. The failures behind it are in the log.
   */
  drain(): Promise<QueuedStartDrain>;
}

export function createServerResourceStartHost(
  hostId: string,
  host: WorkflowHost
): ServerResourceStartHost {
  const startAdmitted = async (requestId: string): Promise<StartedExecutor> => {
    // Not awaited: a run can take hours and must not hold the drain or a webhook ACK.
    void startAdmittedResourceStart({
      requestId,
      hostId,
      host,
      createPlatform: ({ origin }) => {
        const conversationId = origin?.conversationId;
        return new HeadlessPlatform(
          conversationId
            ? async (message, metadata): Promise<void> => {
                await host.records.messages.addMessage(
                  conversationId,
                  'assistant',
                  message,
                  toPersistedMessageMetadata(metadata)
                );
              }
            : undefined
        );
      },
    })
      .then(result => {
        if (!result.success) {
          log.warn(
            { requestId, runId: result.workflowRunId, error: result.error },
            'resource_start.run_unsuccessful'
          );
        }
      })
      .catch((error: unknown) => {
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
      if (error === undefined) return { hostIds: [hostId], failures: [] };
      const reason = error instanceof Error ? error.message : String(error);
      return { hostIds: [hostId], failures: [{ hostId, error: redactCredentialText(reason) }] };
    },
  };
}
