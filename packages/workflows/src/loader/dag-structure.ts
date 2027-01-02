import { authoredNodeWord } from '../node-type-name';
import { RESUME_EXPORT_MARKER } from '../dag/resume-lineage';
import type { AuthoredDagNode, AuthoredNode, AgentNode, WaitNode, WorkflowNode } from '../schemas';
import {
  canSuspend,
  isExecNode,
  isAgentNode,
  isLoopGroupNode,
  loopGroupSoleTerminalSink,
  loopSessionNode,
  isWaitNode,
  isWorkflowNode,
  isIncludeDirective,
  isComposeFanOutNode,
  isNodeContextResume,
} from '../schemas';
import { COMPOSE_FAN_OUT_STEP_MARKER } from '../fan-out-identity';
import { EXECUTION_CHECKOUT_REF_SOURCE, parseWholeExecutionCheckoutRef } from '../output-ref';
import { readComposedBindings } from '../compiled-command';
import { transitiveDepsLookup } from '../depends-on';
import { indexDependencies } from '../graph-plan';
import type { IncludeCommandContent } from '../compiled-command';
import {
  authoredProducerId,
  checkNodeReferences,
  describeNode,
  priorRefIds,
  referenceOrderError,
  type DagScope,
  type LoopBodyPosition,
} from './dag-references';

import { parseWholeInputsRef } from '../output-ref';
import { resumeSubject } from './session-inputs';

/** What a nested `validateDagStructure` call inherits from the scopes around it. */
export interface DagContext {
  readonly within?: LoopBodyPosition;
  readonly includeAliases?: ReadonlyMap<string, string>;
  readonly sessionInputs?: ReadonlySet<string>;
  readonly loopBodyIds?: ReadonlySet<string>;
  readonly commandContents?: ReadonlyMap<string, IncludeCommandContent>;
  /** See `ParseContext.admittedRun`. */
  readonly admittedRun?: boolean;
}

type NodeCheck = (node: AuthoredNode, scope: DagScope) => string | null;

/**
 * Validate DAG structure: unique IDs, depends_on references exist, no cycles,
 * every runtime-substituted node-output reference points to a known node upstream of its
 * reader (`outputOrderProblem`), and no `when:` compares a free-form AI output to a literal.
 * Returns error message or null if valid.
 *
 * Exported so the include-expander can re-run the same structural checks on the
 * fully-flattened, namespaced node list after inlining (duplicate-id collisions,
 * cycles introduced by rewired edges, unknown deps).
 *
 * `within` places a loop_group body in the scope that holds the group: a body reads outer
 * nodes too, when they are upstream of the group.
 *
 * `includeAliases` maps a flattened producer id back to the include alias the author
 * referenced, so an output-contract error names `$alias.output.x` as written.
 *
 * `loopBodyIds` is every id a `$LOOP_PREV.<id>` ref in this list may name (see
 * `priorRefIds`). Undefined outside any body, or while an id set is not yet known.
 *
 * `commandContents` maps a command name to the body discovery read for it. A command
 * node's body is checked for output references like an inline prompt, in the node's own
 * scope. Without the map (a single-file parse), command bodies are not checked.
 *
 * The checks run in a fixed order and the first error wins, so a graph with two problems
 * always reports the same one.
 */
export function validateDagStructure(
  nodes: readonly AuthoredNode[],
  context: DagContext = {}
): string | null {
  const { within, includeAliases, loopBodyIds, commandContents } = context;
  const enclosingNodes =
    within && new Map([...(within.scope.enclosingNodes ?? []), ...within.scope.nodesById]);
  const nodesById = indexNodeIds(nodes, enclosingNodes);
  if (typeof nodesById === 'string') return nodesById;
  const dependsOnError = checkDependsOn(nodes, nodesById);
  if (dependsOnError !== null) return dependsOnError;
  const layers = topologicalLayers(nodes);
  if (typeof layers === 'string') return layers;
  const scope: DagScope = {
    nodes,
    nodesById,
    enclosingNodes,
    includeAliases,
    sessionInputs: context.sessionInputs,
    loopBodyIds,
    commandContents,
    within,
    admittedRun: context.admittedRun === true,
    upstreamOf: transitiveDepsLookup(nodes, within?.scope.upstreamOf(within.groupId)),
  };
  return (
    checkSharedContextLayers(layers, nodesById, enclosingNodes !== undefined) ??
    checkSuspensionOrdering(nodes, scope.upstreamOf) ??
    firstError(scope, checkNodeReferences) ??
    firstError(scope, checkResumeAncestry) ??
    firstError(scope, checkBindings) ??
    firstError(scope, checkLoopGroupBody)
  );
}

function firstError(scope: DagScope, check: NodeCheck): string | null {
  for (const node of scope.nodes) {
    const error = check(node, scope);
    if (error !== null) return error;
  }
  return null;
}

