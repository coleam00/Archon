/**
 * Where a run streams on this server: the one rule a started run and a resumed run both go
 * through. A run executes on the platform of the conversation its row records, when this server
 * hosts it; headless, writing its messages to that conversation, when the conversation is a CLI
 * or API one; headless with no history when it records none. Any other conversation is
 * unavailable here, with the reason.
 *
 * A start whose conversation is on a platform that shows a worker's run in its parent (the web)
 * first gets a hidden worker conversation (`startDelivery`); a resumed run keeps the
 * conversations it recorded.
 */
import { removedAdapterReason } from '@archon/adapters/retired-adapters';
import type { IPlatformAdapter } from '@archon/core';
import { toPersistedMessageMetadata } from '@archon/core/types';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { runResultMessage } from '@archon/core/workflows/run-result-message';
import { runStartAnnouncement } from '@archon/core/workflows/run-start-announcement';
import { createWorkerConversation } from '@archon/core/workflows/worker-conversation';
import { createLogger } from '@archon/paths';
import { spellWorkflowCommand, type IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';

const log = createLogger('run-delivery');

/** A platform that may also show a worker conversation's run in its parent conversation. */
export type RunDeliveryPlatform = IWorkflowPlatform &
  Pick<IPlatformAdapter, 'prepareBackgroundConversation'>;

/** The platforms a server hosts, by platform type: the live map chat hosting and adapters add to. */
export type RunDeliveryPlatforms = ReadonlyMap<string, RunDeliveryPlatform>;

export interface RunDeliveryDestination {
  platform: RunDeliveryPlatform;
  conversationId: string;
  resultConversationId?: string;
}

/** What the rule decides from the conversations a run records. */
export type RunDeliveryTarget =
  | { kind: 'platform'; destination: RunDeliveryDestination }
  | { kind: 'headless' }
  | { kind: 'unavailable'; reason: string };

export type RunDeliveryResolver = (run: WorkflowRun) => Promise<RunDeliveryTarget>;

/** A run's delivery: the platform and conversation id it executes on, or why it cannot here. */
export type RunDelivery =
  | {
      kind: 'ready';
      platform: IWorkflowPlatform;
      conversationId: string;
      destination?: RunDeliveryDestination;
    }
  | { kind: 'unavailable'; reason: string };

type ConversationReader = Pick<WorkflowHost['records']['conversations'], 'getConversationById'>;

/** The conversation a run's messages are kept in: its own, else its parent's. */
export function runHistoryConversationId(run: WorkflowRun): string | null {
  return run.conversation_id ?? run.parent_conversation_id;
}

/** A run's origin platform has no adapter; a removed bundled adapter says so. */
function unavailableAdapter(platformType: string): { kind: 'unavailable'; reason: string } {
  return {
    kind: 'unavailable',
    reason: removedAdapterReason(platformType) ?? `origin adapter '${platformType}' is unavailable`,
  };
}

export function deliveryForConversation(
  conversation: { platform_type: string; platform_conversation_id: string | null },
  platforms: RunDeliveryPlatforms,
  executionConversationId?: string,
  resultConversationId?: string
): RunDeliveryTarget {
  if (conversation.platform_type === 'cli' || conversation.platform_type === 'api') {
    return { kind: 'headless' };
  }
  if (!conversation.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'origin conversation has no platform id' };
  }
  const platform = platforms.get(conversation.platform_type);
  if (platform === undefined) return unavailableAdapter(conversation.platform_type);
  return {
    kind: 'platform',
    destination: {
      platform,
      conversationId: executionConversationId ?? conversation.platform_conversation_id,
      // A run's result card goes where it was asked for: the parent of a worker, else the
      // conversation it streams in.
      resultConversationId: resultConversationId ?? conversation.platform_conversation_id,
    },
  };
}

