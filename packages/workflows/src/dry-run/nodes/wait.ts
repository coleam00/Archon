import { isDeepStrictEqual } from 'node:util';
import { resolveAttentionAsk } from '../../dag/attention-ask';
import { armTimedWait, waitResult, type TimedWaitCondition } from '../../dag/timed-wait';
import { substituteWaitMessage } from '../../dag/references';
import {
  type AttentionAnswer,
  attentionAnswerSchema,
  attentionAnswerProblem,
} from '../../schemas/workflow-run';
import {
  waitCondition,
  type DagNode,
  type NodeOutput,
  type WaitCondition,
  type WaitNode,
} from '../../schemas';
import { workflowWaitDue } from '../../schemas/run-wait';
import {
  EXPIRED_ATTENTION_DECISION,
  workflowWaitResultSchema,
  type AttentionOption,
  type WorkflowWaitResult,
} from '../../schemas/wait-node';
import { DRY_RUN_ID, authoredStub, hasAuthoredStub, stubFor, type DryRunContext } from '../context';
import { completedOutput, type DryRunStubValue } from '../stubs';
import { nodeTypeName } from '../../node-type-name';

export function simulateWait(
  node: WaitNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): void {
  const condition = waitCondition(node.wait);
  const attention = resolveSimulatedAttentionAsk(node, outputs, ctx);
  const resolvedText = attention?.message;
  const attentionAsk = attention?.trace;
  // An authored stub completes the wait, as an answer, a signal or the clock does in a
  // real run. Without one the simulation stops where the run would pause.
  const completion = stubbedCompletion(
    node,
    condition,
    attention?.options,
    outputs,
    ctx,
    iteration
  );
  if (completion !== undefined) {
    const hydrated = completedOutput(node, completion.value);
    outputs.set(node.id, hydrated);
    ctx.trace.push({
      nodeId: node.id,
      nodeType: nodeTypeName(node),
      state: 'stubbed',
      reason: completion.reason,
      ...(resolvedText !== undefined ? { resolvedText } : {}),
      output: hydrated.output,
      ...(attentionAsk !== undefined ? { attentionAsk } : {}),
      ...(iteration ? { iteration } : {}),
    });
    return;
  }
  outputs.set(node.id, { state: 'pending', output: '' });
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'paused',
    reason: 'durable wait',
    ...(resolvedText !== undefined ? { resolvedText } : {}),
    ...(attentionAsk !== undefined ? { attentionAsk } : {}),
    ...(iteration ? { iteration } : {}),
  });
  ctx.halted = 'paused';
}

/** What the node's authored stub completes the wait with, or undefined when it has none. */
function stubbedCompletion(
  node: WaitNode,
  condition: WaitCondition,
  options: readonly AttentionOption[] | undefined,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration: number | undefined
): { reason: string; value: DryRunStubValue } | undefined {
  if (condition.kind !== 'attention') {
    const stub = authoredStub(node, ctx, iteration);
    if (stub === undefined) return undefined;
    return {
      reason: 'completed by stub',
      value: stubWaitResult(node, condition, stub, outputs, ctx),
    };
  }
  const answer = hasAuthoredStub(node, ctx) ? stubFor(node, ctx, iteration) : undefined;
  if (answer === undefined) return undefined;
  return { reason: 'answered by stub', value: stubAnswerOutput(node, condition, answer, options) };
}

function resolveSimulatedAttentionAsk(
  node: WaitNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
) {
  const condition = waitCondition(node.wait);
  if (condition.kind !== 'attention') return undefined;
  const render = (text: string): string =>
    substituteWaitMessage(
      text,
      { nodeOutputs: outputs, loopBodyScopes: ctx.loopBodyScopes },
      ctx.inputs,
      { workflowId: DRY_RUN_ID, artifactsDir: ctx.artifactsDir, stateDir: ctx.stateDir }
    );
  const ask = resolveAttentionAsk(node.id, condition, outputs, render);
  return {
    ...ask,
    trace: {
      form: condition.form,
      ...(ask.options !== undefined
        ? { options: ask.options.map(({ id, label, does }) => ({ id, label, does })) }
        : {}),
      ...(ask.recommendation !== undefined ? { recommendation: ask.recommendation } : {}),
      ...(ask.artifacts !== undefined ? { artifacts: ask.artifacts } : {}),
      ...(ask.labels !== undefined ? { labels: ask.labels } : {}),
      ...(condition.other === true ? { other: true as const } : {}),
    },
  };
}

