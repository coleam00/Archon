/**
 * What a pass does with each node an earlier pass already settled: reuse its success,
 * replay its failure, skip it, or run it. The layer walker executes this plan and run-start
 * preflight reads the same object, so preflight checks exactly the nodes that can
 * dispatch. The rule for reusing a prior success lives here too: the walker applies it
 * live to the nodes the plan cannot settle in advance.
 */
import type { JsonValue } from '../output-ref';
import type { DagNode, GraphPlan, NodeOutput } from '../schemas';
import type { PersistedNodeOutput, PriorFailedNode } from '../store';
import type { LoopBodyScope } from './loop-scope';
import { getStaleCachedDependencies } from './stale-dependencies';
import {
  checkComposedBlockBoundaries,
  checkTriggerRule,
  type TriggerRuleDecision,
} from './trigger-rule';

export type NodeFate =
  /** An earlier pass completed it and nothing it reads can change: its output is replayed. */
  | 'reuse'
  /** An earlier pass failed it and later nodes ran on the failure: the failure is replayed. */
  | 'replay_failure'
  /**
   * Everything it reads is fixed and its include boundary or trigger rule already rules it
   * out: the walker admits it live and records the same skip.
   */
  | 'skip'
  /** No earlier success, or `always_run`: it is admitted as on a fresh pass. */
  | 'run'
  /**
   * An earlier pass completed it, but whether that success is reused depends on values only
   * known during this pass (a dependency that runs again). Treated as running.
   */
  | 'may_run';

/** Every node of the pass's layers, keyed by node id. */
export type ReplayPlan = ReadonlyMap<string, NodeFate>;

/** True when a node with this fate can reach dispatch this pass. */
export function dispatches(fate: NodeFate): boolean {
  return fate === 'run' || fate === 'may_run';
}

/** What an earlier pass left, as the walker will hold it when this pass starts. */
export interface PriorPass {
  completedNodes: ReadonlyMap<string, PersistedNodeOutput>;
  replayedFailures: ReadonlyMap<string, PriorFailedNode> | undefined;
  /** Outputs restored from `completedNodes`, before any node of this pass settles. */
  nodeOutputs: ReadonlyMap<string, NodeOutput>;
  inputs: Record<string, JsonValue> | undefined;
  loopBodyScopes: readonly LoopBodyScope[];
}

/** The output a replayed failure settles with. */
export function replayedFailureOutput(failure: PriorFailedNode): NodeOutput {
  return {
    state: 'failed',
    output: '',
    error: failure.error,
    ...(failure.failureKind !== undefined ? { failureKind: failure.failureKind } : {}),
  };
}

export type PriorSuccessFate =
  | { kind: 'always_run' }
  /** An enclosing include boundary is inactive, or a join's trigger rule no longer holds. */
  | { kind: 'ineligible' }
  /** These dependencies' values changed since the prior pass recorded them (#2402). */
  | { kind: 'stale'; deps: string[] }
  | { kind: 'reuse' };

/**
 * Whether a node's prior-pass success is reused, judged on `nodeOutputs` as they stand
 * when the node is reached. `boundary` is the node's composed-boundary decision on the
 * same outputs.
 */
export function priorSuccessFate(
  node: DagNode,
  boundary: TriggerRuleDecision,
  nodeOutputs: Map<string, NodeOutput>,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>,
  replayedFailures: ReadonlyMap<string, PriorFailedNode> | undefined
): PriorSuccessFate {
  if (node.always_run) return { kind: 'always_run' };
  // A composed boundary governs the whole block, so a completed descendant must not cross
  // a newly-false gate; a join cached before failure-cascade skips blocked its rule must
  // satisfy its current eligibility.
  if (boundary.decision !== 'run') return { kind: 'ineligible' };
  if (
    node.trigger_rule === 'none_failed_min_one_success' &&
    checkTriggerRule(node, nodeOutputs).decision !== 'run'
  ) {
    return { kind: 'ineligible' };
  }
  // The cached value reflects the dependencies' prior outputs; reusing it over a changed
  // one would report success over stale synthesis.
  const deps = getStaleCachedDependencies(node, nodeOutputs, priorCompletedNodes, replayedFailures);
  return deps.length > 0 ? { kind: 'stale', deps } : { kind: 'reuse' };
}

/**
 * Plan a pass over `layers`, read-only. Without `prior` every node runs. With it, a node is
 * settled (`reuse` or `skip`) only when every dependency's value is fixed before the pass
 * starts: a dependency that does not dispatch and whose own dependencies are fixed. The
 * loader keeps every ref these decisions read (`depends_on`, composed boundaries) upstream,
 * so such a node is judged on exactly the values the walker will hold when it reaches it.
 * Any other node runs, or may run when an earlier pass completed it.
 */
export function planReplay(layers: GraphPlan['layers'], prior?: PriorPass): ReplayPlan {
  const plan = new Map<string, NodeFate>();
  const outputs = new Map(prior?.nodeOutputs);
  const fixed = new Set<string>();
  for (const layer of layers) {
    for (const node of layer) {
      const depsFixed = (node.depends_on ?? []).every(dep => fixed.has(dep));
      const fate = prior === undefined ? 'run' : priorFate(node, depsFixed, prior, outputs);
      if (depsFixed && !dispatches(fate)) fixed.add(node.id);
      plan.set(node.id, fate);
    }
  }
  return plan;
}

function priorFate(
  node: DagNode,
  depsFixed: boolean,
  prior: PriorPass,
  outputs: Map<string, NodeOutput>
): NodeFate {
  const failure = prior.replayedFailures?.get(node.id);
  // `always_run` re-executes over a prior failure as over a prior success.
  if (failure !== undefined && !node.always_run) {
    // Later nodes see the failure, as they will when the walker replays it.
    outputs.set(node.id, replayedFailureOutput(failure));
    return 'replay_failure';
  }
  const completed = prior.completedNodes.has(node.id);
  // What the walker cannot settle before reaching the node: a completed node may be reused.
  const unsettled: NodeFate = completed && !node.always_run ? 'may_run' : 'run';
  if (!depsFixed) return unsettled;
  let boundary: TriggerRuleDecision;
  try {
    boundary = checkComposedBlockBoundaries(node, outputs, prior.inputs, {
      loopBodyScopes: prior.loopBodyScopes,
    });
  } catch {
    // An entry gate that cannot be evaluated fails the node when the walker admits it,
    // with its own `node_failed` event; planning leaves it unsettled.
    return unsettled;
  }
  if (
    completed &&
    priorSuccessFate(node, boundary, outputs, prior.completedNodes, prior.replayedFailures).kind ===
      'reuse'
  ) {
    return 'reuse';
  }
  // The walker's own admission order: the include boundary, then the node's trigger rule.
  const admission = boundary.decision === 'skip' ? boundary : checkTriggerRule(node, outputs);
  if (admission.decision === 'run') return unsettled;
  // Later nodes see the skip, as they will when the walker records it.
  outputs.set(node.id, { state: 'skipped', output: '', cause: admission.cause });
  return 'skip';
}
