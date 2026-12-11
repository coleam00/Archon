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
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';

const log = createLogger('resource-start-hosting');

export interface ServerResourceStartHost {
  /**
   * Run a host pass, or schedule one more if a pass is in flight. Resolves when the
   * pass that covers this request ends; admitted runs keep executing afterwards.
   */
  requestDrain(): Promise<void>;
}

/**
 * The server's resource-start work on each continuation tick: drain its own trigger host,
 * then let the sources it observes look for met waits. A start a write over HTTP opened (a
 * hold lift or allow, an answer's settlement) begins on this tick.
 */
export function resourceStartTick(
  host: ServerResourceStartHost,
  observeWaits?: () => void
): () => void {
  return () => {
    void host.requestDrain();
    observeWaits?.();
  };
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

  let running: Promise<void> | undefined;
  let again = false;
  const pass = async (): Promise<void> => {
    do {
      again = false;
      try {
        await drainResourceStartHost({ ...host, hostId, startAdmitted });
      } catch (error) {
        log.error({ err: error as Error, hostId }, 'resource_start.drain_failed');
      }
    } while (again);
    running = undefined;
  };

  return {
    requestDrain(): Promise<void> {
      if (running) {
        again = true;
        return running;
      }
      running = pass();
      return running;
    },
  };
}
