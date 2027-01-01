/**
 * The one channel into a live agent session, with two senders.
 *
 * The engine asks a stalled session what it is doing: when a node attempt's stream has a
 * stall raised by tool-call attention, one factual message goes into the same live provider
 * session, the way an operator types "idle?" into a stuck session, and the agent decides what
 * to do. The engine never ends or interrupts the call: that stays the operator's `end-turn` or
 * cancel. These messages are bounded per attempt and spaced by the attention threshold; past
 * the bound the stall is left to attention as before.
 *
 * An operator steers the step: `runSteer` records a request in the run's events, and the
 * process that owns the run hands it over here (`./operator-message`). Operator messages have
 * no bound and never use up the engine's.
 *
 * Every record is written from what the provider reported for that text, so a text counts as
 * sent or delivered only once the session was handed it.
 */
import { createLogger } from '@archon/paths';
import { logWorkflowEvent } from './logger';
import {
  createTurnMessageQueue,
  type ProviderCapabilities,
  type TurnMessage,
  type TurnMessageOutcome,
} from '@archon/provider-contract';
import {
  operatorMessageText,
  pendingOperatorMessages,
  recordUndeliveredOperatorMessage,
  recordOperatorMessage,
  type OperatorMessageStep,
} from './operator-message';
import {
  DEFAULT_STALL_MESSAGE_LIMIT,
  DEFAULT_TOOL_CALL_ATTENTION_MS,
  type WorkflowContinuationConfig,
} from './schemas/run-config';
import type { StallMessageEventData } from './schemas/workflow-event';
import type { StreamStall } from './tool-call-attention';

export interface AgentMessengerOptions extends OperatorMessageStep {
  /** The node attempt the messages are for, as its `node_started` row names it. */
  attemptId: string;
  /** The loop iteration, for a loop node. */
  iteration?: number;
  capabilities: Pick<ProviderCapabilities, 'turnMessages'>;
  /** The run's `workflows` policy: `stallMessageLimit` and `toolCallAttentionMs`. */
  policy: Pick<WorkflowContinuationConfig, 'stallMessageLimit' | 'toolCallAttentionMs'> | undefined;
  now?: () => number;
}

export type AgentMessenger = ReturnType<typeof createAgentMessenger>;

/** One stream pass's channel: what its sendQuery receives, and the two senders its stop check runs. */
export interface AgentMessengerPass {
  /** `turnMessages` for this pass's sendQuery; undefined when the provider cannot take one. */
  readonly turnMessages: AsyncIterable<TurnMessage> | undefined;
  /** Sends the engine's message when the pass's current stall calls for one. */
  checkStall(stall: StreamStall | undefined): Promise<void>;
  /** Sends each operator message recorded for this attempt that was not sent yet. */
  takeOperatorMessages(): Promise<void>;
  /** Takes no more messages, and returns once the outcome of each one sent is recorded. */
  close(): Promise<void>;
}

/** Listed calls per message; the rest are counted. */
const LISTED_CALLS = 3;

/**
 * One node attempt's messenger. The engine's count spans the attempt's passes (a
 * structured-output reask is another pass of the same attempt); each pass gets its own
 * channel, because each sendQuery is its own live session.
 */
