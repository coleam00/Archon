/**
 * An operator's message to a running step, in the run's event log (`operator_message`).
 * `runSteer` writes the request; the process that owns the run reads it, hands it to the
 * step's agent (`./agent-messenger`) and writes what became of it. A request's outcome is a
 * second row that names the same message, so a request without one is what is left to do.
 * When the owning process dies, nobody guesses that it is gone: the request stays without an
 * outcome until another attempt of the step runs.
 */
import { createLogger } from '@archon/paths';
import { logWorkflowEvent } from './logger';
import {
  operatorMessageEventDataSchema,
  type OperatorMessage,
  type OperatorMessageEventData,
  type UndeliveredOperatorMessage,
} from './schemas/workflow-event';
import type { IWorkflowStore } from './store';

/** The step whose messages a process handles, and where its records go. */
export interface OperatorMessageStep {
  store: Pick<IWorkflowStore, 'createWorkflowEvent' | 'listEventsForRuns'>;
  /** Where the run's transcript lives: every record is also a transcript row. */
  logDir: string;
  runId: string;
  /** The persisted step name the events are written under. */
  stepName: string;
  provider: string;
}

/** The step's messages that have no outcome yet, in the order they were recorded. */
export async function pendingOperatorMessages({
  store,
  runId,
  stepName,
}: Pick<OperatorMessageStep, 'store' | 'runId' | 'stepName'>): Promise<OperatorMessage[]> {
  const rows = (await store.listEventsForRuns([runId], ['operator_message'])).get(runId) ?? [];
  const pending = new Map<string, OperatorMessage>();
  for (const row of rows) {
    if (row.step_name !== stepName) continue;
    // A row a newer binary wrote and this one cannot read is not this process's to act on.
    const parsed = operatorMessageEventDataSchema.safeParse(row.data);
    if (!parsed.success) continue;
    const { state, ...message } = parsed.data;
    if (state === 'requested') pending.set(message.messageId, message);
    else pending.delete(message.messageId);
  }
  return [...pending.values()];
}

/** Writes an outcome to the run's events and its transcript. Neither writer throws. */
export async function recordOperatorMessage(
  { store, logDir, runId, stepName }: OperatorMessageStep,
  data: Exclude<OperatorMessageEventData, { state: 'requested' }>
): Promise<void> {
  await store.createWorkflowEvent({
    workflow_run_id: runId,
    event_type: 'operator_message',
    step_name: stepName,
    data,
  });
  await logWorkflowEvent(logDir, runId, {
    type: 'operator_message',
    step: stepName,
    operator_message: data,
  });
}

/** Writes that `message` did not reach the agent, and why. */
export function recordUndeliveredOperatorMessage(
  step: OperatorMessageStep,
  message: OperatorMessage,
  why: Pick<UndeliveredOperatorMessage, 'error' | 'iteration'> & {
    reason: 'provider_refused' | 'turn_ended' | 'step_ended';
  }
): Promise<void> {
  return recordOperatorMessage(step, {
    ...message,
    state: 'not_delivered',
    provider: step.provider,
    ...why,
  });
}

/**
 * Records every message still waiting for the step as not delivered. Called when an attempt
 * has ended, after its terminal row is written: `runSteer` writes a request only while the
 * attempt is the step's live one, so none can follow this read. A failed read is logged and
 * leaves the requests to the step's next attempt; it never changes the node's result.
 */
export async function endOperatorMessages(step: OperatorMessageStep): Promise<void> {
  try {
    for (const message of await pendingOperatorMessages(step))
      await recordUndeliveredOperatorMessage(step, message, { reason: 'step_ended' });
  } catch (error) {
    createLogger('workflow.operator-message').warn(
      { err: error as Error, workflowRunId: step.runId, nodeId: step.stepName },
      'workflow.operator_messages_end_failed'
    );
  }
}

/** The text the agent receives: a line that says who it is from, apart from the prompt, then the message. */
export function operatorMessageText({ by, fromRun, text }: OperatorMessage): string {
  const name = by !== null && 'declared' in by ? ` (${by.declared})` : '';
  const sender =
    fromRun === null
      ? `the operator of this run${name}`
      : `node ${fromRun.nodePath} of run ${fromRun.runId}, acting as the operator of this run${name}`;
  return (
    `Message from ${sender}, sent through Archon while you work. ` +
    `It is not part of your original prompt:\n\n${text}`
  );
}
