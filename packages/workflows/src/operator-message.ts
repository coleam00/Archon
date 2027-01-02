/**
 * An operator's message to a running step, in the run's event log (`operator_message`).
 * `runSteer` writes the request; the process that owns the run reads it, hands it to the
 * step's agent (`./agent-messenger`) and writes what became of it. A request's outcome is a
 * second row that names the same message, so a request without one is what is left to do.
 * When the owning process dies, nobody guesses that it is gone: the request stays without an
 * outcome until another attempt of the step runs. Once the run has ended, a read says that the
 * message was not delivered (`messagesLeftByRunEnd`).
 */
import { createLogger } from '@archon/paths';
import { LAST_ANSWER_RULE } from '@archon/provider-contract';
import { z } from 'zod';
import { logWorkflowEvent } from './logger';
import {
  operatorMessageEventDataSchema,
  operatorMessageFields,
  type OperatorMessage,
  type OperatorMessageEventData,
  type UndeliveredOperatorMessage,
  type WorkflowEventRow,
} from './schemas/workflow-event';
import { isTerminalRunStatus, type WorkflowRun } from './schemas/workflow-run';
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

interface RecordedOperatorMessage {
  node: string;
  sentAt: string;
  message: OperatorMessage;
  outcome?: { at: string; data: Exclude<OperatorMessageEventData, { state: 'requested' }> };
}

/** The messages among `rows`, each with its outcome when it has one, in the order they were sent. */
function recordedOperatorMessages(rows: readonly WorkflowEventRow[]): RecordedOperatorMessage[] {
  const recorded = new Map<string, RecordedOperatorMessage>();
  for (const row of rows) {
    if (row.event_type !== 'operator_message' || row.step_name === null) continue;
    // A row a newer binary wrote and this one cannot read is not this process's to act on.
    const { data } = operatorMessageEventDataSchema.safeParse(row.data);
    if (data === undefined) continue;
    if (data.state !== 'requested') {
      const sent = recorded.get(data.messageId);
      if (sent !== undefined) sent.outcome = { at: row.created_at, data };
      continue;
    }
    const { state: _state, ...message } = data;
    recorded.set(message.messageId, { node: row.step_name, sentAt: row.created_at, message });
  }
  return [...recorded.values()];
}

/**
 * The ids of the messages that `run` ended without an outcome for. Worked out on each read and
 * never written: an owner that is still alive can record an outcome later, and that one then
 * counts. A failed run that is resumed has not ended, so its messages wait again.
 */
export function messagesLeftByRunEnd(
  run: Pick<WorkflowRun, 'status'>,
  events: readonly WorkflowEventRow[]
): ReadonlySet<string> {
  if (!isTerminalRunStatus(run.status)) return new Set();
  return new Set(
    recordedOperatorMessages(events)
      .filter(({ outcome }) => outcome === undefined)
      .map(({ message }) => message.messageId)
  );
}

const { attemptId: _attemptId, ...shownMessageFields } = operatorMessageFields;

/** One message as a read of the run answers it: who sent it, its text and what became of it. */
export const shownOperatorMessageSchema = z.object({
  ...shownMessageFields,
  node: z.string(),
  sentAt: z.string(),
  state: z
    .enum(['requested', 'delivered', 'not_delivered'])
    .describe(
      "`requested` until the run's owner has handled it or the run has ended; `delivered` when the agent's session was handed the text, which does not say that the agent read or followed it; `not_delivered` comes with `reason`, which is `run_ended` when the run ended and no handover was recorded"
    ),
  /**
   * When it was handed over, or found not to be; for `run_ended`, when the run ended, if that
   * is recorded. Null while it is `requested`.
   */
  settledAt: z.string().nullable(),
  reason: z.string().nullable(),
  /** The provider's report, when it refused the message. */
  error: z.string().nullable(),
});

/** Every message operators sent the run's steps, oldest first. */
export function shownOperatorMessages(
  run: Pick<WorkflowRun, 'status' | 'completed_at'>,
  events: readonly WorkflowEventRow[]
): z.infer<typeof shownOperatorMessageSchema>[] {
  const leftByRunEnd = messagesLeftByRunEnd(run, events);
  return recordedOperatorMessages(events).map(({ node, sentAt, message, outcome }) => {
    const undelivered = outcome?.data.state === 'not_delivered' ? outcome.data : undefined;
    const { messageId, text, via, by, byProof, fromRun } = message;
    const shown = { messageId, node, text, via, by, byProof, fromRun, sentAt };
    if (leftByRunEnd.has(messageId))
      return {
        ...shown,
        state: 'not_delivered',
        settledAt: run.completed_at?.toISOString() ?? null,
        reason: 'run_ended',
        error: null,
      };
    return {
      ...shown,
      state: outcome?.data.state ?? 'requested',
      settledAt: outcome?.at ?? null,
      reason: undelivered?.reason ?? null,
      error: undelivered?.error ?? null,
    };
  });
}

/** The step's messages that have no outcome yet, in the order they were recorded. */
export async function pendingOperatorMessages({
  store,
  runId,
  stepName,
}: Pick<OperatorMessageStep, 'store' | 'runId' | 'stepName'>): Promise<OperatorMessage[]> {
  const rows = (await store.listEventsForRuns([runId], ['operator_message'])).get(runId) ?? [];
  return recordedOperatorMessages(rows)
    .filter(({ node, outcome }) => node === stepName && outcome === undefined)
    .map(({ message }) => message);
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

/**
 * The text the agent receives: who it is from, that it is not the prompt, and that a reply to
 * it must not stand in for the answer, then the message.
 */
export function operatorMessageText({ by, fromRun, text }: OperatorMessage): string {
  const name = by !== null && 'declared' in by ? ` (${by.declared})` : '';
  const sender =
    fromRun === null
      ? `the operator of this run${name}`
      : `node ${fromRun.nodePath} of run ${fromRun.runId}, acting as the operator of this run${name}`;
  return (
    `Message from ${sender}, sent through Archon while you work. ` +
    `It is not part of your original prompt. ${LAST_ANSWER_RULE} The message:\n\n${text}`
  );
}
