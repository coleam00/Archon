import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { waitMessageRenderer } from './attention-message';
import {
  pauseWaitRespectingExternalTransition,
  runOrStagePause,
  sendPauseNotice,
} from '../../pause';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { nodeInvocationKey } from '../../../node-record-reader';
import { finishNodeExecution } from '../../../node-execution';
import type { NodeExecutionRecord } from '../../../schemas/node-execution';
import { serializeNodeOutput, type NodeExecutionResult } from '../../../node-record-serialization';
import {
  persistNodeEvent,
  recordDerivedNodeState,
  recordNodeState,
} from '../../../node-event-write';
import { type WorkflowCommandSurface, spellRunCommand } from '../../../deps';
import { pauseAnswerLines } from '../../../pause-answer';
import { openAttention } from '../../../schemas/run-attention';
import {
  attentionForm,
  isAttentionExpiry,
  type AttentionAnswer,
  type WorkflowAttentionWaitContext,
} from '../../../schemas/workflow-run';
import { waitOutputFormat } from '../../../schemas/wait-node';
import type { WaitCondition, WaitNode, WorkflowNodeWaitContext } from '../../../schemas';
import { type BodySessionCursorAncestry, type SessionCursor } from '../../../schemas';
import { readWorkflowWaitContext, waitCondition } from '../../../schemas';
import type { ArtifactPointer } from '../../../schemas/artifact-pointer';
import { workflowWaitDue } from '../../../schemas/run-wait';
import { waitCompletionEvents } from '../../../store';
import { declaredOutputPathsFromSchema, type JsonValue } from '../../../output-ref';
import { getLog } from '../../log';
import { getStaleCachedDependencies } from '../../stale-dependencies';
import { beginExecution, type RunLayersContext } from '../../run-context';
import { resolveAttentionAsk } from '../../attention-ask';
import { armTimedWait, waitResult } from '../../timed-wait';
import { resolveAttentionDeclaration } from '../../references';
import { checkQuestionArtifacts } from '../../../artifact-pointer';

export interface WaitLoopOwner {
  groupId: string;
  iteration: number;
  sessionId: string | null;
  sessionProvider: string | null;
  bodySessionCursors?: Record<string, SessionCursor>;
  bodySessionCursorAncestry?: BodySessionCursorAncestry;
}

/** An answer a resume discarded: the occurrence it answered and what changed since. */
interface DiscardedAnswer {
  readonly occurrence: string;
  readonly changed: readonly string[];
}

/**
 * The persisted wait context this invocation resumes: the run's stored wait when it
 * belongs to this node (or this loop-group iteration's body wait), unless it holds an
 * answer to a question this pass no longer asks. Then the wait starts fresh and
 * `discarded` says why.
 */
function resumableWaitContext(
  ctx: RunLayersContext,
  node: WaitNode,
  loopOwner: WaitLoopOwner | undefined,
  render: (text: string) => string
): { persisted: WorkflowNodeWaitContext | undefined; discarded?: DiscardedAnswer } {
  const raw = readWorkflowWaitContext(ctx.workflowRun.metadata?.wait);
  if (!raw || raw.kind === 'children') return { persisted: undefined };
  const owned =
    loopOwner === undefined
      ? raw.owner === 'node' && raw.nodeId === node.id
      : raw.owner === STORED_LOOP_KIND &&
        raw.nodeId === loopOwner.groupId &&
        raw.bodyWaitId === node.id &&
        raw.iteration === loopOwner.iteration;
  if (!owned) return { persisted: undefined };
  const discarded = staleAnswer(ctx, node, raw, render);
  return discarded === undefined ? { persisted: raw } : { persisted: undefined, discarded };
}

/**
 * An answer belongs to the question it answered: the message, form, options and named files
 * recorded when the wait paused; what is in those files is not compared. When a resume re-ran
 * something upstream (a failed node retried, an `always_run` producer, a stale cache) and the
 * question this pass renders differs, the answer is discarded so the run never acts on an
 * answer to a different question.
 *
 * A wait that was already re-asked once keeps its answer, so a question rendered from a
 * value that changes on every resume cannot be asked forever. An expiry is kept too: it says
 * nothing about the question, and asking again would start the deadline over.
 */
