/**
 * `archon start inspect` and `archon start execute`: what is recorded of a start and where it
 * stands, and running an admitted one. Its other commands are operator operations
 * (`start-operation-text`).
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
import { createLogger } from '@archon/paths';
import { startAdmittedResourceStart } from '@archon/core/workflows/resource-start-host';
import {
  deliverSettled,
  runConversationDestinations,
  runResultConversationId,
  type Delivered,
} from '@archon/core/workflows/run-settled-delivery';
import { type NamedStart, startNamed } from '@archon/core/workflows/start-state';
import { checkoutHeldText } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import type {
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { requestingRun } from '@archon/workflows/schemas/resource-start';
import { CLIAdapter } from '../adapters/cli-adapter';
import { unservedCommand } from '../routes/context';
import {
  claimDetachedRunProcessOwner,
  DETACHED_RUN_OWNER_ENV,
} from '../utils/detached-run-control';
import type { PlainExit } from '../utils/exit-codes';
import { registerOwnedRunTermination } from '../utils/owned-run-termination';
import { refused } from '../utils/print-refusal';
import { writeJsonLine } from '../utils/stdout';
import { inspectedRun } from './trigger-receipt';

const log = createLogger('cli.start');

type Store = WorkflowHost['deps']['store'];

/**
 * Runs the admitted start `id` names to its end in this process, as `start execute` does. The
 * executor claims a start by the id of its request, which for a start an older binary prepared is
 * not the id it was recorded with.
 */
export async function executeStart(host: WorkflowHost, id: string, hostId: string): Promise<void> {
  // Read the marker `spawnAdmitted` sets, then clear it before any node subprocess
  // can inherit it. Only a marked process that holds what `archon workflow cancel`
  // terminates (its own process group, or on Windows its job object) registers its PID.
  const detachedProcessOwner = process.env[DETACHED_RUN_OWNER_ENV] === '1';
  if (detachedProcessOwner) {
    Reflect.deleteProperty(process.env, DETACHED_RUN_OWNER_ENV);
    await claimDetachedRunProcessOwner();
  }
  const { deps } = host;
  let delivered: Delivered | undefined;
  const settled = startAdmittedResourceStart({
    requestId: await requestIdOf(deps.store, id),
    hostId,
    host,
    // The CLI's own drain prints to the terminal and keeps the run's messages in the
    // conversation it names, whatever platform that conversation is on.
    createDelivery: async (run, fallbackConversationId) => {
      const resultOwnerId = runResultConversationId(run);
      let resultPlatformType: string | undefined;
      if (resultOwnerId) {
        try {
          const resultOwner = await host.records.conversations.getConversationById(resultOwnerId);
          resultPlatformType = resultOwner?.platform_type;
        } catch (error) {
          log.warn(
            { err: error as Error, runId: run.id, conversationId: resultOwnerId },
            'cli.start.conversation_lookup_failed'
          );
          console.warn(
            `Warning: could not look up conversation ${resultOwnerId}; ` +
              `continuing run ${run.id} without posting a terminal result card.`
          );
        }
      }
      const { executionConversationId, resultConversationId } = runConversationDestinations(
        run,
        resultPlatformType
      );
      const platform = new CLIAdapter({
        recordMessage: executionConversationId
          ? async (targetConversationId, message, metadata): Promise<void> => {
              await host.records.messages.addMessage(
                targetConversationId,
                'assistant',
                message,
                toPersistedMessageMetadata(metadata)
              );
            }
          : undefined,
      });
      if (resultConversationId) {
        delivered = {
          run,
          destination: { platform, resultConversationId },
        };
      }
      return { platform, conversationId: executionConversationId ?? fallbackConversationId, run };
    },
    guardOwnedRun: owned =>
      registerOwnedRunTermination({
        store: deps.store,
        ...owned,
        logModule: 'cli.start',
        detachedProcessOwner,
      }),
    ...(detachedProcessOwner ? { detachedProcessPid: process.pid } : {}),
  });
  const result = await deliverSettled(deps.store, settled, () => delivered);
  if (!result.success) throw new Error(`Run ${id} did not complete: ${result.error}`);
}

/**
 * The id of the request that runs the start `id` names: `id` itself unless it is the recorded id of
 * a start an older binary prepared under another, or no start's.
 */
async function requestIdOf(store: Store, id: string): Promise<string> {
  const own = await store.getResourceStartRequest(id);
  if (own !== null && own.status !== 'withdrawn') return id;
  const start = await store.findStart(id);
  if (start === null) return id;
  const receipt = await store.getStartReceipt(start.receiptId);
  return receipt?.bindings.find(({ bindingId }) => bindingId === start.bindingId)?.requestId ?? id;
}

/** A receipt, or one start, by its id: one JSON document. */
async function inspectStart(host: WorkflowHost, id: string): Promise<void> {
  const { store } = host.deps;
  const receipt = await store.getStartReceipt(id);
  if (receipt) return writeJsonLine(await inspectedReceipt(store, receipt));
  const start = await startNamed(store, id);
  if (!start)
    throw refused('start inspect', {
      code: 'unknown_start',
      message: `No start and no start receipt has id ${id}.`,
    });
  return writeJsonLine(await inspectedStart(store, start));
}

