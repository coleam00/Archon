import { COMPILED_LOOP_COMMAND, type LoopWithCompiledCommand } from '../../compiled-command';
import type { LoopNode, NodeOutput } from '../../schemas';
import {
  TOLERATED_STUB_REASON,
  firstOperationalFailure,
  hasAuthoredStub,
  loadDryRunCommand,
  recordFailed,
  resolveText,
  stubFor,
  withResolution,
  type DryRunContext,
} from '../context';
import { completionReason, unmetCompletionReason } from '../loop-completion';
import type { LoopCheck } from '../schemas';
import { completedOutput, generatedStubFor } from '../stubs';
import { evaluateLoopCompletion } from '../until-bash';
import { nodeTypeName } from '../../node-type-name';

async function loadLoopTemplate(node: LoopNode, ctx: DryRunContext): Promise<string> {
  if (node.loop.prompt !== undefined) return node.loop.prompt;
  const command = node.loop.command ?? '';
  const compiled = (node.loop as typeof node.loop & LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND];
  const hasCompiledError = compiled !== undefined && typeof compiled.error === 'string';
  const hasCompiledPrompt = compiled !== undefined && typeof compiled.prompt === 'string';
  if (hasCompiledError && !hasCompiledPrompt) throw new Error(compiled.error);
  if (hasCompiledPrompt && !hasCompiledError) return compiled.prompt;
  if (compiled !== undefined) {
    throw new Error(
      `Loop node '${node.id}' has malformed compiled command metadata for '${command}' — expected exactly one string prompt or error.`
    );
  }
  return loadDryRunCommand(ctx, node, command);
}

function missingLoopOutput(
  node: LoopNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  resolvedText: string,
  iteration?: number
): NodeOutput | undefined {
  ctx.missingStubs.add(node.id);
  if (node.trigger_rule !== 'all_done') {
    recordFailed(
      node,
      outputs,
      ctx,
      `Missing reachable stub for node '${node.id}'`,
      resolvedText,
      iteration
    );
    return;
  }
  // A generated placeholder always completes: `until_field` stubs as true, and an
  // `until_bash` probe either runs (--exec-code) or is assumed to pass.
  return completedOutput(node, generatedStubFor(node));
}

export async function simulateLoop(
  node: LoopNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  let previous = '';
  const template = await loadLoopTemplate(node, ctx);
  let resolvedText = template;
  let last: NodeOutput | undefined;
  let lastCheck: LoopCheck | undefined;
  let tolerated = false;
  for (let current = 1; current <= node.loop.max_iterations; current++) {
    // A parallel peer may already have failed the run; start no further round or probe.
    if (firstOperationalFailure(ctx.trace)) return;
    resolvedText = resolveText(template, ctx, outputs, 'prompt', previous);
    const stub = stubFor(node, ctx, current);
    const hydrated =
      stub === undefined
        ? missingLoopOutput(node, outputs, ctx, resolvedText, iteration)
        : completedOutput(node, stub);
    if (hydrated === undefined) return;
    if (!hasAuthoredStub(node, ctx)) ctx.generatedOutputs.add(hydrated);
    tolerated = stub === undefined;
    const completion = await evaluateLoopCompletion(node, hydrated, outputs, ctx, last);
    last = hydrated;
    previous = hydrated.output;
    if (completion.kind !== 'incomplete') {
      recordLoopCompletion(
        node,
        hydrated,
        outputs,
        ctx,
        resolvedText,
        completionReason(completion, node.loop, current),
        tolerated,
        iteration
      );
      return;
    }
    lastCheck = completion.check;
  }
  const unmet = unmetCompletionReason(node.loop, lastCheck);
  if (node.loop.on_exhausted === 'complete' && last !== undefined) {
    recordLoopCompletion(
      node,
      last,
      outputs,
      ctx,
      resolvedText,
      `reached max iterations (${String(node.loop.max_iterations)}) ${unmet}; completed with the last output (on_exhausted: complete)`,
      tolerated,
      iteration,
      lastCheck
    );
    return;
  }
  recordFailed(
    node,
    outputs,
    ctx,
    `Loop exceeded max iterations (${String(node.loop.max_iterations)}) ${unmet}`,
    resolvedText,
    iteration,
    { lastCheck }
  );
}

function recordLoopCompletion(
  node: LoopNode,
  hydrated: NodeOutput,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  resolvedText: string,
  reason: string,
  tolerated: boolean,
  iteration?: number,
  lastCheck?: LoopCheck
): void {
  if (tolerated) ctx.toleratedMissingStubs.add(node.id);
  outputs.set(node.id, hydrated);
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'stubbed',
    reason: `${tolerated ? `${TOLERATED_STUB_REASON}; ` : ''}${reason}`,
    resolvedText,
    output: hydrated.output,
    ...(iteration ? { iteration } : {}),
    ...(lastCheck ? { lastCheck } : {}),
    ...withResolution(node, ctx),
  });
}