function staleAnswer(
  ctx: RunLayersContext,
  node: WaitNode,
  persisted: WorkflowNodeWaitContext,
  render: (text: string) => string
): DiscardedAnswer | undefined {
  if (
    persisted.kind !== 'attention' ||
    persisted.answer === undefined ||
    persisted.pauseId === undefined
  )
    return undefined;
  if (persisted.reaskedFrom !== undefined || isAttentionExpiry(persisted)) return undefined;
  if (persisted.owner === 'node' && ctx.priorCompletedNodes === undefined) return undefined;
  const condition = waitCondition(node.wait);
  if (condition.kind !== 'attention') return undefined;
  const {
    options = [],
    recommendation,
    artifacts = [],
  } = resolveAttentionDeclaration(node.id, condition, ctx.nodeOutputs, render);
  const same =
    render(condition.message).trim() === persisted.message &&
    condition.form === attentionForm(persisted) &&
    // Key order is not part of the question: a store may reorder object keys (jsonb does).
    isDeepStrictEqual(options, persisted.options ?? []) &&
    isDeepStrictEqual(recommendation, persisted.recommendation) &&
    isDeepStrictEqual(
      artifacts.map(pointerIdentity),
      (persisted.artifacts ?? []).map(pointerIdentity)
    );
  if (same) return undefined;
  const changed =
    ctx.priorCompletedNodes === undefined
      ? []
      : getStaleCachedDependencies(
          node,
          ctx.nodeOutputs,
          ctx.priorCompletedNodes,
          ctx.replayedFailures
        );
  getLog().warn(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id, changedDependencies: changed },
    'dag.wait_answer_discarded_stale_question'
  );
  return { occurrence: persisted.pauseId, changed };
}

/** What a pointer names, without what the pause found there. */
const pointerIdentity = ({ run_id, path }: ArtifactPointer): string[] => [run_id, path];

/** One invocation of a wait node: what it resumes, when it runs, and its execution record. */
interface WaitPass {
  ctx: RunLayersContext;
  node: WaitNode;
  loopOwner: WaitLoopOwner | undefined;
  now: Date;
  render: (text: string) => string;
  pauseFields: ReturnType<typeof waitMessageRenderer>['pauseFields'];
  persisted: WorkflowNodeWaitContext | undefined;
  discarded: DiscardedAnswer | undefined;
  execution: NodeExecutionRecord | undefined;
}

/** Execute a durable wait without holding a subprocess or provider slot. */
export async function executeWaitNode(
  ctx: RunLayersContext,
  node: WaitNode,
  loopOwner?: WaitLoopOwner
): Promise<NodeExecutionResult> {
  const now = new Date();
  const { render, pauseFields } = waitMessageRenderer(ctx, node, loopOwner);
  const { persisted, discarded } = resumableWaitContext(ctx, node, loopOwner, render);
  const execution = await beginWaitExecution(ctx, node, persisted);
  const pass = { ctx, node, loopOwner, now, render, pauseFields, persisted, discarded, execution };
  const context = persisted ?? (await armWait(pass));
  return isResumable(pass, context) ? settleWait(pass, context) : pauseWait(pass, context);
}

/**
 * The invocation a resume left unfinished, or a fresh one for a wait that is not yet
 * persisted. A persisted wait with no unfinished invocation records nothing new.
 */
async function beginWaitExecution(
  ctx: RunLayersContext,
  node: WaitNode,
  persisted: WorkflowNodeWaitContext | undefined
): Promise<NodeExecutionRecord | undefined> {
  const execution =
    ctx.unfinishedInvocations?.get(
      nodeInvocationKey(ctx.stepNamePrefix + node.id, ctx.loopGroupPath)
    ) ?? (persisted === undefined ? beginExecution(ctx, node) : undefined);
  if (execution !== undefined && persisted === undefined) {
    await recordNodeState({ store: ctx.deps.store, logDir: ctx.logDir }, execution);
  }
  return execution;
}

function waitOwner(node: WaitNode, loopOwner: WaitLoopOwner | undefined) {
  if (loopOwner === undefined) return { owner: 'node', nodeId: node.id } as const;
  return {
    owner: STORED_LOOP_KIND,
    nodeId: loopOwner.groupId,
    bodyWaitId: node.id,
    iteration: loopOwner.iteration,
    sessionId: loopOwner.sessionId,
    sessionProvider: loopOwner.sessionProvider,
    ...(loopOwner.bodySessionCursors !== undefined
      ? { bodySessionCursors: loopOwner.bodySessionCursors }
      : {}),
    ...(loopOwner.bodySessionCursorAncestry !== undefined
      ? { bodySessionCursorAncestry: loopOwner.bodySessionCursorAncestry }
      : {}),
  } as const;
}