async function inspectedReceipt(store: Store, receipt: StartReceiptInspection) {
  return {
    ...receipt,
    bindings: await Promise.all(
      receipt.bindings.map(async binding => ({
        ...inspectedBinding(binding),
        run:
          binding.disposition?.status === 'admitted'
            ? inspectedRun(await store.getWorkflowRun(binding.disposition.runId))
            : null,
      }))
    ),
  };
}

const inspectedBinding = (binding: StartBindingInspection) => ({
  ...binding,
  ...(binding.refusal?.checkoutHeld
    ? { refusedBecause: checkoutHeldText(binding.refusal.checkoutHeld) }
    : {}),
});

const ABANDON_PREREQUISITE =
  'Verify the exact execution owner and its descendants have stopped. Age or an unreachable endpoint is not proof.';

/** One start: where it stands, the binding that recorded it, its request once prepared, its run. */
async function inspectedStart(store: Store, named: NamedStart) {
  const { startId, receiptId, bindingId, start, workflow, hostId, request } = named;
  const receipt = receiptId === null ? null : await store.getStartReceipt(receiptId);
  const binding = receipt?.bindings.find(candidate => candidate.bindingId === bindingId);
  const runId = start.status === 'admitted' ? start.runId : null;
  const run = runId === null ? null : inspectedRun(await store.getWorkflowRun(runId));
  const blockingRunId = request?.blocker?.kind === 'run' ? request.blocker.id : null;
  return {
    startId,
    receiptId,
    bindingId,
    start,
    workflow,
    hostId,
    binding: binding === undefined ? null : inspectedBinding(binding),
    request,
    requestedBy: requestingRun(receipt?.sourceActor ?? null),
    usageLimit: start.status === 'queued' ? await heldForUsageLimit(store, start.requestId) : null,
    run:
      runId === null
        ? null
        : {
            ...run,
            id: runId,
            status: run?.status ?? null,
            inspectCommand: `archon workflow get ${runId}`,
            recovery: {
              ...(run?.status === 'pending' && hostId !== null
                ? {
                    retryPendingArgv: ['archon', 'start', 'execute', startId, '--host', hostId],
                    // A retry runs in the foreground, not as a detached owner, so
                    // `archon workflow cancel` can't reach it; its own signal handler can.
                    retryStop:
                      'The retry runs in the foreground. Stop it with Ctrl-C (SIGINT) in that terminal; it settles the run it owns.',
                  }
                : {}),
              prerequisite: ABANDON_PREREQUISITE,
              abandonCommand: spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId),
            },
          },
    blockingRun:
      blockingRunId === null
        ? null
        : {
            id: blockingRunId,
            status: request?.blockerRunStatus ?? null,
            inspectCommand: `archon workflow get ${blockingRunId}`,
            recovery: {
              prerequisite: `This is the blocking run from another start, not this start's. ${ABANDON_PREREQUISITE}`,
              abandonCommand: spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', blockingRunId),
            },
          },
  };
}

/** The usage limit holding a queued start in its next drain (`listUsageLimitedStarts`), or null. */
async function heldForUsageLimit(
  store: Store,
  requestId: string
): Promise<{ provider: string; resetAt: string; runId: string } | null> {
  const held = (await store.listUsageLimitedStarts()).find(start => start.requestId === requestId);
  if (!held) return null;
  const { provider, resumeAt, runId } = held.usageLimit;
  return { provider, resetAt: resumeAt, runId };
}

interface StartOptions {
  host?: string;
}

/**
 * `archon start inspect` and `archon start execute` from their route, on a workflow host of their
 * own. A `start execute` process was handed its run by a drain of the host it runs for, so the run
 * it ends admits that host's next start.
 */
export async function cliStartCommand(
  action: string | undefined,
  args: string[],
  options: StartOptions,
  { forgeTrustedEnv }: { forgeTrustedEnv: NodeJS.ProcessEnv }
): Promise<PlainExit | void> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const executorHost = action === 'execute' ? options.host : undefined;
  const host = await createCliWorkflowHost({ forgeTrustedEnv }, executorHost);
  return startCommand(host, action, args, options);
}

export async function startCommand(
  host: WorkflowHost,
  action: string | undefined,
  args: string[],
  options: StartOptions = {}
): Promise<PlainExit | void> {
  const [id] = args;
  switch (action) {
    case 'inspect':
      if (!id) throw new Error('Usage: archon start inspect <start-or-receipt-id>');
      return inspectStart(host, id);
    case 'execute':
      if (!id || !options.host)
        throw new Error('Usage: archon start execute <start-id> --host <configured-host>');
      return executeStart(host, id, options.host);
    default:
      return unservedCommand({ positionals: ['start', action ?? ''] });
  }
}