export function createAgentMessenger(options: AgentMessengerOptions): {
  openPass(): AgentMessengerPass;
} {
  const now = options.now ?? Date.now;
  const supported = options.capabilities.turnMessages === true;
  const limit = options.policy?.stallMessageLimit ?? DEFAULT_STALL_MESSAGE_LIMIT;
  const thresholdMs = options.policy?.toolCallAttentionMs ?? DEFAULT_TOOL_CALL_ATTENTION_MS;
  const asksStalled = limit > 0 && thresholdMs > 0;
  const subject = {
    provider: options.provider,
    ...(options.iteration !== undefined ? { iteration: options.iteration } : {}),
  };
  const logFields = { workflowRunId: options.runId, nodeId: options.stepName, ...subject };
  const log = (): ReturnType<typeof createLogger> => createLogger('workflow.agent-messenger');
  let count = 0;
  let lastSentAt = 0;
  let unsupportedRecorded = false;
  const taken = new Set<string>();

  // Both writers log their own failure and never throw: observability must not fail live work.
  const recordStallMessage = async (data: StallMessageEventData): Promise<void> => {
    await options.store.createWorkflowEvent({
      workflow_run_id: options.runId,
      event_type: 'stall_message',
      step_name: options.stepName,
      data,
    });
    await logWorkflowEvent(options.logDir, options.runId, {
      type: 'stall_message',
      step: options.stepName,
      stall_message: data,
    });
  };

  async function recordUnsupported(stall: StreamStall | undefined): Promise<void> {
    if (!asksStalled || stall === undefined || unsupportedRecorded) return;
    unsupportedRecorded = true;
    log().warn(logFields, 'workflow.stall_message_unsupported');
    await recordStallMessage({ sent: false, reason: 'provider_unsupported', ...subject });
  }

  return {
    openPass(): AgentMessengerPass {
      if (!supported) {
        return {
          turnMessages: undefined,
          checkStall: recordUnsupported,
          takeOperatorMessages: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      const queue = createTurnMessageQueue();
      const recording = new Set<Promise<void>>();
      /** Queues `text` and records its outcome when it has one. False once the pass is closed. */
      const send = (
        text: string,
        record: (outcome: TurnMessageOutcome) => Promise<void>
      ): boolean => {
        const outcome = queue.push(text);
        if (outcome === undefined) return false;
        const recorded = outcome.then(record).finally(() => recording.delete(recorded));
        recording.add(recorded);
        return true;
      };
      return {
        turnMessages: queue,
        async close(): Promise<void> {
          queue.close();
          await Promise.all(recording);
        },
        checkStall(stall): Promise<void> {
          if (!asksStalled || stall === undefined || stall.length === 0 || count >= limit)
            return Promise.resolve();
          const time = now();
          if (count > 0 && time - lastSentAt < thresholdMs) return Promise.resolve();
          const open = stall.map(call => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ...(call.title !== undefined ? { title: call.title } : {}),
            openForMs: Math.max(0, time - Date.parse(call.startedAt)),
            noProgressMs: Math.max(0, time - Date.parse(call.lastProgressAt)),
          }));
          const place = { count: count + 1, limit };
          const text = stallMessageText(open, place.count, limit);
          const queued = send(text, async outcome => {
            log().info(
              { ...logFields, ...place, openCalls: open.length, outcome: outcome.outcome },
              'workflow.stall_message_settled'
            );
            await recordStallMessage(
              outcome.outcome === 'delivered'
                ? { sent: true, sender: 'engine', ...subject, ...place, open, text }
                : { sent: false, ...undeliveredReason(outcome), ...subject, ...place }
            );
          });
          // A closed pass took nothing; the next pass's check tries again.
          if (queued) {
            count += 1;
            lastSentAt = time;
          }
          return Promise.resolve();
        },
        async takeOperatorMessages(): Promise<void> {
          for (const message of await pendingOperatorMessages(options)) {
            if (taken.has(message.messageId)) continue;
            // Recorded for an attempt that ended before its own last read could see it.
            if (message.attemptId !== options.attemptId) {
              await recordUndeliveredOperatorMessage(options, message, { reason: 'step_ended' });
              continue;
            }
            const queued = send(operatorMessageText(message), async outcome => {
              log().info(
                { ...logFields, messageId: message.messageId, outcome: outcome.outcome },
                'workflow.operator_message_settled'
              );
              if (outcome.outcome === 'delivered')
                await recordOperatorMessage(options, {
                  ...message,
                  state: 'delivered',
                  ...subject,
                });
              else
                await recordUndeliveredOperatorMessage(options, message, {
                  ...undeliveredReason(outcome),
                  ...subject,
                });
            });
            if (queued) taken.add(message.messageId);
          }
        },
      };
    },
  };
}

/** What a record says of a text its session did not get. */
function undeliveredReason(
  outcome: Exclude<TurnMessageOutcome, { outcome: 'delivered' }>
): { reason: 'turn_ended' } | { reason: 'provider_refused'; error: string } {
  return outcome.outcome === 'refused'
    ? { reason: 'provider_refused', error: outcome.error }
    : { reason: 'turn_ended' };
}

interface OpenCall {
  toolCallId: string;
  name: string;
  title?: string;
  openForMs: number;
  noProgressMs: number;
}

/**
 * The message: facts only. How long the stalled work has shown no progress and what is
 * open. It gives no instruction about the work; the agent may say it is waiting on
 * purpose and keep waiting.
 */
function stallMessageText(open: readonly OpenCall[], count: number, limit: number): string {
  const quiet = Math.min(...open.map(call => call.noProgressMs));
  const listed = open.slice(0, LISTED_CALLS).map(call => {
    const kind = call.toolCallId.startsWith('subtask:') ? 'background task' : 'tool call';
    const title = call.title ? ` ("${call.title}")` : '';
    return `- ${kind} ${call.name}${title}, open for ${duration(call.openForMs)}`;
  });
  const more = open.length - listed.length;
  return [
    `Archon engine check-in (automatic message ${String(count)} of ${String(limit)}): ` +
      `no progress has been reported for ${duration(quiet)} on this open work:`,
    ...listed,
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
    'This message carries no instruction about your work. ' +
      'If you are waiting on purpose, you can say so and keep waiting.',
  ].join('\n');
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 1) return `${String(minutes)} minute${minutes === 1 ? '' : 's'}`;
  const seconds = Math.floor(ms / 1000);
  return `${String(seconds)} second${seconds === 1 ? '' : 's'}`;
}
