import type { ProviderRegistry } from '@archon/provider-contract';
import type {
  DagNode,
  ResolvedWorkflow,
  WorkflowDefinition,
  WorkflowLoadError,
  WorkflowNode,
} from '../schemas';
import { isWorkflowNode } from '../schemas';
import { findWorkflowLoadError } from '../schemas/workflow';
import { BUNDLED_WORKFLOWS, BUNDLED_WORKFLOW_OWNERS } from '../defaults/bundled-defaults';
import { parseBundledWorkflow } from '../workflow-discovery/scopes';
import { resolveWorkflowName } from '../router';
import type { JsonValue } from '../output-ref';
import { isWrittenValue } from '../pack-setting-value';
import { validateProjectPackSettings } from '../pack-settings';
import {
  resolveCallerInputs,
  type StartMessage,
  suppliedWithMessage,
  WorkflowInputContractError,
} from '../workflow-inputs';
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
 * What is wrong with the `workflow:` nodes of each of `workflows`, by the workflow's name: a
 * node that leads back to its own workflow (`cycleIssue`), and one whose child does not load or
 * would refuse the start it is written with (`childStartIssue`). `workflows` and `loadErrors` are
 * all that discovery found, because a target or a way back can be in any scope. A target in
 * neither is not reported: a run may write its child first.
 */
export function workflowTargetIssues(
  workflows: readonly ResolvedWorkflow[],
  loadErrors: readonly WorkflowLoadError[]
): Map<string, ValidationIssue[]> {
  const targetsOf = new Map(workflows.map(workflow => [workflow.name, workflowNodes(workflow)]));
  const issues = new Map<string, ValidationIssue[]>();
  for (const [name, targets] of targetsOf) {
    const found = targets.flatMap(node => [
      ...cycleIssue(targetsOf, name, node),
      ...childStartIssue(node, workflows, loadErrors),
    ]);
    if (found.length > 0) issues.set(name, found);
  }
  return issues;
}

/** The `workflow:` nodes a run of the workflow can reach. */
function workflowNodes({ nodes }: ResolvedWorkflow): WorkflowNode[] {
  return [...allNodes(nodes), ...composedBodyNodes(nodes)].filter(isWorkflowNode);
}

/**
 * An error when `node` of workflow `name` leads back to it: starting it would make the run its
 * own ancestor, which `guardChildAncestry` refuses at run time.
 */
function cycleIssue(
  targetsOf: ReadonlyMap<string, readonly WorkflowNode[]>,
  name: string,
  node: WorkflowNode
): ValidationIssue[] {
  const path = shortestPath(targetsOf, node.workflow, name);
  if (path === undefined) return [];
  return [
    {
      level: 'error',
      nodeId: node.id,
      field: 'workflow',
      message: `starts itself through workflow: ${[name, ...path].map(step => `'${step}'`).join(' -> ')}`,
      hint: 'A run refuses this start whenever the node is reached, also behind a when:. Remove a workflow: step on this path, or repeat the work with a loop.',
    },
  ];
}

/** The inputs and message `node` authors for its child. A fan-out item is known only at run time. */
function authoredStart(node: WorkflowNode): {
  inputs: Record<string, JsonValue>;
  message: StartMessage;
} {
  const inputs: Record<string, JsonValue> = { ...node.with };
  if (node.fan_out?.as !== undefined) inputs[node.fan_out.as] = null;
  const message = node.fan_out
    ? { text: node.fan_out.items, implied: true }
    : { text: node.input ?? '', implied: false };
  return { inputs, message };
}

/**
 * Each problem of the project's pack settings, read at `root`, that would refuse the child a
 * `workflow:` node of `workflow` starts, on that node. An error, unlike `childStartIssue`: the
 * project's settings file is at fault, which a run that rewrites its child does not repair.
 * `workflows` is the whole discovered catalog; a target not in it is not reported.
 */
export async function childSettingsIssues(
  workflow: ResolvedWorkflow,
  workflows: readonly ResolvedWorkflow[],
  root: string
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const node of workflowNodes(workflow)) {
    const child = resolveWorkflowName(node.workflow, workflows);
    if (child === undefined) continue;
    const { inputs, message } = authoredStart(node);
    // `implied`: a start that gives both a message and its input is `childStartIssue`'s to report.
    const filled = suppliedWithMessage(
      inputs,
      child.inputs,
      { ...message, implied: true },
      child.name
    );
    // A name that is only a setting of the child's pack sets nothing: its start refuses it.
    const supplied = Object.keys(filled).filter(name => Object.hasOwn(child.inputs ?? {}, name));
    for (const problem of await validateProjectPackSettings({ root }, { root }, child, supplied))
      issues.push({
        level: 'error',
        nodeId: node.id,
        field: 'pack_settings',
        message: `starts '${child.name}', which would be refused: ${problem}`,
      });
  }
  return issues;
}

/**
 * Why `node` could not start its child as the child is now: the child does not load, or it would
 * refuse the inputs and message the node authors, by the contract the start itself runs. A
 * warning, because the target is resolved when the node runs, and the run may have rewritten it
 * by then. A value its pack setting refuses is an error, as in `childSettingsIssues`: the pack's
 * declaration is not what a run rewrites. A reference is a value here, whose type only the run
 * knows: only text that is blank as written counts as missing.
 */
function childStartIssue(
  node: WorkflowNode,
  workflows: readonly ResolvedWorkflow[],
  loadErrors: readonly WorkflowLoadError[]
): ValidationIssue[] {
  const child = resolveWorkflowName(node.workflow, workflows);
  if (child === undefined) {
    const loadError = findWorkflowLoadError(loadErrors, node.workflow);
    if (loadError === undefined) return [];
    return [
      {
        level: 'warning',
        nodeId: node.id,
        field: 'workflow',
        message: `sub-run workflow '${node.workflow}' failed to load from ${loadError.filename}: ${loadError.error}`,
        hint: 'The run fails at this node unless it repairs that workflow first.',
      },
    ];
  }
  const { inputs, message } = authoredStart(node);
  try {
    resolveCallerInputs(
      inputs,
      child,
      "The child's start would be refused",
      `sub-run workflow '${child.name}'`,
      message,
      (value, name) => name !== node.fan_out?.as && isWrittenValue(value)
    );
    return [];
  } catch (error) {
    if (!(error instanceof WorkflowInputContractError)) throw error;
    const level = error.mistypedSettings.length > 0 ? 'error' : 'warning';
    return [{ level, nodeId: node.id, field: 'workflow', message: error.message }];
  }
}

/** The names from `from` to `to`, both included, over `workflow:` targets. */
function shortestPath(
  targetsOf: ReadonlyMap<string, readonly WorkflowNode[]>,
  from: string,
  to: string
): string[] | undefined {
  const visited = new Set([from]);
  // Grows while it is read: a breadth-first queue of paths.
  const paths = [[from]];
  for (const path of paths) {
    const last = path[path.length - 1];
    if (last === to) return path;
    for (const { workflow: target } of targetsOf.get(last) ?? []) {
      if (visited.has(target)) continue;
      visited.add(target);
      paths.push([...path, target]);
    }
  }
  return undefined;
}