/** Nodes by id, or the error for the first duplicate, shadowing or reserved id. */
function indexNodeIds(
  nodes: readonly AuthoredNode[],
  enclosingNodes: ReadonlyMap<string, AuthoredNode> | undefined
): Map<string, AuthoredNode> | string {
  const nodesById = new Map<string, AuthoredNode>();
  for (const node of nodes) {
    const duplicate = nodesById.get(node.id);
    if (duplicate !== undefined) {
      return `Duplicate node id: '${node.id}' (${describeNode(duplicate)} and ${describeNode(node)})`;
    }
    // A loop_group body node must not reuse an enclosing DAG's node id: the executor
    // seeds each iteration's scoped output map with the outer outputs, so a colliding
    // body node would silently shadow the outer node for $id.output refs.
    const enclosing = enclosingNodes?.get(node.id);
    if (enclosing !== undefined) {
      return `Node id '${node.id}' shadows a node id in the enclosing DAG (${describeNode(enclosing)} and ${describeNode(node)})`;
    }
    for (const marker of [COMPOSE_FAN_OUT_STEP_MARKER, RESUME_EXPORT_MARKER]) {
      if (node.id.includes(marker)) {
        return `Node id '${node.id}' contains reserved engine namespace '${marker}'`;
      }
    }
    nodesById.set(node.id, node);
  }
  return nodesById;
}

/**
 * The id rule alone, over a node list and every loop_group body in it. The include
 * expander applies it while the include directives are still in the list: binding then
 * renames references by id alone, and `validateDagStructure` on the flattened graph no
 * longer sees the include ids.
 */
export function checkNodeIds(
  nodes: readonly AuthoredNode[],
  enclosingNodes?: ReadonlyMap<string, AuthoredNode>
): string | null {
  const nodesById = indexNodeIds(nodes, enclosingNodes);
  if (typeof nodesById === 'string') return nodesById;
  const scopeNodes = new Map([...(enclosingNodes ?? []), ...nodesById]);
  for (const node of nodes) {
    if (isIncludeDirective(node) || !isLoopGroupNode(node)) continue;
    const error = checkNodeIds(node.loop_group.nodes, scopeNodes);
    if (error !== null) return `loop '${node.id}' body: ${error}`;
  }
  return null;
}

function checkDependsOn(
  nodes: readonly AuthoredNode[],
  nodesById: ReadonlyMap<string, AuthoredNode>
): string | null {
  for (const node of nodes) {
    for (const dep of node.depends_on ?? []) {
      if (!nodesById.has(dep)) {
        return `Node '${node.id}' depends_on unknown node '${dep}'`;
      }
    }
  }
  return null;
}

/** The ready sets of Kahn's algorithm in execution order, or the cycle error. */
function topologicalLayers(nodes: readonly AuthoredNode[]): string[][] | string {
  const { inDegree, dependents } = indexDependencies(nodes);
  let ready = nodes.filter(n => (inDegree.get(n.id) ?? 0) === 0).map(n => n.id);
  const layers: string[][] = [];
  let visited = 0;

  while (ready.length > 0) {
    layers.push(ready);
    const nextIds: string[] = [];
    for (const nodeId of ready) {
      visited++;
      for (const dep of dependents.get(nodeId) ?? []) {
        const newDegree = (inDegree.get(dep) ?? 0) - 1;
        inDegree.set(dep, newDegree);
        if (newDegree === 0) nextIds.push(dep);
      }
    }
    ready = nextIds;
  }

  if (visited < nodes.length) {
    const cycleNodes = nodes.filter(n => (inDegree.get(n.id) ?? 0) > 0).map(n => n.id);
    return `Cycle detected among nodes: ${cycleNodes.join(', ')}`;
  }
  return layers;
}

/**
 * Scalar `shared` inherits one ambient sequential cursor. A multi-node ready set is
 * the executor's exact definition of a parallel layer; it clears that cursor before
 * evaluating `when:` or dispatching either sibling. Reject the otherwise silent no-op
 * here, while the graph is still being loaded. Explicit named resume owns deliberate
 * parallel ancestry (#2099/#2643).
 */
function checkSharedContextLayers(
  layers: readonly string[][],
  nodesById: ReadonlyMap<string, AuthoredNode>,
  insideLoopGroup: boolean
): string | null {
  for (const layer of layers) {
    if (layer.length < 2) continue;
    const sharedNode = layer
      .map(nodeId => nodesById.get(nodeId))
      .find(
        (node): node is AuthoredDagNode =>
          node !== undefined &&
          !isIncludeDirective(node) &&
          isAgentNode(node) &&
          node.context === 'shared'
      );
    if (sharedNode === undefined) continue;
    if (insideLoopGroup) {
      return `Node '${sharedNode.id}' uses scalar context: 'shared' in a structurally parallel loop body. Scalar 'shared' only inherits the ambient session in sequential layers. Serialize the body nodes with 'depends_on' or use fresh context; use context: { resume: <pre-loop-node-id> } for a private owner session`;
    }
    return `Node '${sharedNode.id}' uses scalar context: 'shared' in a structurally parallel layer. Scalar 'shared' only inherits the ambient session in sequential layers. Use 'context: { resume: <upstream-node-id> }' to fork an exact upstream session, or serialize the nodes with 'depends_on'`;
  }
  return null;
}