/**
 * Hold a stubbed time or event wait to what the real wait can return: the wait is armed and
 * settled by the functions a run uses, on a clock that reads the stub's `waited_ms`, and the
 * stub must equal their result. This is the stub's only check, so every refusal can say what
 * the wait returns; the node's output contract is wider and names a field no author wrote.
 */
function stubWaitResult(
  node: WaitNode,
  condition: TimedWaitCondition,
  stub: DryRunStubValue,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
): WorkflowWaitResult {
  ctx.consumedStubs.add(node.id);
  const armed = armTimedWait(
    node.id,
    condition,
    new Date(0),
    { nodeOutputs: outputs, loopBodyScopes: ctx.loopBodyScopes },
    ctx.inputs
  );
  // An `until` wait starts at its own timestamp, so no verdict depends on today's date.
  const waitingSince = condition.kind === 'until' ? armed.resumeAt : armed.waitingSince;
  const authored = parsedStub(stub);
  const parsed = workflowWaitResultSchema.safeParse(authored);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(({ path, message }) =>
      path.length === 0 ? message : `'${path.join('.')}': ${message}`
    );
    const example = waitResult(new Date(armed.resumeAt), { ...armed, waitingSince });
    throw new Error(
      `Stub for node '${node.id}' is not a wait's result (${problems.join('; ')}); this wait can give ${JSON.stringify(example)}`
    );
  }
  const { status, waited_ms: waitedMs, payload } = parsed.data;
  const wait = {
    ...armed,
    waitingSince,
    ...(armed.kind === 'event' && status === 'satisfied'
      ? { signaledAt: waitingSince, ...(payload !== undefined ? { payload } : {}) }
      : {}),
  };
  const now = new Date(Date.parse(waitingSince) + waitedMs);
  if (!workflowWaitDue(wait, now.getTime())) {
    const shortest = Date.parse(wait.resumeAt) - Date.parse(waitingSince);
    throw new Error(
      `Stub for node '${node.id}' ends the wait before it is due: 'waited_ms' must be at least ${String(shortest)}`
    );
  }
  const result = waitResult(now, wait);
  if (!isDeepStrictEqual(authored, result)) {
    throw new Error(
      `Stub for node '${node.id}' is not a result this wait can give; it would give ${JSON.stringify(result)}`
    );
  }
  return result;
}

/** A string stub stands for a JSON document; text that is not one is judged as it is. */
function parsedStub(stub: DryRunStubValue): unknown {
  if (typeof stub !== 'string') return stub;
  try {
    return JSON.parse(stub);
  } catch {
    return stub;
  }
}

/**
 * Hold an authored answer to an attention wait to the options the wait declares, as
 * every answer surface does; the form's output contract alone accepts any decision. The
 * output is what the real wait returns: the answer, plus the chosen `select` option's
 * `value`. A stubbed `value` is dropped, because no answer supplies one in a real run. On a
 * wait with a deadline, `expired` stands for the engine's own answer, which has no text.
 */
function stubAnswerOutput(
  node: DagNode,
  condition: Extract<WaitCondition, { kind: 'attention' }>,
  answer: DryRunStubValue,
  options: readonly AttentionOption[] | undefined
): DryRunStubValue {
  // The output contract already held, so a string stub is one JSON document.
  const raw: unknown = typeof answer === 'string' ? JSON.parse(answer) : answer;
  const { value: stubbed, ...fields } = isPlainRecord(raw) ? raw : {};
  const parsed = attentionAnswerSchema.safeParse(fields);
  const chosen = chosenIds(parsed.data);
  if (condition.deadlineMs !== undefined && chosen.includes(EXPIRED_ATTENTION_DECISION)) {
    if (parsed.data?.text === '') return parsed.data;
    throw new Error(
      `Stub for node '${node.id}' decides '${EXPIRED_ATTENTION_DECISION}' with text, but the engine records that answer without any: set text to ''`
    );
  }
  const problem = attentionAnswerProblem(
    { form: condition.form, options, other: condition.other },
    { choose: chosen, text: parsed.data?.text ?? '' }
  );
  if (problem !== undefined)
    throw new Error(`Stub for node '${node.id}' (form '${condition.form}') ${problem}`);
  if (parsed.data === undefined) return answer;
  const { data } = parsed;
  const value =
    condition.form === 'select' && 'decision' in data
      ? options?.find(option => option.id === data.decision)?.value
      : undefined;
  if (value === undefined) return stubbed === undefined ? answer : data;
  return { ...data, value };
}

/** The option ids an answer chooses; an unparseable answer chooses nothing. */
function chosenIds(answer: AttentionAnswer | undefined): readonly string[] {
  if (answer === undefined) return [];
  if ('decisions' in answer) return answer.decisions;
  return 'decision' in answer ? [answer.decision] : [];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