export async function runDeliveryTarget(
  conversations: ConversationReader,
  run: WorkflowRun,
  platforms: RunDeliveryPlatforms
): Promise<RunDeliveryTarget> {
  const conversationId = runHistoryConversationId(run);
  if (conversationId === null) return { kind: 'headless' };
  const conversation = await conversations.getConversationById(conversationId);
  if (!conversation) {
    return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
  }
  if (run.parent_conversation_id === null || run.conversation_id === null) {
    return deliveryForConversation(conversation, platforms);
  }

  const parent = await conversations.getConversationById(run.parent_conversation_id);
  if (!parent?.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'parent conversation no longer exists' };
  }
  if (!conversation.platform_conversation_id) {
    return { kind: 'unavailable', reason: 'worker conversation has no platform id' };
  }
  return deliveryForConversation(
    parent,
    platforms,
    conversation.platform_conversation_id,
    parent.platform_conversation_id
  );
}

/**
 * The delivery `target` gives `run`. A headless run that records a conversation keeps its
 * messages there, so that conversation must still exist and be a CLI or API one. A run with
 * no destination executes under the conversation id it records, else `fallbackConversationId`.
 */
export async function runDelivery(
  host: Pick<WorkflowHost, 'records'>,
  run: WorkflowRun,
  target: RunDeliveryTarget,
  fallbackConversationId: string
): Promise<RunDelivery> {
  if (target.kind === 'unavailable') return target;
  if (target.kind === 'platform') {
    const { destination } = target;
    return {
      kind: 'ready',
      platform: destination.platform,
      conversationId: destination.conversationId,
      destination,
    };
  }
  const historyConversationId = runHistoryConversationId(run);
  if (historyConversationId) {
    const conversation =
      await host.records.conversations.getConversationById(historyConversationId);
    if (!conversation)
      return { kind: 'unavailable', reason: 'origin conversation no longer exists' };
    if (conversation.platform_type !== 'cli' && conversation.platform_type !== 'api') {
      return unavailableAdapter(conversation.platform_type);
    }
  }
  return {
    kind: 'ready',
    platform: new HeadlessPlatform(
      historyConversationId
        ? async (message, metadata): Promise<void> => {
            await host.records.messages.addMessage(
              historyConversationId,
              'assistant',
              message,
              toPersistedMessageMetadata(metadata)
            );
          }
        : undefined
    ),
    conversationId: run.conversation_id ?? fallbackConversationId,
  };
}

/**
 * A start's delivery. When the conversation it names is on a platform that shows a worker's
 * run in its parent (the web), the run gets a hidden worker conversation first, recorded on
 * the still-pending run with the conversation as its parent. The conversation is then told the
 * run started (`announceStart`). Returns the run as delivery left it.
 */
export async function startDelivery(
  host: Pick<WorkflowHost, 'records' | 'deps'>,
  run: WorkflowRun,
  platforms: RunDeliveryPlatforms,
  fallbackConversationId: string
): Promise<{ run: WorkflowRun; delivery: RunDelivery }> {
  let target = await runDeliveryTarget(host.records.conversations, run, platforms);
  const chatId = run.parent_conversation_id === null ? run.conversation_id : null;
  if (
    target.kind === 'platform' &&
    chatId !== null &&
    target.destination.platform.prepareBackgroundConversation
  ) {
    const codebase = run.codebase_id && (await host.records.codebases.getCodebase(run.codebase_id));
    if (!codebase) throw new Error(`Run ${run.id} names no project to create its worker on.`);
    const worker = await createWorkerConversation(
      target.destination.platform.getPlatformType(),
      codebase,
      run.user_id ?? undefined
    );
    const recorded = await host.deps.store.recordPendingRunConversation(run.id, {
      conversationId: worker.id,
      parentConversationId: chatId,
    });
    // Cancelled or claimed meanwhile; the hidden worker is left unused, as chat's is when a
    // launch fails after creating one.
    if (!recorded) throw new Error(`Run ${run.id} is no longer pending.`);
    const reread = await host.deps.store.getWorkflowRun(run.id);
    if (!reread) throw new Error(`Run ${run.id} is gone.`);
    run = reread;
    target = await runDeliveryTarget(host.records.conversations, run, platforms);
  }
  const delivery = await runDelivery(host, run, target, fallbackConversationId);
  if (run.conversation_id !== null) await announceStart(delivery, run);
  return { run, delivery };
}

