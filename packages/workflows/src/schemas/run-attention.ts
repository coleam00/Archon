/**
 * Run attention: what a run needs from outside, if anything, derived from its row alone.
 */
import { z } from 'zod';
import { readChildBlock } from './child-block';
import { pauseContextsAreHistory, readPauseCause } from './pause-cause';
import { isContainerRun, readSourceRelease, type SourceRelease } from './run-metadata';
import { runStopRequest } from './run-stop-request';
import { readContinuationGiveUp } from './continuation-give-up';
import { continuationRefusalReasonSchema, readContinuationRefusal } from './continuation-refusal';
import { runItemRef } from './run-item-ref';
import {
  isTerminalRunStatus,
  terminalWorkflowRunStatusSchema,
  type WorkflowRunStatus,
} from './run-status';
import {
  attentionForm,
  attentionOptions,
  isWorkflowWaitContext,
  workflowWaitStepName,
  type WorkflowAttentionWaitContext,
  type WorkflowWaitContext,
} from './run-wait';
import {
  attentionFormSchema,
  attentionOptionSchema,
  attentionRecommendationSchema,
  type AttentionRecommendation,
} from './wait-node';
import { questionArtifactSchema } from './artifact-pointer';
import type { WorkflowRun } from './workflow-run';

// ---------------------------------------------------------------------------
// RunAttention — "what does this run need from outside, if anything"
// ---------------------------------------------------------------------------

export const TOOL_CALL_ATTENTION_METADATA_KEY = 'tool_call_attention';

