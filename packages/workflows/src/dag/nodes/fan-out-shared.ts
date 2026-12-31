import type { FanOutConfig, WorkflowNode } from '../../schemas';
import { finishNodeExecution, type ExecutionObservations } from '../../node-execution';
import type { NodeExecutionRecord, NodeFailureKind } from '../../schemas/node-execution';
import type { JsonValue } from '../../output-ref';
import { substituteWorkflowVariables } from '../../workflow-variables';
import { nodeInvocationKey } from '../../node-record-reader';
import type { ChildWorkflowOutcome } from '../child-run';
import type { RunLayersContext } from '../run-context';
import {
  resolveRunInputs,
  nodeTemplateReferences,
  type ShellInputContext,
  resolveWorkflowValue,
} from '../references';

/**
 * Resolve a `workflow:` node's or runtime-width include's `with:` map for its child runs.
 * A value that reads one node's output, plain or as a binding directive, throws before any
 * child spawns when that node failed, or did not run and has no `if_skipped`. Executor and
 * dry-run both call this.
 */
export function resolveChildRunInputs(
  consumerId: string,
  withMap: Record<string, JsonValue>,
  ctx: ShellInputContext,
  runInputs: Record<string, JsonValue> | undefined
): Record<string, JsonValue> {
  const resolved: Record<string, JsonValue> = {};
  for (const [name, rawValue] of Object.entries(withMap)) {
    resolved[name] = resolveWorkflowValue(consumerId, name, rawValue, ctx, runInputs, false);
  }
  return resolved;
}

/** How a pass of a fan-out treats what earlier passes left. */
export interface FanOutPass {
  /** The pass goes on after a pause. Otherwise it recovers the fan-out, or is its first. */
  continuing: boolean;
  /** Whether the item at this position, which reads failed, stays failed; else it runs again. */
  keepsFailure: (position: number) => boolean;
}

/**
 * Whether this pass of a fan-out CONTINUES it, rather than recovers it, and so which failed
 * items it keeps. The node's own latest lifecycle record tells: it suspended at `fan_out`
 * because a child waits or an operator paused the run. An item that failed before that is
 * final, unless the suspended pass had still to run it: that pass was then a recovery. Anything
 * else (a resume of a failed node, a crash, a first run) is a recovery, which runs every failed
 * item again.
 */
export function readFanOutPass(
  ctx: Pick<RunLayersContext, 'unfinishedInvocations' | 'loopGroupPath'>,
  stepName: string
): FanOutPass {
  const prior = ctx.unfinishedInvocations?.get(
    nodeInvocationKey(stepName, ctx.loopGroupPath)
  )?.lifecycle;
  if (prior?.status !== 'suspended' || prior.point !== 'fan_out')
    return { continuing: false, keepsFailure: () => false };
  const left = new Set(prior.itemsLeft);
  return { continuing: true, keepsFailure: position => !left.has(position) };
}

/**
 * The record of a fan-out that stops before it can join: a child waits, or an operator paused
 * the run. `itemsLeft` are the positions it had still to run. {@link readFanOutPass} reads it
 * back on re-entry.
 */
export function suspendedFanOut(
  execution: NodeExecutionRecord,
  itemsLeft: number[],
  usage: ExecutionObservations = {}
): NodeExecutionRecord {
  return finishNodeExecution(
    execution,
    { status: 'suspended', point: 'fan_out', itemsLeft },
    { ...usage, output: { text: '' }, diagnostics: { fanOut: true } }
  );
}

