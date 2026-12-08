import { spellWorkflowCommand } from '../deps';
import { describeUnmetCompletion, detectCompletionSignal } from '../executor-shared';
import { ParentStatusReadError } from '../parent-status-read';
import { safeSendMessage } from '../platform-messages';
import type { ApprovalContext, LoopGroupNode, LoopNode } from '../schemas';
import { LOOP_COMPLETION_CHANNELS, type LoopCompletionChannel } from '../schemas/loop';
import type { WorkflowRunStatus } from '../schemas/run-status';
import { getLog } from './log';
import { sendPauseNotice } from './pause';
import type { RunLayersContext } from './run-context';
import { shouldContinueStreamingForStatus } from './run-control';

/** The words each loop kind uses in operator notices and log event names. */
const LOOP_KIND_WORDS = {
  loop: { label: 'Loop node', log: 'loop_node' },
  loop_group: { label: 'Loop-group node', log: 'loop_group_node' },
} as const satisfies Record<(LoopNode | LoopGroupNode)['kind'], { label: string; log: string }>;

/** The control fields both loop kinds share; `until_field` exists on `loop` alone. */
function loopControl(
  node: LoopNode | LoopGroupNode
): LoopNode['loop'] | LoopGroupNode['loop_group'] {
  return node.kind === 'loop' ? node.loop : node.loop_group;
}

function msgContext(
  ctx: Pick<RunLayersContext, 'workflowRun'>,
  node: LoopNode | LoopGroupNode
): { workflowId: string; nodeName: string } {
  return { workflowId: ctx.workflowRun.id, nodeName: node.id };
}

/** Cap for the iteration-output excerpt embedded in gate messages — keeps the
 *  persisted `metadata.approval.message` and SSE payloads bounded (mirrors the
 *  tool-input truncation used for progress events). */
export const GATE_EXCERPT_MAX = 500;

type LoopCompletionResults = {
  until: { signal: string; completed: boolean };
  until_bash: { completed: boolean };
  until_field: { field: string; completed: boolean };
};

export type LoopCompletionCheck = {
  [Channel in LoopCompletionChannel]: { channel: Channel } & LoopCompletionResults[Channel];
}[LoopCompletionChannel];

export function describeLoopCompletionCheck(check: LoopCompletionCheck): string {
  switch (check.channel) {
    case 'until':
      return `\`until\` signal (\`${check.signal}\`)`;
    case 'until_bash':
      return '`until_bash`';
    case 'until_field':
      return `\`until_field\` (\`${check.field}\`)`;
  }
  const unreachable: never = check;
  return unreachable;
}

/**
 * Build the honest interactive-gate message (#2074, change D): an engine-generated
 * status line naming the completion channels that fired (or every declared channel
 * when none fired), plus a bounded excerpt of the final iteration output, prepended
 * to the author's static `gate_message`. Shared by executeLoopNode and
 * executeLoopGroupNode so both gates tell the truth about the iteration they paused on.
 */
export function buildHonestGateMessage(
  completionChecks: LoopCompletionCheck[],
  lastIterationOutput: string,
  gateMessage: string
): string {
  const trimmed = lastIterationOutput.trim();
  const excerpt = trimmed.slice(0, GATE_EXCERPT_MAX);
  const completedChecks = completionChecks.filter(check => check.completed);
  const describedChecks = (completedChecks.length > 0 ? completedChecks : completionChecks).map(
    describeLoopCompletionCheck
  );
  const statusLine =
    completedChecks.length > 0
      ? `✅ Completion condition${completedChecks.length === 1 ? '' : 's'} met via ${describedChecks.join(' and ')}.`
      : `⚠️ No completion condition met in this iteration (${describedChecks.join(', ')}).`;
  const excerptBlock = excerpt
    ? `\n\n> ${excerpt}${trimmed.length > GATE_EXCERPT_MAX ? '…' : ''}`
    : '';
  return `${statusLine}${excerptBlock}\n\n${gateMessage}`;
}

/**
 * Finalize-on-approve (#2074) for a `loop` or `loop_group`: a gate that paused on a
 * completion-bearing iteration, resumed WITHOUT feedback, completes the node from the
 * output it paused with instead of running another iteration. Sends the operator notice
 * and returns that output; undefined when the resume must run an iteration. The caller
 * records the completion, because each node kind owns its execution record.
 */