export const toolCallAttentionSchema = z.object({
  streamId: z.string().min(1),
  nodeId: z.string().min(1),
  provider: z.string().min(1),
  toolCallId: z.string().min(1),
  name: z.string().min(1).max(1024),
  title: z.string().max(1024).optional(),
  startedAt: z.iso.datetime(),
  lastProgressAt: z.iso.datetime(),
  raisedAt: z.iso.datetime(),
  thresholdMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const toolCallAttentionArraySchema = z.array(toolCallAttentionSchema);
export type ToolCallAttention = z.infer<typeof toolCallAttentionSchema>;

/**
 * The stored attention of a run with stream `streamId`'s calls replaced by `snapshot`, or
 * undefined when they already match. The other streams' entries are kept as stored, not as
 * parsed, so a key a newer writer added survives this write.
 */
export function replaceStreamToolCallAttention(
  stored: unknown,
  streamId: string,
  snapshot: readonly ToolCallAttention[]
): unknown[] | undefined {
  const previous = toolCallAttentionArraySchema.parse(stored ?? []);
  const own = previous.filter(call => call.streamId === streamId);
  if (JSON.stringify(own) === JSON.stringify(snapshot)) return undefined;
  const others = ((stored ?? []) as unknown[]).filter(
    (_, index) => previous[index]?.streamId !== streamId
  );
  return [...others, ...snapshot];
}

/**
 * Why a run cannot be described, or why nothing will continue it unless someone looks.
 * An enum rather than prose alone because the reasons are not interchangeable to a
 * reader: `unreadableMoves` (`stuck-run.ts`) says for each what can be done.
 *
 * `malformed_tool_call_attention`, `paused_without_wait` (paused with nothing recorded),
 * `removed_approval_gate`, `wait_without_pause_id` and `source_release_not_continued` come
 * from `runAttention` itself, and so do the reasons of `continuationRefusalReasonSchema`, from
 * the refusal recorded on the run (`readContinuationRefusal`); `continuation_given_up` from the
 * host that gave up on a run.
 * `child_run_missing` and `child_chain_too_deep` can only be produced by a reader that
 * follows a `blocked_on_children` pointer into the store (`resolveRunAttention`); the
 * projection is pure and never does.
 */
export const runAttentionUnreadableReasonSchema = z.enum([
  'malformed_tool_call_attention',
  'paused_without_wait',
  'removed_approval_gate',
  'wait_without_pause_id',
  'child_run_missing',
  'child_chain_too_deep',
  'source_release_not_continued',
  'continuation_given_up',
  ...continuationRefusalReasonSchema.options,
]);
export type RunAttentionUnreadableReason = z.infer<typeof runAttentionUnreadableReasonSchema>;

const terminalAttentionShape = {
  kind: z.literal('terminal'),
  runId: z.string(),
  status: terminalWorkflowRunStatusSchema,
};

const nonTerminalRunAttentionSchemas = [
  z.object({
    kind: z.literal('stalled_tool_calls'),
    runId: z.string(),
    status: z.literal('running'),
    calls: z.array(
      toolCallAttentionSchema.extend({ elapsedMs: z.number(), stalledForMs: z.number() })
    ),
  }),
  z.object({
    kind: z.literal('attention'),
    runId: z.string(),
    nodeId: z.string(),
    message: z.string(),
    occurrence: z.string(),
    /** The ref the wait is answered by (`runItemRef`). */
    ref: z.string(),
    form: attentionFormSchema,
    options: z.array(attentionOptionSchema),
    /** The option with id `other` is the reserved one: an answer choosing it needs text. */
    other: z.literal(true).optional(),
    recommendation: attentionRecommendationSchema.optional(),
    /** The files of this run the operator should read, as the pause found them. */
    artifacts: z.array(questionArtifactSchema).optional(),
    /** When the engine answers it `expired`, if nobody has. */
    deadline: z.string().datetime().optional(),
  }),
  z.object({
    kind: z.literal('usage_limit'),
    runId: z.string(),
    nodeId: z.string(),
    resumeAt: z.string().datetime(),
  }),
  z.object({
    kind: z.literal('blocked_on_children'),
    runId: z.string(),
    nodeId: z.string(),
    childRunIds: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('unreadable'),
    runId: z.string(),
    reason: runAttentionUnreadableReasonSchema,
    detail: z.string(),
  }),
] as const;

export function createRunAttentionSchema<T extends z.ZodDate | z.ZodString>(
  timestamp: T
): z.ZodDiscriminatedUnion<
  [
    ...typeof nonTerminalRunAttentionSchemas,
    z.ZodObject<typeof terminalAttentionShape & { at: z.ZodNullable<T> }>,
  ],
  'kind'
> {
  return z.discriminatedUnion('kind', [
    ...nonTerminalRunAttentionSchemas,
    z.object({ ...terminalAttentionShape, at: z.nullable(timestamp) }),
  ]);
}

export const runAttentionSchema = createRunAttentionSchema(z.date());
/**
 * Terminal and pause attention, or advisory attention for overdue live tools.
 *
 * `runAttention` returns null for ordinary progress without an advisory, including
 * an answered attention wait awaiting its continuation, a `wait:` node whose timer or
 * event has not fired, a run an operator paused, and a run asked to stop (`runStopRequest`):
 * it takes no answer and only its executor, or an abandon, ends it.
 * `usage_limit` is a run paused on a provider usage limit, or on a rate limit that
 * outlasted its retries: it needs no answer and tries again by itself at `resumeAt`, but an operator may still resume it sooner, cancel it or abandon it.
 *
 * `blocked_on_children` is deliberately NOT an answer to "does someone need to respond".
 * A `workflow:` node blocks its run on one sub-run, a `fan_out` node on several, whether
 * each is sitting at its own pause or merely still running, and the parent row cannot
 * tell those apart (`readChildBlock`). Claiming an answer is owed here would wake a
 * host for normal progress; returning null would strand one when a child really waits
 * on an answer. So the projection reports what it knows — this run is blocked on those
 * children — and a reader with database access resolves the chain. Each child is its own
 * queue item, never the parent's.
 */
export type RunAttention = z.infer<typeof runAttentionSchema>;

/** The run shape `runAttention` reads. Structural so a caller can pass a partial row. */
export interface RunAttentionInput {
  id: string;
  status: WorkflowRunStatus;
  metadata?: Record<string, unknown>;
  completed_at?: Date | null;
}

function unreadableAttention(
  runId: string,
  reason: RunAttentionUnreadableReason,
  detail: string
): RunAttention {
  return { kind: 'unreadable', runId, reason, detail };
}

/** A recommendation in one line of text: `merge (high confidence). Review is ready.` */
export function describeAttentionRecommendation(recommendation: AttentionRecommendation): string {
  const confidence =
    recommendation.confidence === undefined ? '' : ` (${recommendation.confidence} confidence)`;
  return `${recommendation.option}${confidence}. ${recommendation.why}`;
}

/**
 * The single derivation of "what does this run need from outside, if anything".
 *
 * No database or I/O. The clock computes display durations only. The run row is
 * the authority: attention is never derived from the event log. Every write that
 * changes it commits an event, which the attention watch uses only as a wake, because
 * a delivered event can later be retracted by recovery.
 *
 * Consumed by answer admission, and by `waitForRunAttention` and the attention queue
 * (`attention-queue.ts`) through `rowQueuedAttention`, which adds that a host gave up on the
 * run. The queue adds what else the row's pause does not say: a view of a run reads its needs
 * there (`readRunOwnItems`), never from this alone.
 * Before this existed each of those re-derived the same four steps independently, in
 * three different orders, and the load-bearing "act on the child, not this run"
 * conclusion survived only inside an error string.
 */
export function runAttention(run: RunAttentionInput, now = Date.now()): RunAttention | null {
  if (isTerminalRunStatus(run.status)) {
    return { kind: 'terminal', runId: run.id, status: run.status, at: run.completed_at ?? null };
  }
  if (runStopRequest(run) !== undefined) return null;
  if (run.status === 'running') return runningAttention(run, now);
  if (run.status !== 'paused') return null;
  return pausedAttention(run);
}

/** A running run needs attention only for tool calls that stopped reporting progress. */
function runningAttention(run: RunAttentionInput, now: number): RunAttention | null {
  const raw = run.metadata?.[TOOL_CALL_ATTENTION_METADATA_KEY];
  if (raw === undefined) return null;
  const parsed = toolCallAttentionArraySchema.safeParse(raw);
  if (!parsed.success)
    return unreadableAttention(
      run.id,
      'malformed_tool_call_attention',
      'running with unreadable tool-call attention'
    );
  return parsed.data.length === 0
    ? null
    : {
        kind: 'stalled_tool_calls',
        runId: run.id,
        status: 'running',
        calls: parsed.data.map(call => ({
          ...call,
          elapsedMs: Math.max(0, now - Date.parse(call.startedAt)),
          stalledForMs: Math.max(0, now - Date.parse(call.lastProgressAt)),
        })),
      };
}

/**
 * A paused run was refused its continuation, is released, paused by an operator, blocked on
 * sub-runs, or at a wait, checked in that order. A run an older version paused at a shape this
 * build no longer interprets is reported, never read: see `removedPauseAttention`.
 */
function pausedAttention(run: RunAttentionInput): RunAttention | null {
  // Whatever it waited for is over: what it needs now is what its continuation was refused for.
  const refused = readContinuationRefusal(run);
  if (refused) return unreadableAttention(run.id, refused.reason, refused.message);
  // A release is written only by the running -> paused transition and cleared on resume,
  // so while it is present it is why the run is paused; any wait beside it is history.
  // The host continues a released run, except a container run.
  const release = readSourceRelease(run.metadata);
  if (release) {
    return isContainerRun(run)
      ? unreadableAttention(
          run.id,
          'source_release_not_continued',
          `paused because a host could not read its frozen source for node '${release.nodeId}'; a container run is only resumed by hand`
        )
      : null;
  }
  // An operator pause asks nothing; it ends on an explicit resume.
  if (readPauseCause(run.metadata) === 'operator') return null;

  const block = readChildBlock(run);
  if (block !== undefined)
    return {
      kind: 'blocked_on_children',
      runId: run.id,
      nodeId: block.nodeId,
      childRunIds: [...block.childRunIds],
    };

  const wait = run.metadata?.wait;
  if (!isWorkflowWaitContext(wait)) return removedPauseAttention(run);
  switch (wait.kind) {
    case 'quota':
      return { kind: 'usage_limit', runId: run.id, nodeId: wait.nodeId, resumeAt: wait.resumeAt };
    case 'attention':
      if (wait.pauseId === undefined) return waitWithoutPauseId(run.id, wait);
      // Answered: it waits on the machine to continue it, not on an answer.
      return wait.answer === undefined
        ? openAttention(run.id, { ...wait, pauseId: wait.pauseId })
        : null;
    case 'event':
      return wait.pauseId === undefined ? waitWithoutPauseId(run.id, wait) : null;
    // A time wait continues on its deadline, with or without a pause id; a children wait
    // was read as a block above.
    case 'time':
    case 'children':
      return null;
  }
}

/**
 * A paused run with no wait an older version recorded at an approval gate this build
 * removed (`metadata.approval`), or with nothing recorded at all. This is the one reader
 * of `metadata.approval`, and only for its presence: nothing interprets, answers, resumes
 * or fails such a run; the operator abandons it. A stale `approval` beside a current wait
 * never reaches here: the wait is read first.
 */
function removedPauseAttention(run: RunAttentionInput): RunAttention {
  return run.metadata?.approval !== undefined
    ? unreadableAttention(
        run.id,
        'removed_approval_gate',
        'paused by an older version at an approval gate, which 0.20 removed'
      )
    : unreadableAttention(run.id, 'paused_without_wait', 'paused with no durable wait recorded');
}

/**
 * Why anything but `abandon` is refused for `run`, when an older version paused it at a
 * pause shape this build removed: the unreadable attention `pausedAttention` gives it.
 * Resume (the operator route and the engine's claim), answer and label admission, and
 * signal read this one rule; a ref on such a run reads its unreadable item
 * (`readAttentionQueueItemByRef`). None of them decides that pause another way.
 */
export function removedPauseRefusal(run: RunAttentionInput): string | undefined {
  if (run.status !== 'paused') return undefined;
  const attention = pausedAttention(run);
  if (attention?.kind !== 'unreadable' || !isRemovedPauseReason(attention.reason)) return undefined;
  return (
    `Run ${run.id} takes only abandon: it was ${attention.detail}. ` +
    `Abandon it with runAbandon (on the CLI: \`archon workflow abandon --run ${run.id}\`).`
  );
}

/** Whether an unreadable reason names a pause shape this build removed. */
export function isRemovedPauseReason(
  reason: RunAttentionUnreadableReason
): reason is 'removed_approval_gate' | 'wait_without_pause_id' {
  return reason === 'removed_approval_gate' || reason === 'wait_without_pause_id';
}

/** Whether nothing but an abandon works on a run with this reason, whatever it was paused at. */
export function takesOnlyAbandon(
  reason: RunAttentionUnreadableReason
): reason is 'removed_approval_gate' | 'wait_without_pause_id' | 'workflow_not_loadable' {
  return isRemovedPauseReason(reason) || reason === 'workflow_not_loadable';
}

/** An event or attention wait an older version recorded before pauses had an identity. */
function waitWithoutPauseId(runId: string, wait: WorkflowWaitContext): RunAttention {
  return unreadableAttention(
    runId,
    'wait_without_pause_id',
    `paused by an older version at ${wait.kind} wait '${workflowWaitStepName(wait)}', recorded without a pause identity`
  );
}

/** The attention an unanswered attention wait asks for. */
export function openAttention(
  runId: string,
  wait: WorkflowAttentionWaitContext & { pauseId: string }
): Extract<RunAttention, { kind: 'attention' }> {
  const occurrence = wait.pauseId;
  return {
    kind: 'attention',
    runId,
    nodeId: workflowWaitStepName(wait),
    message: wait.message,
    occurrence,
    ref: runItemRef(runId, occurrence),
    form: attentionForm(wait),
    options: [...attentionOptions(wait)],
    ...(wait.other === true ? { other: true } : {}),
    ...(wait.recommendation !== undefined ? { recommendation: wait.recommendation } : {}),
    ...(wait.artifacts !== undefined ? { artifacts: wait.artifacts } : {}),
    ...(wait.deadlineAt !== undefined ? { deadline: wait.deadlineAt } : {}),
  };
}

/** The run-attention of a run the attention queue lists. */
export type QueuedRunAttention = Extract<
  RunAttention,
  { kind: 'attention' | 'usage_limit' | 'unreadable' | 'stalled_tool_calls' }
>;

/**
 * The run-attention that puts `run` in the attention queue, if any: a paused run with a
 * pause someone must answer, a paused run waiting for a provider usage or rate limit,
 * which an operator may want to see or cancel, a paused run nothing can read or will
 * continue, which needs someone to look, or a running run with stalled tool calls. The queue's list and single read both build items by this one rule.
 */
export function queuedRunAttention(
  run: RunAttentionInput,
  attention: RunAttention | null = runAttention(run)
): QueuedRunAttention | undefined {
  if (attention?.kind === 'stalled_tool_calls')
    return run.status === 'running' ? attention : undefined;
  if (run.status !== 'paused' || attention === null) return undefined;
  switch (attention.kind) {
    case 'attention':
    case 'usage_limit':
    case 'unreadable':
      return attention;
    default:
      return undefined;
  }
}

/**
 * True when the attention queue reads `run`: a queue item on its own
 * (`queuedRunAttention`), or a paused parent blocked on sub-runs, which resolves to a
 * child's item or, when its sub-run tree cannot be read, to an unreadable item of its own.
 */
export function isAttentionQueueRow(run: RunAttentionInput): boolean {
  const attention = runAttention(run);
  return (
    queuedRunAttention(run, attention) !== undefined ||
    // A host that gave up on it records why; the queue lists it while it applies.
    (run.status === 'paused' && readContinuationGiveUp(run.metadata ?? {}) !== undefined) ||
    (run.status === 'paused' && attention?.kind === 'blocked_on_children')
  );
}

/** The identity a continuation host claims an answered pause by. */
export interface PauseContinuation {
  nodeId: string;
  pauseId: string;
}

/**
 * The attention wait a paused run sits at, if the continuation host continues it once it
 * is answered. `answered` says whether that has happened, and `deadlineAt` when the engine
 * answers it by itself, if it has a deadline. This is the one place that
 * decides which answerable pauses the engine continues by itself.
 *
 * Excluded: any container run (the host cannot resume one), a run released for its source,
 * paused by an operator or asked to stop (its wait is history, `pauseContextsAreHistory`), and a wait
 * from before `pauseId` existed (no identity to claim against). Time and event waits
 * continue on their deadline instead (`pendingWorkflowWaitDeadline`).
 */
export function continuablePause(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): (PauseContinuation & { answered: boolean; deadlineAt?: string }) | undefined {
  if (run.status !== 'paused' || isContainerRun(run) || pauseContextsAreHistory(run))
    return undefined;
  const wait = run.metadata.wait;
  if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || wait.pauseId === undefined)
    return undefined;
  return {
    nodeId: wait.nodeId,
    pauseId: wait.pauseId,
    answered: wait.answer !== undefined,
    ...(wait.deadlineAt !== undefined ? { deadlineAt: wait.deadlineAt } : {}),
  };
}

/**
 * The answered pause a paused run is waiting to be continued past, if it has one.
 * Answering only records the answer; continuing is the continuation host's job, so an
 * answer given through any surface moves the run on.
 */
export function answeredPauseContinuation(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): PauseContinuation | undefined {
  const pause = continuablePause(run);
  return pause?.answered === true ? { nodeId: pause.nodeId, pauseId: pause.pauseId } : undefined;
}

/**
 * The unanswered question a paused run sits at whose deadline has passed, if any: a wake
 * pass records its expiry (`expiredAttentionWait`) and then continues the run as an answered one.
 */
export function overduePause(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  now: Date
): PauseContinuation | undefined {
  const pause = continuablePause(run);
  return pause?.answered === false &&
    pause.deadlineAt !== undefined &&
    Date.parse(pause.deadlineAt) <= now.getTime()
    ? { nodeId: pause.nodeId, pauseId: pause.pauseId }
    : undefined;
}

/**
 * The source release of a paused run a continuation host claims by itself, if it has one.
 * Excluded: any container run, which is only resumed by hand, and a run asked to stop, whose
 * resume would undo the cancel.
 */
export function continuableSourceRelease(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): SourceRelease | undefined {
  if (run.status !== 'paused' || isContainerRun(run) || runStopRequest(run) !== undefined)
    return undefined;
  return readSourceRelease(run.metadata);
}