export function resolveFanOutItems(
  node: Pick<WorkflowNode, 'id'>,
  ctx: ShellInputContext,
  fanOut: Pick<FanOutConfig, 'items'>
): { items: JsonValue[] } | { error: string } {
  const parentRun = ctx.workflowRun;
  let itemsText: string;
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
      { references: nodeTemplateReferences(fanOut.items, ctx) }
    );
    itemsText = itemsResolved;
  } catch (err) {
    return {
      error: `fan_out.items on '${node.id}' could not be resolved to a JSON array: ${(err as Error).message}`,
    };
  }
  let parsedItems: unknown;
  try {
    parsedItems = JSON.parse(itemsText);
  } catch {
    // The parser's message quotes a part of the value, which no mask of whole values catches.
    return {
      error:
        `fan_out.items on '${node.id}' resolved to text that is not a JSON array. ` +
        `'${fanOut.items}' must reference a node output that produces a JSON array.`,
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

/** A fan-out join's verdict over every slot's terminal outcome, in slot order. */
export type FanOutJoinResult =
  | {
      status: 'completed';
      elements: JsonValue[];
      /** Slots that did not complete; each holds a failure marker in `elements`. */
      unfinished: number;
    }
  | { status: 'failed'; error: string; failureKind: NodeFailureKind };

/** The words one fan-out kind uses in the join's failure text. */
export interface FanOutJoinLabel {
  /** Error-text subject, e.g. "fan_out node 'x'". */
  subject: string;
  /** One slot, e.g. 'child'; the default error of an unfinished slot is `<noun> <status>`. */
  noun: string;
  /** How the text names slot `index`. */
  slotRef(index: number): string;
}

/** The terminal outcome of one fan-out slot, as either kind's join reads it. */
export interface FanOutSlotOutcome {
  status: 'completed' | FanOutFailureMarker['status'];
  output?: string;
  structuredOutput?: unknown;
  error?: string;
}

/**
 * Reduce every slot's terminal outcome through the declared `join`, for both the `workflow:`
 * and the composed fan-out. Each kind runs its own pre-checks first. `all_success` fails on
 * the lowest-index non-completed slot: every slot ran to its own terminal state, so that one
 * is causal. Either join then refuses a forged failure marker. Otherwise the node completes:
 * `all_done` puts a failure marker in each unfinished slot so a collector can reconcile
 * partial results.
 */
export function joinFanOutSlots<O extends FanOutSlotOutcome>(
  join: FanOutConfig['join'],
  outcomes: readonly O[],
  label: FanOutJoinLabel,
  element: (outcome: O, index: number) => JsonValue
): FanOutJoinResult {
  if (join === 'all_success') {
    const firstBad = outcomes.findIndex(o => o.status !== 'completed');
    if (firstBad !== -1) {
      const bad = outcomes[firstBad];
      const ref = `${label.slotRef(firstBad)} ${bad.status}`;
      return {
        status: 'failed',
        error: `${label.subject} (join: all_success): ${ref}` + (bad.error ? `: ${bad.error}` : ''),
        failureKind: 'child_failed',
      };
    }
  }

  const forged = firstForgedFailureMarker(outcomes);
  if (forged !== -1) {
    const error = `${label.subject} (join: ${join}): ${forgedFailureMarkerError(label.slotRef(forged))}`;
    return {
      status: 'failed',
      error,
      failureKind: 'output_contract',
    };
  }

  let unfinished = 0;
  const elements = outcomes.map((o, i): JsonValue => {
    const status: FanOutSlotOutcome['status'] = o.status;
    if (status === 'completed') return element(o, i);
    unfinished += 1;
    return fanOutFailureMarker(status, o.error ?? `${label.noun} ${status}`);
  });
  return { status: 'completed', elements, unfinished };
}

/**
 * The chat notice for a fan-out that completed by its join with unfinished slots. Callers
 * send it only after the node's completed write, so delivery cannot fail completed work.
 * `whereToLook` names a view that shows each slot's outcome; a kind with no such view
 * passes none rather than pointing the operator at one that holds nothing.
 */
export function unfinishedFanOutNotice(
  label: { title: string; nodeId: string },
  unfinishedNoun: string,
  detail: string,
  whereToLook?: string
): string {
  return (
    `⚠️ **${label.title} completed with unfinished ${unfinishedNoun}** (node \`${label.nodeId}\`): ` +
    `${detail}.` +
    (whereToLook ? ` ${whereToLook}` : '')
  );
}
