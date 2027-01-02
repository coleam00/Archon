/**
 * Zod schemas for workflow event row types.
 */
import { z } from 'zod';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '../deps';
import { claimHolderText } from './attention-claim';
import { itemActFields } from './item-act';

// ---------------------------------------------------------------------------
// WorkflowEventRow
// ---------------------------------------------------------------------------

export const workflowEventRowSchema = z.object({
  id: z.string(),
  workflow_run_id: z.string(),
  event_type: z.string(),
  step_index: z.number().nullable(),
  step_name: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  // Null for lifecycle rows written before event ordering was introduced.
  event_order: z.number().int().nullable().optional(),
});

export type WorkflowEventRow = z.infer<typeof workflowEventRowSchema>;

/** `workflow.checkout_shared` data: one fan-out sibling that shared this run's checkout. */
export const checkoutSharedEventDataSchema = z
  .object({
    parent_run_id: z.string().min(1),
    parent_node_id: z.string().min(1),
    working_path: z.string().min(1),
    sibling_run_id: z.string().min(1),
  })
  .catchall(z.unknown());

export type CheckoutSharedEventData = z.infer<typeof checkoutSharedEventDataSchema>;

/**
 * `provider_slot_wait` data: a node's provider attempt waited for a slot under the provider's
 * concurrency cap (`waiting`), then took one (`admitted`). Written only when the attempt had to
 * wait; one `attemptId` spans both. A wait that ends without `admitted` was closed by the node's
 * own terminal event. `iteration` is the loop iteration, when the node is a loop.
 */
export const providerSlotWaitEventDataSchema = z
  .object({
    state: z.enum(['waiting', 'admitted']),
    nodeId: z.string().min(1),
    provider: z.string().min(1),
    attemptId: z.string().min(1),
    capacity: z.number().int().positive(),
    iteration: z.number().int().positive().optional(),
  })
  .catchall(z.unknown());

export type ProviderSlotWaitEventData = z.infer<typeof providerSlotWaitEventDataSchema>;

/** One line naming what a `provider_slot_wait` record says, for progress text. */
export function describeProviderSlotWait(step: string, data: ProviderSlotWaitEventData): string {
  const where = data.iteration !== undefined ? `${step} iteration ${String(data.iteration)}` : step;
  return data.state === 'waiting'
    ? `[${where}] waiting for a ${data.provider} slot (cap ${String(data.capacity)})`
    : `[${where}] took a ${data.provider} slot`;
}

/**
 * What readers use of a `loop_iteration_started`, `_completed` or `_failed` row's data.
 * Started has `maxIterations`, completed has `duration_ms`, failed has `duration_ms` and
 * `error`. An older row names the time `duration`; readers get `duration_ms` from either.
 */
export const loopIterationEventDataSchema = z
  .object({
    iteration: z.number().int().positive(),
    maxIterations: z.number().int().positive().optional(),
    duration_ms: z.number().optional(),
    duration: z.number().optional(),
    error: z.string().optional(),
  })
  .transform(({ duration, duration_ms = duration, ...data }) => ({ ...data, duration_ms }));

/**
 * `stall_message` data. `sent: true` is a message the engine handed the stalled session
 * (`count` of `limit` for that node attempt). `sent: false` is one the session did not
 * get: `reason: 'provider_refused'` when the provider's runtime refused the message it was
 * handed (`count` names that message, `error` is the provider's report),
 * `reason: 'turn_ended'` when the turn ended before the provider confirmed it, and
 * `reason: 'provider_unsupported'`, written once per attempt, when the provider cannot
 * take one, so the stall stays with attention and `end-turn`.
 */
export const stallMessageEventDataSchema = z.discriminatedUnion('sent', [
  z
    .object({
      sent: z.literal(true),
      sender: z.literal('engine'),
      provider: z.string(),
      iteration: z.number().int().positive().optional(),
      count: z.number().int().positive(),
      limit: z.number().int().positive(),
      open: z.array(
        z
          .object({
            toolCallId: z.string(),
            name: z.string(),
            title: z.string().optional(),
            openForMs: z.number().nonnegative(),
            noProgressMs: z.number().nonnegative(),
          })
          .catchall(z.unknown())
      ),
      text: z.string(),
    })
    .catchall(z.unknown()),
  z
    .object({
      sent: z.literal(false),
      reason: z.string(),
      provider: z.string(),
      iteration: z.number().int().positive().optional(),
      count: z.number().int().positive().optional(),
      limit: z.number().int().positive().optional(),
      error: z.string().optional(),
    })
    .catchall(z.unknown()),
]);