/** A fresh wait context for the node's condition, resolved against this pass. */
async function armWait(pass: WaitPass): Promise<WorkflowNodeWaitContext> {
  const { node, now } = pass;
  const owner = waitOwner(node, pass.loopOwner);
  const condition = waitCondition(node.wait);
  if (condition.kind === 'attention') {
    return { ...owner, ...(await armAttention(pass, condition)) };
  }
  return {
    ...owner,
    pauseId: randomUUID(),
    ...armTimedWait(node.id, condition, now, pass.ctx, pass.ctx.inputs),
  };
}

async function armAttention(
  pass: WaitPass,
  condition: Extract<WaitCondition, { kind: 'attention' }>
) {
  const { node, render, discarded } = pass;
  const { message, options, recommendation, artifacts, labels } = resolveAttentionAsk(
    node.id,
    condition,
    pass.ctx.nodeOutputs,
    render
  );
  const checked = await checkQuestionArtifacts(artifacts ?? [], pass.ctx.workflowRun);
  if ('refusal' in checked) throw new Error(`Wait node '${node.id}': ${checked.refusal}`);
  return {
    kind: 'attention',
    waitingSince: pass.now.toISOString(),
    message,
    pauseId: randomUUID(),
    form: condition.form,
    ...(options !== undefined ? { options } : {}),
    ...(condition.other === true ? { other: true as const } : {}),
    ...(recommendation !== undefined ? { recommendation } : {}),
    ...(checked.artifacts.length > 0 ? { artifacts: checked.artifacts } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(condition.deadlineMs !== undefined
      ? { deadlineAt: new Date(pass.now.getTime() + condition.deadlineMs).toISOString() }
      : {}),
    ...(discarded !== undefined ? { reaskedFrom: discarded.occurrence } : {}),
    ...pass.pauseFields,
  } as const;
}

/** True when the wait completes on this pass instead of pausing. */
function isResumable(pass: WaitPass, context: WorkflowNodeWaitContext): boolean {
  if (context.kind !== 'attention') return workflowWaitDue(context, pass.now.getTime());
  // An answered attention wait completes with its answer. A `resume` without one completes only a
  // message-form wait, with empty text, unless it named steps to do again (`staysOpen`); any other
  // form pauses again until it is answered.
  return (
    pass.persisted !== undefined &&
    (context.answer !== undefined ||
      (attentionForm(context) === 'message' && context.staysOpen !== true))
  );
}

/** Persist the wait and pause the run; an attention wait also notifies the conversation. */
async function pauseWait(
  pass: WaitPass,
  held: WorkflowNodeWaitContext
): Promise<NodeExecutionResult> {
  // `staysOpen` was for the resume that got here; the next one decides for itself.
  const context = held.kind === 'attention' ? { ...held, staysOpen: undefined } : held;
  const { ctx, node, persisted, execution } = pass;
  const { workflowRun, deps, platform, stepNamePrefix, logDir } = ctx;
  return runOrStagePause(
    ctx,
    async () => {
      let stagedOutput: NodeExecutionResult | undefined;
      if (ctx.containerPause !== undefined && execution !== undefined) {
        stagedOutput = await recordNodeState(
          { store: deps.store, logDir },
          finishNodeExecution(
            execution,
            { status: 'suspended', point: 'wait' },
            { output: { text: '' } }
          )
        );
      }
      const paused = await pauseWaitRespectingExternalTransition(
        deps,
        workflowRun.id,
        context,
        persisted === undefined
          ? { kind: 'started', stepName: stepNamePrefix + node.id }
          : { kind: 'continued' },
        ctx.containerPause
      );
      if (paused && context.kind === 'attention' && context.pauseId !== undefined) {
        await sendPauseNotice(
          deps,
          platform,
          ctx.conversationId,
          workflowRun.id,
          node.id,
          context.pauseId,
          stepNamePrefix + node.id,
          attentionNotification(
            platform,
            workflowRun.id,
            { ...context, pauseId: context.pauseId },
            pass.discarded
          )
        );
      }
      if (paused && stagedOutput !== undefined) return stagedOutput;
      if (execution === undefined) return { state: 'running', output: '' };
      if (!paused) return serializeNodeOutput(execution);
      return recordNodeState(
        { store: deps.store, logDir },
        finishNodeExecution(
          execution,
          { status: 'suspended', point: 'wait' },
          { output: { text: '' } }
        )
      );
    },
    selected => {
      if (selected && ctx.containerPause !== undefined)
        ctx.containerPause.selected = { kind: 'wait', context };
      return execution === undefined
        ? { state: 'running', output: '' }
        : serializeNodeOutput(execution);
    }
  );
}

/** Complete the node with the wait's outcome, clearing a persisted wait cursor. */
async function settleWait(
  pass: WaitPass,
  context: WorkflowNodeWaitContext
): Promise<NodeExecutionResult> {
  const { ctx, node, persisted, execution } = pass;
  const { workflowRun, deps, logDir } = ctx;
  const result = waitResult(pass.now, context);
  // An attention wait's node output is its answer; the wait outcome row keeps `result`.
  const answer = context.kind === 'attention' ? (context.answer ?? { text: '' }) : undefined;
  const nodeValue =
    context.kind === 'attention' && answer !== undefined
      ? attentionOutput(context, answer)
      : result;
  const output = JSON.stringify(nodeValue);
  const declaredOutputPaths = declaredOutputPathsFromSchema(waitOutputFormat(node.wait));
  const completed =
    execution === undefined
      ? undefined
      : finishNodeExecution(
          execution,
          { status: 'completed' },
          {
            durationMs: result.waited_ms,
            output: { text: output, structured: nodeValue, declaredOutputPaths },
          }
        );
  const completion = {
    stepName: ctx.stepNamePrefix + node.id,
    result,
    ...(answer !== undefined ? { answer } : {}),
    execution: completed,
  };
  if (persisted !== undefined) {
    const outcome = await deps.store.clearWorkflowWaitContext(workflowRun.id, context, completion);
    if (!outcome.cleared) {
      throw new Error(`Wait node '${node.id}' lost ownership of its persisted wait cursor`);
    }
    // The store wrote the node_completed row inside the cursor-clearing transaction and
    // handed it back; the transcript and emitter derive from that row, not a rebuilt one.
    await recordDerivedNodeState({ logDir }, node, outcome.nodeEvent);
  } else {
    const rows = waitCompletionEvents(workflowRun.id, completion);
    await deps.store.createWorkflowEvent(rows.outcome);
    await persistNodeEvent(deps.store, rows.node);
    await recordDerivedNodeState({ logDir }, node, rows.node);
  }
  if (completed !== undefined) return serializeNodeOutput(completed);
  return { state: 'completed', output, structuredOutput: nodeValue, declaredOutputPaths };
}

/**
 * What the next node reads from an answered attention wait: the answer, plus the chosen
 * option's `value` on a `select` wait whose option declares one. The value is read from
 * the persisted options, so the recorded answer keeps its own shape.
 */
function attentionOutput(
  wait: WorkflowAttentionWaitContext,
  answer: AttentionAnswer
): AttentionAnswer | (AttentionAnswer & { value: JsonValue }) {
  if (!('decision' in answer) || attentionForm(wait) !== 'select') return answer;
  const value = wait.options?.find(option => option.id === answer.decision)?.value;
  return value === undefined ? answer : { ...answer, value };
}

/** The message an attention wait sends when it pauses: the question and how to answer it. */
export function attentionNotification(
  surface: WorkflowCommandSurface,
  runId: string,
  wait: WorkflowAttentionWaitContext & { pauseId: string },
  discarded?: DiscardedAnswer
): string {
  const answer = pauseAnswerLines(surface, openAttention(runId, wait));
  const changed =
    discarded === undefined
      ? []
      : [
          `Your earlier answer was discarded because ${discarded.changed.length > 0 ? discarded.changed.join(', ') : 'what this question is built from'} changed, so the question below is not the one you answered.`,
        ];
  return [
    `⏸️ **Workflow run \`${runId}\` needs attention**`,
    ...changed,
    wait.message,
    [...answer, `Abandon: \`${spellRunCommand(surface, 'abandon', runId)}\``].join('\n'),
  ].join('\n\n');
}