function hasDurableWait(node: AuthoredNode): boolean {
  if (isIncludeDirective(node)) return false;
  if (isWaitNode(node)) return true;
  return isLoopGroupNode(node) && node.loop_group.nodes.some(hasDurableWait);
}

function checkSuspensionOrdering(
  nodes: readonly AuthoredNode[],
  upstreamOf: DagScope['upstreamOf']
): string | null {
  const suspensionNodes = nodes.filter(canSuspend);
  for (let index = 0; index < suspensionNodes.length; index++) {
    const left = suspensionNodes[index];
    if (left === undefined) continue;
    for (const right of suspensionNodes.slice(index + 1)) {
      const ordered = upstreamOf(left.id).has(right.id) || upstreamOf(right.id).has(left.id);
      if (!ordered && (hasDurableWait(left) || hasDurableWait(right))) {
        return `Suspending nodes '${left.id}' and '${right.id}' can run concurrently; add a dependency so only one suspension owns the run cursor at a time`;
      }
    }
  }
  return null;
}

function sessionResumeInputError(
  nodeId: string,
  input: string,
  inputs: ReadonlySet<string> | undefined
): string | null {
  return inputs?.has(input) === true
    ? null
    : `Node '${nodeId}' context.resume names input '${input}', which is not a session input`;
}

/**
 * A same-scope source must be transitively upstream within the scope; an enclosing source
 * is proven at group entry, separately from output visibility.
 */
function checkResumeAncestry(node: AuthoredNode, scope: DagScope): string | null {
  if (isIncludeDirective(node)) return null;
  if (!isNodeContextResume(node.context)) return null;
  const { nodesById, enclosingNodes } = scope;
  const sourceId = node.context.resume;
  const input = parseWholeInputsRef(sourceId);
  if (input !== undefined) return sessionResumeInputError(node.id, input, scope.sessionInputs);
  const upstream = scope.upstreamOf(node.id).has(sourceId);
  const source = nodesById.get(sourceId) ?? (upstream ? enclosingNodes?.get(sourceId) : undefined);
  if (source === undefined && enclosingNodes?.has(sourceId)) {
    return `${resumeSubject(node)} source '${sourceId}' is not an upstream dependency of the loop`;
  }
  if (source === undefined) {
    return `${resumeSubject(node)} references unknown node '${sourceId}'`;
  }
  // An include names the session of the node its workflow returns. Expansion rebinds the
  // reference to that node and validates the flattened graph again, so the node it
  // resolves to is judged below on that second pass.
  const producesSession =
    isIncludeDirective(source) ||
    isAgentNode(source) ||
    (isLoopGroupNode(source) && loopSessionNode(source) !== undefined);
  if (!producesSession) {
    const alias = scope.includeAliases?.get(sourceId);
    const found =
      alias === undefined ? `'${sourceId}'` : `'${alias}' (include returns '${sourceId}')`;
    return `${resumeSubject(node)} source ${found} is not a prompt or command node, or a loop whose one output node is one`;
  }
  if (!upstream) {
    return `${resumeSubject(node)} source '${sourceId}' is not an upstream dependency`;
  }
  return null;
}

/**
 * `$<node>.execution.checkoutStart` is valid only as the whole value of a command or script
 * node's binding, and like an output its producer must be upstream. Output references in
 * the same bindings are template slots, which `checkNodeReferences` reads.
 */
function checkBindings(node: AuthoredNode, scope: DagScope): string | null {
  if (isIncludeDirective(node)) return null;
  if (isWorkflowNode(node)) return workflowNodeBindingError(node);
  const bindings =
    isExecNode(node) || isComposeFanOutNode(node)
      ? node.with
      : isAgentNode(node)
        ? agentNodeBindings(node)
        : undefined;
  for (const [name, value] of Object.entries(bindings ?? {})) {
    if (typeof value !== 'string' || !new RegExp(EXECUTION_CHECKOUT_REF_SOURCE).test(value))
      continue;
    const error = checkoutStartError(node, name, value, scope);
    if (error !== null) return error;
  }
  return null;
}

function agentNodeBindings(node: AgentNode) {
  return node.source.kind === 'command' ? node.source.with : readComposedBindings(node);
}

/**
 * A child run's inputs resolve through the launch path, which has no execution
 * records to read; forwarding the reference would hand the child a literal string.
 */