export type StallMessageEventData = z.infer<typeof stallMessageEventDataSchema>;

/** One line naming what a `stall_message` record says, for status, progress and transcript text. */
export function describeStallMessage(
  step: string,
  runId: string,
  data: StallMessageEventData
): string {
  const where = data.iteration !== undefined ? `${step} iteration ${String(data.iteration)}` : step;
  const of =
    data.count !== undefined && data.limit !== undefined
      ? ` (${String(data.count)} of ${String(data.limit)})`
      : '';
  if (data.sent) return `[${where}] engine sent the stalled session a message${of}`;
  if (data.reason === 'provider_refused')
    return `[${where}] provider ${data.provider} refused the engine's message${of}: ${data.error ?? 'no reason given'}`;
  if (data.reason === 'turn_ended')
    return `[${where}] the turn ended before provider ${data.provider} confirmed the engine's message${of}`;
  return `[${where}] provider ${data.provider} cannot take an engine message; end the stalled turn with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'end-turn', runId)}`;
}

export const operatorMessageFields = {
  messageId: z.string().min(1),
  /** The node attempt the operator wrote to; the message reaches no other. */
  attemptId: z.string().min(1),
  text: z.string().min(1),
  via: itemActFields.via,
  by: itemActFields.by,
  byProof: itemActFields.byProof,
  fromRun: itemActFields.fromRun,
};
/** A message an operator sent a running step, and who sent it. */
const operatorMessageSchema = z.object(operatorMessageFields).catchall(z.unknown());
const operatorMessageOutcomeFields = {
  ...operatorMessageFields,
  provider: z.string(),
  iteration: z.number().int().positive().optional(),
};

/**
 * `operator_message` data. `requested`: an operator sent the step a message, and the process
 * that owns the run has not handled it. Each message then gets one outcome: `delivered` when
 * the agent's session was handed the text, which does not say that the agent read or followed
 * it, or `not_delivered` with a `reason`: `provider_refused` (`error` is the provider's
 * report), `turn_ended` when the turn ended before the provider confirmed it, `step_ended` when the
 * attempt ended before the message was handed over. An outcome repeats the message, because
 * its readers read one row at a time.
 */
export const operatorMessageEventDataSchema = z.discriminatedUnion('state', [
  operatorMessageSchema.extend({ state: z.literal('requested') }),
  z
    .object({ ...operatorMessageOutcomeFields, state: z.literal('delivered') })
    .catchall(z.unknown()),
  z
    .object({
      ...operatorMessageOutcomeFields,
      state: z.literal('not_delivered'),
      reason: z.string(),
      error: z.string().optional(),
    })
    .catchall(z.unknown()),
]);

export type OperatorMessage = z.infer<typeof operatorMessageSchema>;
export type OperatorMessageEventData = z.infer<typeof operatorMessageEventDataSchema>;
export type UndeliveredOperatorMessage = Extract<
  OperatorMessageEventData,
  { state: 'not_delivered' }
>;

/**
 * An `operator_message` record as it is told. `run_ended` is what a read makes of a request
 * without an outcome in a run that has ended (`messagesLeftByRunEnd`); no row holds it.
 */
export type OperatorMessageStanding =
  OperatorMessageEventData | (OperatorMessage & { state: 'run_ended' });

/** One line naming what became of an operator's message, without the message's text. */
export function describeOperatorMessage(step: string, data: OperatorMessageStanding): string {
  const iteration =
    data.state === 'delivered' || data.state === 'not_delivered' ? data.iteration : undefined;
  const where = iteration === undefined ? step : `${step} iteration ${String(iteration)}`;
  const from =
    data.fromRun === null ? '' : ` from node ${data.fromRun.nodePath} of run ${data.fromRun.runId}`;
  const message = `[${where}] message from ${claimHolderText(data.by, data.byProof)} via ${data.via}${from}`;
  switch (data.state) {
    case 'requested':
      return `${message}, recorded for delivery`;
    case 'delivered':
      return `${message}, handed to the agent`;
    case 'not_delivered':
      return `${message}, not handed over: ${undeliveredText(data)}`;
    case 'run_ended':
      return `${message}, not handed over: the run ended and no handover was recorded`;
  }
}

function undeliveredText({ reason, provider, error }: UndeliveredOperatorMessage): string {
  switch (reason) {
    case 'provider_refused':
      return `provider ${provider} refused it: ${error ?? 'no reason given'}`;
    case 'turn_ended':
      return `the turn ended before provider ${provider} confirmed it`;
    case 'step_ended':
      return 'the step ended first';
    default:
      return reason;
  }
}
