import type { FanOutConfig, WorkflowNode } from '../../schemas';
import type { JsonValue } from '../../output-ref';
import { substituteWorkflowVariables } from '../../workflow-variables';
import type { ChildWorkflowOutcome } from '../child-run';
import { isBindingDirectiveShape } from '../../schemas';
import {
  resolveRunInputs,
  nodeTemplateReferences,
  type ShellInputContext,
  resolveBindingDirective,
  resolveWorkflowValue,
} from '../references';

/**
 * Resolve a `workflow:` node's or runtime-width include's `with:` map for its child runs.
 * A binding directive (#5760) resolves as on a command/script node, so a failed or
 * fallback-less skipped producer throws before any child spawns; every other value keeps
 * the lenient {@link resolveWorkflowValue} path. Executor and dry-run both call this.
 */
export function resolveChildRunInputs(
  consumerId: string,
  withMap: Record<string, JsonValue>,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined
): Record<string, JsonValue> {
  const resolved: Record<string, JsonValue> = {};
  for (const [name, rawValue] of Object.entries(withMap)) {
    resolved[name] = isBindingDirectiveShape(rawValue)
      ? resolveBindingDirective(consumerId, name, rawValue, ctx)
      : resolveWorkflowValue(rawValue, ctx, runInputs, false);
  }
  return resolved;
}

export function resolveFanOutItems(
  node: Pick<WorkflowNode, 'id'>,
  ctx: ShellInputContext,
  fanOut: Pick<FanOutConfig, 'items'>
): { items: JsonValue[] } | { error: string } {
  const parentRun = ctx.workflowRun;
  let parsedItems: unknown;
  try {
    const { prompt: itemsResolved } = substituteWorkflowVariables(
      fanOut.items,
      parentRun.id,
      parentRun.user_message ?? '',
      ctx.artifactsDir,
      ctx.baseBranch,
      ctx.docsDir,
      ctx.issueContext,
      undefined,
      undefined,
      undefined,
      { references: nodeTemplateReferences(fanOut.items, ctx) }
    );
    parsedItems = JSON.parse(itemsResolved);
  } catch (err) {
    return {
      error: `fan_out.items on '${node.id}' could not be resolved to a JSON array: ${(err as Error).message}`,
    };
  }
  if (!Array.isArray(parsedItems)) {
    return {
      error:
        `fan_out.items on '${node.id}' resolved to ${typeof parsedItems}, not a JSON array. ` +
        `'${fanOut.items}' must reference a node output that produces a JSON array.`,
    };
  }
  return { items: parsedItems };
}

export function resolveFanOutStaticInputs(
  node: Pick<WorkflowNode, 'id' | 'with'>,
  ctx: ShellInputContext,
  parentInputs: Record<string, JsonValue> | undefined = resolveRunInputs(ctx.workflowRun)
): { inputs: Record<string, JsonValue> } | { error: string } {
  try {
    return { inputs: resolveChildRunInputs(node.id, node.with ?? {}, ctx, parentInputs) };
  } catch (err) {
    return {
      error: `fan_out 'with:' on '${node.id}' could not be resolved: ${(err as Error).message}`,
    };
  }
}

/**
 * A completed instance's element in a fan-out aggregate, for both the `workflow:` and the
 * composed join: its declared structured output when it has one, otherwise its text,
 * unparsed. Text that looks like JSON stays text, because structured output is the only
 * channel for a structured value.
 */
export function fanOutJoinElement(result: {
  output?: string;
  structuredOutput?: unknown;
}): JsonValue {
  return (
    result.structuredOutput !== undefined ? result.structuredOutput : (result.output ?? '')
  ) as JsonValue;
}

/**
 * Collectors check the reserved discriminator, not error/status fields a successful
 * payload may also contain. Only the engine writes it: a join refuses a completed instance
 * whose structured output carries it ({@link firstForgedFailureMarker}).
 */
export type FanOutFailureMarker = {
  archon_failed: true;
  error: string;
  status: Exclude<ChildWorkflowOutcome['status'], 'completed'>;
};

/**
 * The index of the first completed instance whose structured output carries a top-level
 * `archon_failed: true`, or -1. In the aggregate it would read as a failed slot, so both
 * joins fail the node on it instead. Text output is never checked: it stays a string.
 */
export function firstForgedFailureMarker(
  outcomes: readonly { status: string; structuredOutput?: unknown }[]
): number {
  return outcomes.findIndex(
    o =>
      o.status === 'completed' &&
      typeof o.structuredOutput === 'object' &&
      o.structuredOutput !== null &&
      !Array.isArray(o.structuredOutput) &&
      (o.structuredOutput as Record<string, unknown>).archon_failed === true
  );
}

/** Why a join refused instance `who`: its output forged the reserved failure marker. */
export function forgedFailureMarkerError(who: string): string {
  return (
    `${who} completed with structured output carrying 'archon_failed: true', a key reserved ` +
    'for the failure markers the join writes. Rename that key in its returns: output.'
  );
}

export function fanOutFailureMarker(
  status: FanOutFailureMarker['status'],
  error: string
): FanOutFailureMarker {
  return { archon_failed: true, error, status };
}
