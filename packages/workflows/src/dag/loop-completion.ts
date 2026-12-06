import { safeSendMessage } from '../platform-messages';
import type { ApprovalContext, LoopGroupNode, LoopNode } from '../schemas';
import type { LoopCompletionChannel } from '../schemas/loop';
import { getLog } from './log';
import type { RunLayersContext } from './run-context';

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
  const output = gate.signaledOutput ?? '';
  // Impossible by construction today (the gate writes signaledOutput whenever
  // completionSignaled is true) — this warn guards a future decoupling so a
  // finalize that silently loses the iteration output is diagnosable.
  if (output === '') {
    getLog().warn(
      { workflowRunId: ctx.workflowRun.id, nodeId: node.id },
      'loop_node.finalize_missing_signaled_output'
    );
  }
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `${node.kind === 'loop' ? 'Loop node' : 'Loop-group node'} '${node.id}' accepted after a completion condition was met (no re-run)`,
    { workflowId: ctx.workflowRun.id, nodeName: node.id }
  );
  // The signaled iteration's structured payload (#2637) keeps this route's NodeOutput
  // identical to natural completion. Gates from before #2637 carry none: text only.
  return { output, structuredOutput: gate.signaledStructuredOutput ?? undefined };
}
