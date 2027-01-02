/**
 * Which steps run again when an operator's resume names finished ones, and whether each can. Only
 * an operator asks for it: the engine never decides by itself that a result is out of date.
 */
import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { indexDependencies, loopBodyStepNamePrefix } from './graph-plan';
import { describeExecutionNode } from './node-execution';
import type { DagNode, ResolvedWorkflow } from './schemas';
import { isLoopGroupNode } from './schemas';
import type { NodeDescriptor } from './schemas/node-execution';
import type { RerunRequest } from './schemas/run-rerun';

/** What a resume with a rerun does again; the store's claim records it (`resumeTransition`). */
export interface RerunPlan {
  /** The request, each step named once. */
  request: RerunRequest;
  /** The named steps and everything that depends on them, in the order of the graph. */
  steps: readonly {
    node: NodeDescriptor;
    /** Its dependencies that run again too; none for a named step that depends on no other. */
    invalidatingDeps: string[];
  }[];
}

/** Doing `step` again would not repeat its work; nothing was changed. */
export class RerunRefusedError extends Error {
  constructor(
    readonly step: string,
    reason: string
  ) {
    super(`Step '${step}' cannot be done again: ${reason}. The run was not changed.`);
    this.name = 'RerunRefusedError';
  }
}

/** Plan `request` over the run's own workflow, or throw {@link RerunRefusedError}. */
export function planRerun(workflow: ResolvedWorkflow, request: RerunRequest): RerunPlan {
  const named = [...new Set(request.steps)];
  const { dependents } = indexDependencies(workflow.nodes);
  const again = new Set<string>();
  for (const id of named) {
    const refusal = namedRefusal(workflow, id);
    if (refusal !== undefined) throw new RerunRefusedError(id, refusal);
    const reached = reachableFrom(id, dependents);
    for (const node of workflow.nodes) {
      const kept = reached.has(node.id) ? keptWork(node) : undefined;
      if (kept !== undefined)
        throw new RerunRefusedError(id, `step '${kept.step}' after it ${kept.why}`);
    }
    for (const step of reached) again.add(step);
  }
  return {
    request: { ...request, steps: named },
    steps: workflow.plan.layers
      .flat()
      .filter(node => again.has(node.id))
      .map(node => ({
        node: describeExecutionNode(node),
        invalidatingDeps: (node.depends_on ?? []).filter(dep => again.has(dep)),
      })),
  };
}

/** `id` and every step that depends on it, directly or through another. */
function reachableFrom(id: string, dependents: ReadonlyMap<string, readonly string[]>) {
  const reached = new Set([id]);
  // A set visits what is added while it is walked.
  for (const step of reached) for (const next of dependents.get(step) ?? []) reached.add(next);
  return reached;
}

/** Why an operator cannot name `id`, or undefined when they can. */
function namedRefusal({ name, nodes }: ResolvedWorkflow, id: string): string | undefined {
  const node = nodes.find(each => each.id === id);
  if (node === undefined) {
    const group = enclosingGroup(nodes, id);
    return group === undefined
      ? `workflow '${name}' has no such step. Its steps are ${nodes.map(each => each.id).join(', ')}`
      : `it runs inside the loop '${group}', which decides its rounds`;
  }
  switch (node.kind) {
    case 'agent':
    case 'exec':
      return undefined;
    case STORED_LOOP_KIND:
      return 'it is a loop. Name the step before it to run the loop again from its first round';
    case 'wait':
      return 'it is a wait. Name the step its question comes from, and the wait asks again';
    case 'halt':
      return 'it ends the run and has no work to repeat';
    case 'workflow':
    case 'compose_fan_out':
      return `it ${keptWork(node)?.why ?? ''}`;
    default:
      return node satisfies never;
  }
}

/** The step name of the loop group whose body holds `id`, given as its own id or its step name. */
function enclosingGroup(nodes: readonly DagNode[], id: string, prefix = ''): string | undefined {
  for (const node of nodes) {
    if (!isLoopGroupNode(node)) continue;
    const group = prefix + node.id;
    const bodyPrefix = loopBodyStepNamePrefix(group);
    if (node.loop_group.nodes.some(body => body.id === id || bodyPrefix + body.id === id))
      return group;
    const nested = enclosingGroup(node.loop_group.nodes, id, bodyPrefix);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * The step in `node` (itself, or one in its loop body) that a fresh pass would not do again,
 * and why: a resume matches sub-runs and items to the ones the run already has.
 */
function keptWork(node: DagNode): { step: string; why: string } | undefined {
  if (isLoopGroupNode(node))
    return node.loop_group.nodes.map(keptWork).find(kept => kept !== undefined);
  if (node.kind === 'compose_fan_out' || (node.kind === 'workflow' && node.fan_out !== undefined))
    return { step: node.id, why: 'is a fan-out, and a resume keeps the items it already finished' };
  if (node.kind === 'workflow')
    return { step: node.id, why: 'is a sub-run, and a resume keeps the one it already started' };
  return undefined;
}