function workflowNodeBindingError(node: WorkflowNode): string | null {
  const misuse = Object.entries(node.with ?? {}).find(
    ([, value]) =>
      typeof value === 'string' && new RegExp(EXECUTION_CHECKOUT_REF_SOURCE).test(value)
  );
  if (misuse) {
    return `Node '${node.id}' binding 'with.${misuse[0]}' reads '$<node>.execution.checkoutStart', which a workflow: node cannot pass to its child run; only a command or script node's binding can read it`;
  }
  return null;
}

/** Why one binding may not read `$<node>.execution.checkoutStart`, or null when it may. */
function checkoutStartError(
  node: AuthoredNode,
  name: string,
  value: string,
  scope: DagScope
): string | null {
  const producerId = parseWholeExecutionCheckoutRef(value);
  if (isComposeFanOutNode(node)) {
    return `Node '${node.id}' binding 'with.${name}' reads '$<node>.execution.checkoutStart', which a composed fan-out cannot pass to its instances; only a command or script node's binding can read it`;
  }
  if (producerId === undefined) {
    return `Node '${node.id}' binding 'with.${name}' uses '$<node>.execution.checkoutStart' inside other text; it is only valid as the whole value of a command or script node's binding`;
  }
  const producer = scope.nodesById.get(producerId) ?? scope.enclosingNodes?.get(producerId);
  if (producer === undefined) {
    return `Node '${node.id}' binding 'with.${name}' reads '$${producerId}.execution.checkoutStart', but no node '${producerId}' exists in this workflow`;
  }
  if (!isIncludeDirective(producer) && !isAgentNode(producer) && !isExecNode(producer)) {
    return `Node '${node.id}' binding 'with.${name}' reads '$${producerId}.execution.checkoutStart', but '${producerId}' is a ${authoredNodeWord(producer.kind)} node, which does not execute against the checkout and records no checkout start`;
  }
  const reference = `$${authoredProducerId(producerId, scope)}.execution.checkoutStart`;
  return referenceOrderError(node, `with.${name}`, reference, producerId, scope);
}

/**
 * Recursively validate loop_group bodies as scoped sub-DAGs. A loop_group body is
 * sealed for GRAPH edges: its depends_on edges resolve within the body (not the
 * outer DAG), and the body is itself a DAG (unique ids, no cycles). $nodeId.output
 * refs are wider: a body may read the outer nodes that are upstream of the group (the
 * executor seeds the scoped output map with outer outputs). Nested loop_groups recurse
 * naturally, accumulating scope.
 * Outer-DAG cycle/depends_on checks above operate on the flattened top-level node
 * list and treat each loop_group as one outer node.
 */
function checkLoopGroupBody(node: AuthoredNode, scope: DagScope): string | null {
  if (isIncludeDirective(node) || !isLoopGroupNode(node)) return null;
  // `workflow:` (sub-run) inside a loop_group body is rejected (bounds the
  // interaction surface — see the plan's NOT Building). This wholesale rejection
  // also covers a fan-out (`fan_out:`) workflow node in a loop_group body (slice 2,
  // PR-C): a fan-out is a `workflow:` node, so nesting it per-iteration is likewise
  // out of scope.
  const workflowInBody = node.loop_group.nodes.find(
    n => !isIncludeDirective(n) && isWorkflowNode(n)
  );
  if (workflowInBody) {
    return `loop '${node.id}' body: 'workflow' (sub-run) is not supported inside a loop body`;
  }
  // A wait pauses the enclosing loop only as the body's sole terminal sink (#2707 step
  // 3). Anywhere else its resume would replay or skip sibling work.
  const soleSink = loopGroupSoleTerminalSink(node.loop_group.nodes);
  const misplacedPause = node.loop_group.nodes.find(
    (n): n is WaitNode => !isIncludeDirective(n) && isWaitNode(n) && n !== soleSink
  );
  if (misplacedPause) {
    return `loop '${node.id}' body: wait node '${misplacedPause.id}' must be the body's sole terminal sink`;
  }
  const nestedWaitGroup = node.loop_group.nodes.find(
    n => !isIncludeDirective(n) && isLoopGroupNode(n) && hasDurableWait(n)
  );
  if (nestedWaitGroup) {
    return `loop '${node.id}' body: wait nodes nested below another loop are not supported`;
  }
  const bodyError = validateDagStructure(node.loop_group.nodes, {
    within: { scope, groupId: node.id },
    includeAliases: scope.includeAliases,
    sessionInputs: scope.sessionInputs,
    loopBodyIds: priorRefIds(node.loop_group.nodes, scope),
    commandContents: scope.commandContents,
    admittedRun: scope.admittedRun,
  });
  if (bodyError) {
    return `loop '${node.id}' body: ${bodyError}`;
  }
  return null;
}
