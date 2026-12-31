import {
  resolveChildRunInputs,
  resolveFanOutItems,
  resolveFanOutStaticInputs,
} from '../../dag/nodes/fan-out-shared';
import {
  isWorkflowNode,
  type ComposeFanOutNode,
  type NodeOutput,
  type WorkflowNode,
} from '../../schemas';
import {
  bindingShellContext,
  hasAuthoredStub,
  recordFailed,
  stubFor,
  type DryRunContext,
} from '../context';
import { nodeTypeName } from '../../node-type-name';
import { completedOutput, type DryRunStubValue } from '../stubs';

function resolveChildRunStub(
  node: WorkflowNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): { stub: DryRunStubValue; state: 'completed' | 'stubbed' } | undefined {
  let itemCount: number | undefined;
  if (node.fan_out !== undefined) {
    const shellContext = bindingShellContext(ctx, outputs);
    const resolvedItems = resolveFanOutItems(node, shellContext, node.fan_out, ctx.inputs);
    if ('error' in resolvedItems) throw new Error(resolvedItems.error);
    const resolvedInputs = resolveFanOutStaticInputs(node, shellContext, ctx.inputs);
    if ('error' in resolvedInputs) throw new Error(resolvedInputs.error);
    itemCount = resolvedItems.items.length;
    if (itemCount === 0) return { stub: [], state: 'completed' };
  }
  // Only authored stubs can stand in for child runs; generated placeholders cannot.
  if (!hasAuthoredStub(node, ctx)) return undefined;
  const stub = stubFor(node, ctx, iteration);
  if (stub === undefined) return undefined;
  if (itemCount !== undefined && !Array.isArray(stub)) {
    throw new Error(`Stub for fan-out workflow node '${node.id}' must be a JSON array`);
  }
  if (itemCount !== undefined && Array.isArray(stub) && stub.length !== itemCount) {
    throw new Error(
      `Stub for fan-out workflow node '${node.id}' must contain one result per item (expected ${itemCount}, received ${stub.length})`
    );
  }
  if (node.fan_out === undefined && node.with !== undefined) {
    resolveChildRunInputs(node.id, node.with, bindingShellContext(ctx, outputs), ctx.inputs);
  }
  return { stub, state: 'stubbed' };
}

export function simulateChildRunNode(
  node: WorkflowNode | ComposeFanOutNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): void {
  const result = isWorkflowNode(node)
    ? resolveChildRunStub(node, outputs, ctx, iteration)
    : undefined;
  if (result !== undefined) {
    const hydrated = completedOutput(node, result.stub);
    outputs.set(node.id, hydrated);
    ctx.trace.push({
      nodeId: node.id,
      nodeType: nodeTypeName(node),
      state: result.state,
      output: hydrated.output,
      ...(iteration ? { iteration } : {}),
    });
    return;
  }
  recordFailed(
    node,
    outputs,
    ctx,
    `Dry-run does not execute reachable ${nodeTypeName(node)} nodes`,
    undefined,
    iteration
  );
}
