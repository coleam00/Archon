import { isIncludeDirective, isLoopGroupNode } from './schemas/node-guards';
import type { AuthoredNode, DagNode } from './schemas/dag-node';
import type { GraphPlan, ResolvedWorkflow, WorkflowDefinition } from './schemas/workflow';
import { withEngineResultSchemas } from './completed-asks';

/** The one check that include expansion happened, at every loop-body depth. */
function assertResolvedNodes(nodes: readonly AuthoredNode[]): asserts nodes is readonly DagNode[] {
  for (const node of nodes) {
    if (isIncludeDirective(node)) {
      throw new Error(
        `Internal error: include node '${node.id}' reached a resolved graph unexpanded. ` +
          'Include nodes must be resolved by expandWorkflowIncludes() during discovery.'
      );
    }
    if (isLoopGroupNode(node)) assertResolvedNodes(node.loop_group.nodes);
  }
}

export function indexDependencies(nodes: readonly AuthoredNode[]) {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.id, node.depends_on?.length ?? 0);
    for (const dependency of node.depends_on ?? []) {
      const existing = dependents.get(dependency) ?? [];
      existing.push(node.id);
      dependents.set(dependency, existing);
    }
  }
  return { inDegree, dependents };
}

/** Plan an include-free node set: its dependency layers and its sinks. */
export function planGraph(nodes: readonly DagNode[]): GraphPlan {
  const { inDegree, dependents } = indexDependencies(nodes);

  const layers: DagNode[][] = [];
  let ready = [...nodes].filter(node => (inDegree.get(node.id) ?? 0) === 0);

  while (ready.length > 0) {
    layers.push(ready);
    const nextIds: string[] = [];
    for (const node of ready) {
      for (const dependentId of dependents.get(node.id) ?? []) {
        const nextDegree = (inDegree.get(dependentId) ?? 0) - 1;
        inDegree.set(dependentId, nextDegree);
        if (nextDegree === 0) nextIds.push(dependentId);
      }
    }
    ready = nextIds
      .map(id => nodes.find(node => node.id === id))
      .filter((node): node is DagNode => node !== undefined);
  }

  const totalPlaced = layers.reduce((sum, layer) => sum + layer.length, 0);
  if (totalPlaced < nodes.length) {
    throw new Error('[GraphPlan] Cycle detected while planning workflow graph');
  }

  const dependencies = new Set(nodes.flatMap(node => node.depends_on ?? []));
  const sinks = nodes.filter(node => !dependencies.has(node.id)).map(node => node.id);
  return { nodes, layers, sinks };
}

/**
 * Construct the include-free workflow shape accepted by execution boundaries. A workflow
 * that declares `returns.asks` or `returns.waits` gets the engine's schema on its returns
 * node here, so provider calls, output validation and dry runs all see the one schema.
 */
export function resolveWorkflow(authored: WorkflowDefinition): ResolvedWorkflow {
  const definition = withEngineResultSchemas(authored);
  const { nodes } = definition;
  assertResolvedNodes(nodes);
  // Copied, so a later push to the authored array cannot change the plan.
  const plan = planGraph([...nodes]);
  const resolved = { ...definition, nodes: plan.nodes, plan };
  Object.defineProperties(resolved, {
    nodes: { enumerable: true, get: () => plan.nodes },
    plan: { enumerable: true, value: plan },
  });
  // This constructor is the sole attachment point for the private type identity.
  return resolved as ResolvedWorkflow;
}

/**
 * The step-name prefix of a loop group's body nodes: a body node runs and is recorded as
 * `<group step name>.<body id>`, which composes across nested groups (`outer.inner.node`).
 */
export function loopBodyStepNamePrefix(groupStepName: string): string {
  return `${groupStepName}.`;
}