/**
 * Tell the conversation a start names that its run started, before it executes: in the
 * conversation it streams in, or in a worker's parent with the worker named, which the web
 * renders as a link to it. A notice that cannot be sent is logged, and the run goes on.
 */
async function announceStart(delivery: RunDelivery, run: WorkflowRun): Promise<void> {
  if (delivery.kind !== 'ready') return;
  const { platform, conversationId, destination } = delivery;
  const text = runStartAnnouncement(platform, run.workflow_name, run.id);
  const parent = destination?.resultConversationId;
  try {
    if (parent === undefined || parent === conversationId) {
      await platform.sendMessage(conversationId, text, {
        category: 'workflow_dispatch_status',
        segment: 'new',
      });
      return;
    }
    const workflowDispatch = {
      workerConversationId: conversationId,
      workflowName: run.workflow_name,
    };
    await platform.sendMessage(parent, text, {
      category: 'workflow_dispatch_status',
      segment: 'new',
      workflowDispatch,
    });
    await platform.sendStructuredEvent?.(parent, {
      type: 'workflow_dispatch',
      ...workflowDispatch,
    });
  } catch (error) {
    log.warn({ err: error as Error, runId: run.id }, 'run_delivery.start_announce_failed');
  }
}

/**
 * Shows the run's progress in its parent conversation when it executes in a worker's. The
 * caller awaits the returned function once the run settles.
 */
export async function followInParent(
  destination: RunDeliveryDestination | undefined
): Promise<(() => Promise<void>) | undefined> {
  const parentConversationId = destination?.resultConversationId;
  if (
    destination === undefined ||
    parentConversationId === undefined ||
    parentConversationId === destination.conversationId
  )
    return undefined;
  return destination.platform.prepareBackgroundConversation?.({
    workerConversationId: destination.conversationId,
    parentConversationId,
  });
}

/**
 * Post the settled run's result card where its origin reads results. A success's card follows
 * the one rule every chat result follows (`runResultMessage`).
 */
async function surfaceEnd(
  destination: RunDeliveryDestination | undefined,
  run: WorkflowRun,
  message: () => Promise<string | undefined> | string | undefined
): Promise<void> {
  if (destination?.resultConversationId === undefined) return;
  try {
    const text = await message();
    if (text === undefined) return;
    await destination.platform.sendMessage(destination.resultConversationId, text, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName: run.workflow_name, runId: run.id },
    });
  } catch (error) {
    log.warn({ err: error as Error, runId: run.id }, 'run_delivery.result_surface_failed');
  }
}

/** The card for a run that ended in an error rather than a result. */
function failureCard(platform: IWorkflowPlatform, run: WorkflowRun, error: unknown): string {
  if (error instanceof TerminalStatusWriteError) {
    const get = spellWorkflowCommand(platform, `get ${run.id}`);
    return (
      `⚠️ Run \`${run.id.slice(0, 8)}\` of **${run.workflow_name}** finished, but its ` +
      'final status could not be saved. The run may still show as running — check it ' +
      `with \`${get}\` before starting another.`
    );
  }
  return `Workflow **${run.workflow_name}** failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** The run and its destination, once delivery decided them; read when the run settles. */
export interface Delivered {
  run: WorkflowRun;
  destination: RunDeliveryDestination | undefined;
}

/**
 * Post a settled run's end to its destination: the result card, or the failure card for an
 * error, which is then rethrown for the caller to log. `delivered` is read once `settled`
 * ends; undefined when the run never reached delivery.
 */
export async function deliverSettled(
  store: Pick<IWorkflowStore, 'getWorkflowRunStatus'>,
  settled: Promise<WorkflowExecutionResult>,
  delivered: () => Delivered | undefined
): Promise<WorkflowExecutionResult> {
  let result: WorkflowExecutionResult;
  try {
    result = await settled;
  } catch (error) {
    const end = delivered();
    const destination = end?.destination;
    if (end && destination)
      await surfaceEnd(destination, end.run, () =>
        failureCard(destination.platform, end.run, error)
      );
    throw error;
  }
  const end = delivered();
  if (end)
    await surfaceEnd(end.destination, end.run, () =>
      runResultMessage(store, end.run.workflow_name, end.run.id, result)
    );
  return result;
}