export async function signaledCompletion(
  ctx: Pick<RunLayersContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopNode | LoopGroupNode,
  gate: ApprovalContext | undefined,
  feedbackGiven: boolean,
  /** Work that must succeed before the operator is told the node was accepted. */
  beforeNotice?: () => Promise<void>
): Promise<{ output: string; structuredOutput: unknown } | undefined> {
  if (gate?.completionSignaled !== true || feedbackGiven) return undefined;
  await beforeNotice?.();
  // Empty text is valid output (a quiet group iteration); only an absent value means the
  // gate lost what it paused on.
  const output = gate.signaledOutput ?? '';
  if (gate.signaledOutput === undefined || gate.signaledOutput === null) {
    getLog().warn(
      { workflowRunId: ctx.workflowRun.id, nodeId: node.id },
      'loop_node.finalize_missing_signaled_output'
    );
  }
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `${LOOP_KIND_WORDS[node.kind].label} '${node.id}' accepted after a completion condition was met (no re-run)`,
    msgContext(ctx, node)
  );
  // The signaled iteration's structured payload (#2637) keeps this route's NodeOutput
  // identical to natural completion. Gates from before #2637 carry none: text only.
  return { output, structuredOutput: gate.signaledStructuredOutput ?? undefined };
}

/** What one iteration offers the completion channels to read. */
export interface CompletionProbe<F> {
  /**
   * Haystacks for the `until` signal. Separate haystacks (a loop's prose and its
   * structured text) keep a signal on the final prose line detectable even when
   * grammar-constrained output also supplies a payload.
   */
  outputs: readonly string[];
  /** The iteration's structured payload, read by `until_field`. */
  payload?: unknown;
  /** Runs the `until_bash` script; a failure ends the node with the caller's record. */
  runUntilBash: (script: string) => Promise<boolean | { failed: F }>;
}

export type CompletionResult<F> =
  | { kind: 'checked'; checks: LoopCompletionCheck[] }
  | { kind: 'failed'; failure: F };

/**
 * The schema's completion channels in evaluation order. Field checks precede signals for
 * gate attribution; bash runs last (the schema lists it after `until`) so a cheaper
 * completed channel can suppress its potentially side-effecting subprocess.
 */
const EVALUATION_ORDER = [
  ...LOOP_COMPLETION_CHANNELS.filter(({ field }) => field === 'until_field'),
  ...LOOP_COMPLETION_CHANNELS.filter(({ field }) => field !== 'until_field'),
];

/**
 * Evaluate every declared completion channel for one iteration. A skipped `until_bash`
 * reports not completed. An undeclared channel is not evaluated: an undefined `until`
 * must never reach detectCompletionSignal, whose regexes would be built from the empty
 * string and match anything (#2563). `until_field` is declared on `loop` alone.
 */
export async function checkLoopCompletion<F>(
  control: Partial<Record<LoopCompletionChannel, string>>,
  probe: CompletionProbe<F>
): Promise<CompletionResult<F>> {
  const checks: LoopCompletionCheck[] = [];
  for (const { field: channel } of EVALUATION_ORDER) {
    const declared = control[channel];
    if (declared === undefined) continue;
    switch (channel) {
      case 'until_field': {
        const { payload } = probe;
        checks.push({
          channel,
          field: declared,
          completed:
            payload !== null &&
            typeof payload === 'object' &&
            (payload as Record<string, unknown>)[declared] === true,
        });
        break;
      }
      case 'until':
        checks.push({
          channel,
          signal: declared,
          completed: probe.outputs.some(output => detectCompletionSignal(output, declared)),
        });
        break;
      case 'until_bash': {
        let completed = false;
        if (!checks.some(check => check.completed)) {
          const bash = await probe.runUntilBash(declared);
          if (typeof bash !== 'boolean') return { kind: 'failed', failure: bash.failed };
          completed = bash;
        }
        checks.push({ channel, completed });
        break;
      }
      default: {
        const unhandled: never = channel;
        return unhandled;
      }
    }
  }
  return { kind: 'checked', checks };
}

/**
 * Whether a detected completion ends the loop. An interactive loop honors completion only
 * when the AI had user input to evaluate: on the first iteration of a fresh interactive
 * loop the user has seen nothing yet, so it always gates first, UNLESS the author opted
 * into autonomous completion via signal_completes (#2074). A non-interactive loop ends on
 * any completed channel. Each node kind derives `interactiveFirstRun` from its own resume
 * shape.
 */
export function completionEndsLoop(iteration: {
  completionDetected: boolean;
  interactiveFirstRun: boolean;
  signalCompletes: boolean;
}): boolean {
  const { completionDetected, interactiveFirstRun, signalCompletes } = iteration;
  return completionDetected && (!interactiveFirstRun || signalCompletes);
}

/** How a loop that ran out of iterations unmet ends; the caller records it. */
export type ExhaustionVerdict =
  | { kind: 'complete'; iterations: number; exhaustedAt: number }
  | { kind: 'fail'; iterations: number; maxIterations: number; message: string };

/**
 * The end of a loop that reached its iteration limit unmet: it completes under
 * `on_exhausted: complete`, and otherwise fails after telling the operator.
 */
