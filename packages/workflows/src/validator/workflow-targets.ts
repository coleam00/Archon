import type { ProviderRegistry } from '@archon/provider-contract';
import type { DagNode, ResolvedWorkflow, WorkflowDefinition } from '../schemas';
import { isWorkflowNode } from '../schemas';
import { BUNDLED_WORKFLOWS, BUNDLED_WORKFLOW_OWNERS } from '../defaults/bundled-defaults';
import { parseBundledWorkflow } from '../workflow-discovery/scopes';
import { resolveWorkflowName } from '../router';
import type { ResourceValidation } from './context';
import { allNodes, composedBodyNodes } from './nodes';
import type { ValidationIssue } from './types';

/**
 * Bundled workflow definitions admitted by the supplied registry, parsed once per
 * registry and cached (#2470). Used only by the
 * bundled-set-only `workflow:` target check below — a bundled workflow's sub-run target
 * must itself resolve within the bundled set (a bundled workflow can't depend on a
 * project/global workflow that may not exist on another install). Resolution reuses the
 * runtime exact-name resolver.
 * parseWorkflow never expands includes, so `workflow.name` is the authoritative id here.
 */
const bundledWorkflowDefsCache = new WeakMap<ProviderRegistry, WorkflowDefinition[]>();
function getBundledWorkflowDefs(providers: ProviderRegistry): WorkflowDefinition[] {
  const cached = bundledWorkflowDefsCache.get(providers);
  if (cached) return cached;
  const defs: WorkflowDefinition[] = [];
  for (const [filename, content] of Object.entries(BUNDLED_WORKFLOWS)) {
    const { workflow } = parseBundledWorkflow(
      {},
      content,
      filename,
      BUNDLED_WORKFLOW_OWNERS[filename]
    );
    if (workflow) defs.push(workflow);
  }
  bundledWorkflowDefsCache.set(providers, defs);
  return defs;
}

/**
 * A BUNDLED workflow ships with the binary and runs on any install, so its sub-run
 * targets must resolve within the bundled set — a reference to a project/global
 * workflow could be absent elsewhere (#2470). Only the bundled set is checked at load/CI;
 * project sub-run targets stay RUNTIME-resolved on purpose (a load-time existence
 * check would silently kill mid-flight authoring — constitution case-law), and the
 * check uses the same exact-name resolver as runtime.
 */
export function validateBundledWorkflowTarget(validation: ResourceValidation, node: DagNode): void {
  if (validation.config?.workflowSource !== 'bundled' || !isWorkflowNode(node)) return;
  const resolvedTarget = resolveWorkflowName(
    node.workflow,
    getBundledWorkflowDefs(validation.providers)
  );
  if (!resolvedTarget) {
    validation.issues.push({
      level: 'error',
      nodeId: node.id,
      field: 'workflow',
      message: `Node '${node.id}' targets sub-run '${node.workflow}', which is not a bundled workflow`,
      hint: 'A bundled workflow may only reference other bundled workflows (project/global targets are not guaranteed to exist on every install).',
    });
  }
}

/**
 * Each `workflow:` node that leads back to its own workflow, as an error by the workflow's
 * name: starting it would make the run its own ancestor, which `guardChildAncestry` refuses at
 * run time. `workflows` is the whole discovered catalog, because a way back can pass through
 * any scope. A target that is not in it is not reported: a run may write its child first.
 */
export function workflowCycleIssues(
  workflows: readonly ResolvedWorkflow[]
): Map<string, ValidationIssue[]> {
  const targetsOf = new Map(workflows.map(workflow => [workflow.name, workflowTargets(workflow)]));
  const issues = new Map<string, ValidationIssue[]>();
  for (const [name, targets] of targetsOf) {
    const found = targets.flatMap(({ nodeId, target }): ValidationIssue[] => {
      const path = shortestPath(targetsOf, target, name);
      if (path === undefined) return [];
      return [
        {
          level: 'error',
          nodeId,
          field: 'workflow',
          message: `starts itself through workflow: ${[name, ...path].map(step => `'${step}'`).join(' -> ')}`,
          hint: 'A run refuses this start whenever the node is reached, also behind a when:. Remove a workflow: step on this path, or repeat the work with a loop.',
        },
      ];
    });
    if (found.length > 0) issues.set(name, found);
  }
  return issues;
}

/** The `workflow:` nodes a run of `workflow` can reach, with the name each starts. */
function workflowTargets({ nodes }: ResolvedWorkflow): { nodeId: string; target: string }[] {
  return [...allNodes(nodes), ...composedBodyNodes(nodes)]
    .filter(isWorkflowNode)
    .map(node => ({ nodeId: node.id, target: node.workflow }));
}

/** The names from `from` to `to`, both included, over `workflow:` targets. */
function shortestPath(
  targetsOf: ReadonlyMap<string, readonly { target: string }[]>,
  from: string,
  to: string
): string[] | undefined {
  const visited = new Set([from]);
  // Grows while it is read: a breadth-first queue of paths.
  const paths = [[from]];
  for (const path of paths) {
    const last = path[path.length - 1];
    if (last === to) return path;
    for (const { target } of targetsOf.get(last) ?? []) {
      if (visited.has(target)) continue;
      visited.add(target);
      paths.push([...path, target]);
    }
  }
  return undefined;
}