export async function exhaustLoop(
  ctx: Pick<RunLayersContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopNode | LoopGroupNode,
  limits: { startIteration: number; iterationLimit: number }
): Promise<ExhaustionVerdict> {
  const { startIteration, iterationLimit } = limits;
  const { label, log } = LOOP_KIND_WORDS[node.kind];
  const control = loopControl(node);
  // A bare approve past the cap resumes beyond iterationLimit and runs nothing.
  const iterations = Math.max(iterationLimit, startIteration - 1);
  if (control.on_exhausted === 'complete') {
    getLog().info(
      { nodeId: node.id, maxIterations: iterationLimit },
      `${log}.max_iterations_reached_completed`
    );
    return { kind: 'complete', iterations, exhaustedAt: iterationLimit };
  }
  const message = `${label} '${node.id}' exceeded max iterations (${String(iterationLimit)}) ${describeUnmetCompletion(control)}`;
  getLog().warn(
    { nodeId: node.id, maxIterations: iterationLimit, signal: control.until },
    `${log}.max_iterations_reached`
  );
  await safeSendMessage(ctx.platform, ctx.conversationId, message, msgContext(ctx, node));
  return { kind: 'fail', iterations, maxIterations: iterationLimit, message };
}

/**
 * The operator notice for a completed loop. `exhaustedAt` is the iteration limit when the
 * loop ran out under `on_exhausted: complete`.
 */
export function loopCompletedNotice(
  node: LoopNode | LoopGroupNode,
  i: number,
  exhaustedAt?: number
): string {
  const { label } = LOOP_KIND_WORDS[node.kind];
  return exhaustedAt === undefined
    ? `${label} '${node.id}' completed after ${String(i)} iteration${i > 1 ? 's' : ''}`
    : `${label} '${node.id}' reached max iterations (${String(exhaustedAt)}) ${describeUnmetCompletion(loopControl(node))} and completed with its last output`;
}

/**
 * Tell the operator an interactive loop paused at its gate, and record the
 * `approval_requested` event. Sent only once the pause is persisted.
 */
export async function sendLoopGateNotice(
  ctx: Pick<RunLayersContext, 'deps' | 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopNode | LoopGroupNode,
  gate: {
    stepName: string;
    /** The paused gate's occurrence id, from `gateOccurrence`. */
    occurrence: string;
    iteration: number;
    honestMessage: string;
    completionDetected: boolean;
  }
): Promise<void> {
  const { deps, platform, conversationId, workflowRun } = ctx;
  const { stepName, iteration, honestMessage, completionDetected } = gate;
  const gateMsg =
    `⏸ **Input required** (${node.kind} \`${node.id}\`, iteration ${String(iteration)}): ${honestMessage}\n\n` +
    `Run ID: \`${workflowRun.id}\`\n` +
    `Respond: \`${spellWorkflowCommand(platform, `approve ${workflowRun.id} <your feedback>`)}\` | ` +
    `Cancel: \`${spellWorkflowCommand(platform, `reject ${workflowRun.id}`)}\``;
  await sendPauseNotice(
    deps,
    platform,
    conversationId,
    workflowRun.id,
    node.id,
    gate.occurrence,
    stepName,
    gateMsg
  );
  deps.store
    .createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: 'approval_requested',
      step_name: stepName,
      data: { message: honestMessage, iteration, completionSignaled: completionDetected },
    })
    .catch((err: Error) => {
      getLog().error(
        { err, nodeId: node.id, iteration },
        `${LOOP_KIND_WORDS[node.kind].log}.iteration_event_failed`
      );
    });
}

/**
 * The run status that stops a loop before iteration `i`, after telling the operator;
 * undefined when the loop goes on. `paused` is tolerated for the same reason as the
 * streaming check: a sibling approval node in the same topological layer may pause the
 * run while this loop is between iterations, and the loop continues its own iterations
 * regardless of unrelated pauses elsewhere in the DAG. A missing run row reads as
 * `deleted`.
 */
export async function stopStatusBetweenIterations(
  ctx: Pick<RunLayersContext, 'deps' | 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopNode | LoopGroupNode,
  i: number
): Promise<WorkflowRunStatus | 'deleted' | undefined> {
  const { label, log } = LOOP_KIND_WORDS[node.kind];
  const runStatus = await ctx.deps.store
    .getWorkflowRunStatus(ctx.workflowRun.id)
    .catch((cause: unknown) => {
      throw new ParentStatusReadError(ctx.workflowRun.id, node.id, cause);
    });
  if (shouldContinueStreamingForStatus(runStatus)) return undefined;
  const effectiveStatus = runStatus ?? 'deleted';
  getLog().info(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id, iteration: i, status: effectiveStatus },
    `${log}.stop_detected`
  );
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `${label} '${node.id}' stopped at iteration ${String(i)} (${effectiveStatus})`,
    msgContext(ctx, node)
  );
  return effectiveStatus;
}
