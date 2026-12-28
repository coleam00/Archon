import { RESUME_EXPORT_MARKER } from '../dag/resume-lineage';
import type { AuthoredDagNode, AuthoredNode, AgentNode, WaitNode, WorkflowNode } from '../schemas';
import {
  canSuspend,
  isExecNode,
  isAgentNode,
  isLoopNode,
  isLoopGroupNode,
  loopGroupSoleTerminalSink,
  isWaitNode,
  isWorkflowNode,
  isIncludeDirective,
  isComposeFanOutNode,
  isNodeContextResume,
} from '../schemas';
import { COMPOSE_FAN_OUT_STEP_MARKER } from '../fan-out-identity';
import { isBindingDirective, isBindingDirectiveShape } from '../schemas/node-bindings';
import { INPUTS_SCOPE } from '../reference-scopes';
import {
  EXECUTION_CHECKOUT_REF_SOURCE,
  OUTPUT_REF_SOURCE,
  parseWholeExecutionCheckoutRef,
  parseWholeOutputRef,
} from '../output-ref';
import { readComposedBindings, readComposedMeta } from '../compiled-command';
import { transitiveDepsLookup } from '../depends-on';
import { indexDependencies } from '../graph-plan';
import type { IncludeCommandContent } from '../compiled-command';
import { checkNodeReferences, priorRefIds, type DagScope } from './dag-references';

import { parseWholeInputsRef } from '../output-ref';
import { resumeSubject } from './session-inputs';

/** What a nested `validateDagStructure` call inherits from the scopes around it. */
export interface DagContext {
  readonly enclosingNodes?: ReadonlyMap<string, AuthoredNode>;
  readonly includeAliases?: ReadonlyMap<string, string>;
  readonly sessionInputs?: ReadonlySet<string>;
  readonly eligibleResumeSources?: ReadonlyMap<string, AuthoredNode>;
  readonly loopBodyIds?: ReadonlySet<string>;
  readonly commandContents?: ReadonlyMap<string, IncludeCommandContent>;
}

type NodeCheck = (node: AuthoredNode, scope: DagScope) => string | null;

interface BindingRead {
  readonly producerIds: readonly string[];
  readonly readsExecution: boolean;
}

/**
 * Validate DAG structure: unique IDs, depends_on references exist, no cycles,
 * every runtime-substituted node-output reference points to a known node in its
 * current or enclosing loop scope, and no `when:` compares a free-form AI output to
 * a literal.
 * Returns error message or null if valid.
 *
 * Exported so the include-expander can re-run the same structural checks on the
 * fully-flattened, namespaced node list after inlining (duplicate-id collisions,
 * cycles introduced by rewired edges, unknown deps).
 *
 * `enclosingNodes` carries the enclosing loop scope's nodes BY ID rather than just
 * their ids, because a `loop_group` body's `when:` may reference an outer producer and
 * the free-form-AI check needs that producer's type and `output_format`.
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
  const { enclosingNodes, includeAliases, eligibleResumeSources, loopBodyIds, commandContents } =
    context;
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
    eligibleResumeSources,
    sessionInputs: context.sessionInputs,
    loopBodyIds,
    commandContents,
    transitiveDepsOf: transitiveDepsLookup(nodes),
  };
  return (
    checkSharedContextLayers(layers, nodesById, enclosingNodes !== undefined) ??
    checkSuspensionOrdering(nodes, scope.transitiveDepsOf) ??
    firstError(scope, checkNodeReferences) ??
    firstError(scope, checkResumeAncestry) ??
    firstError(scope, checkFanOutItems) ??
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

/** A node as its author wrote it: an inlined node by its own id and workflow. */
function describeNode(node: AuthoredNode): string {
  if (isIncludeDirective(node)) return `include '${node.id}' of workflow '${node.include}'`;
  const composed = readComposedMeta(node);
  return composed === undefined
    ? `node '${node.id}'`
    : `node '${composed.nodeId}' inside included workflow '${composed.origin}'`;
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
    if (error !== null) return `loop_group '${node.id}' body: ${error}`;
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
      return `Node '${sharedNode.id}' uses scalar context: 'shared' in a structurally parallel loop_group body. Scalar 'shared' only inherits the ambient session in sequential layers. Serialize the body nodes with 'depends_on' or use fresh context; use context: { resume: <pre-loop-node-id> } for a private owner session`;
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
  transitiveDepsOf: (nodeId: string) => Set<string>
): string | null {
  const suspensionNodes = nodes.filter(canSuspend);
  for (let index = 0; index < suspensionNodes.length; index++) {
    const left = suspensionNodes[index];
    if (left === undefined) continue;
    for (const right of suspensionNodes.slice(index + 1)) {
      const ordered =
        transitiveDepsOf(left.id).has(right.id) || transitiveDepsOf(right.id).has(left.id);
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
  const { nodesById, enclosingNodes, eligibleResumeSources } = scope;
  const sourceId = node.context.resume;
  const input = parseWholeInputsRef(sourceId);
  if (input !== undefined) return sessionResumeInputError(node.id, input, scope.sessionInputs);
  const source = nodesById.get(sourceId) ?? eligibleResumeSources?.get(sourceId);
  if (source === undefined && enclosingNodes?.has(sourceId)) {
    return `${resumeSubject(node)} source '${sourceId}' is not an upstream dependency of the loop_group`;
  }
  if (source === undefined) {
    return `${resumeSubject(node)} references unknown node '${sourceId}'`;
  }
  // An include names the session of the node its workflow returns. Expansion rebinds the
  // reference to that node and validates the flattened graph again, so the node it
  // resolves to is judged below on that second pass.
  if (!isIncludeDirective(source) && !(isAgentNode(source) || isLoopNode(source))) {
    const alias = scope.includeAliases?.get(sourceId);
    const found =
      alias === undefined ? `'${sourceId}'` : `'${alias}' (include returns '${sourceId}')`;
    return `${resumeSubject(node)} source ${found} is not a session-producing command, prompt, or loop node`;
  }
  if (nodesById.has(sourceId) && !scope.transitiveDepsOf(node.id).has(sourceId)) {
    return `${resumeSubject(node)} source '${sourceId}' is not an upstream dependency`;
  }
  return null;
}

/**
 * fan_out.items (slice 2, PR-C) must reference the output of a node that is a
 * TRANSITIVE dependency of the fan-out node — so the item array is guaranteed
 * produced before the node expands. A same-layer or downstream producer would race
 * (the ref resolves to nothing → the node fails closed at run time); catch it at
 * load time with an actionable message instead. A literal `items` with no `$…output`
 * ref is left to the runtime fail-closed check (it must still parse to an array).
 */
function checkFanOutItems(node: AuthoredNode, scope: DagScope): string | null {
  if (
    isIncludeDirective(node) ||
    !(isWorkflowNode(node) || isComposeFanOutNode(node)) ||
    !node.fan_out
  )
    return null;
  const refMatch = new RegExp(OUTPUT_REF_SOURCE).exec(node.fan_out.items);
  const producerId = refMatch?.[1];
  if (producerId === undefined) return null; // no ref surface — runtime fail-closed owns it
  if (!scope.transitiveDepsOf(node.id).has(producerId)) {
    return `Node '${node.id}' fan_out.items references '$${producerId}.output', which is not an upstream dependency — add '${producerId}' to '${node.id}'.depends_on so its item array is produced first`;
  }
  return null;
}

/**
 * Node-local bindings (#2637) must read UPSTREAM producers, mirroring fan_out.items:
 * depends_on is what guarantees a bound producer is terminal before the consumer
 * runs, so binding resolution needs no new scheduling. Only same-scope producers are
 * enforced — a loop_group body node may read the enclosing scope, whose outputs are
 * settled before the group starts (existing body-ref semantics).
 *
 * A composed command node is scanned through the payload its bindings moved to when
 * expansion compiled its body (#2964). This run over the FLATTENED graph is the only
 * one that can see a caller ref forwarded into a binding through `with:` — the child
 * was proven before that value was inserted, so a ref naming a parent node outside the
 * block's dependencies would otherwise reach the executor and fail the node mid-run.
 *
 * An include's binding directive (#5760) lands in the same places, plus a `workflow:`
 * node's `with:` and the composed inputs a bash or script node reads from its env; those
 * two carry only the directive here, since their plain values keep the lenient template
 * path.
 */
function checkBindings(node: AuthoredNode, scope: DagScope): string | null {
  // Capture before narrowing: the include guard below would otherwise filter a
  // compose_fan_out node out of the binding check entirely.
  const composeFanOut = isComposeFanOutNode(node) ? node : undefined;
  if (isIncludeDirective(node)) return null;
  const directiveError = composedDirectiveOrderError(node, scope);
  if (directiveError !== null) return directiveError;
  if (isWorkflowNode(node)) return workflowNodeBindingError(node);
  const nodeWith = isExecNode(node)
    ? node.with
    : isAgentNode(node)
      ? agentNodeBindings(node)
      : composeFanOut?.with;
  if (nodeWith === undefined) return null;
  for (const [name, value] of Object.entries(nodeWith)) {
    const error = bindingOrderError(node, name, value, scope);
    if (error !== null) return error;
  }
  return null;
}

function composedDirectiveOrderError(node: AuthoredDagNode, scope: DagScope): string | null {
  const sources = [readComposedMeta(node)?.inputs, isWorkflowNode(node) ? node.with : undefined];
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      if (!isBindingDirectiveShape(value)) continue;
      const error = bindingOrderError(node, name, value, scope);
      if (error !== null) return error;
    }
  }
  return null;
}

function agentNodeBindings(node: AgentNode) {
  return node.source.kind === 'command' ? node.source.with : readComposedBindings(node);
}

function bindingOrderError(
  node: AuthoredNode,
  name: string,
  value: unknown,
  scope: DagScope
): string | null {
  const read = bindingProducerIds(node, name, value, scope);
  if (typeof read === 'string') return read;
  for (const producerId of read.producerIds) {
    if (!scope.nodesById.has(producerId)) continue; // enclosing scope, or already rejected above
    if (!scope.transitiveDepsOf(node.id).has(producerId)) {
      return `Node '${node.id}' binding 'with.${name}' references '$${producerId}.${read.readsExecution ? 'execution.checkoutStart' : 'output'}', which is not an upstream dependency — add '${producerId}' to '${node.id}'.depends_on so its value is produced first`;
    }
  }
  return null;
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

/** The producers a binding value reads, or the error for a misused checkout-start read. */
function bindingProducerIds(
  node: AuthoredNode,
  name: string,
  value: unknown,
  scope: DagScope
): BindingRead | string {
  if (typeof value === 'string' && new RegExp(EXECUTION_CHECKOUT_REF_SOURCE).test(value)) {
    return checkoutStartRead(node, name, value, scope);
  }
  const producerIds: string[] = [];
  if (typeof value === 'string') {
    const refPattern = new RegExp(OUTPUT_REF_SOURCE, 'g');
    let refMatch: RegExpExecArray | null;
    while ((refMatch = refPattern.exec(value)) !== null) {
      if (refMatch[1] !== INPUTS_SCOPE) producerIds.push(refMatch[1]);
    }
  } else if (isBindingDirective(value)) {
    const ref = parseWholeOutputRef(value.from);
    if (ref !== undefined) producerIds.push(ref.nodeId);
  }
  return { producerIds, readsExecution: false };
}

/** The producer a whole-value `$<node>.execution.checkoutStart` binding reads, or its misuse error. */
function checkoutStartRead(
  node: AuthoredNode,
  name: string,
  value: string,
  scope: DagScope
): BindingRead | string {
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
  if (
    !isIncludeDirective(producer) &&
    !isAgentNode(producer) &&
    !isExecNode(producer) &&
    !isLoopNode(producer)
  ) {
    return `Node '${node.id}' binding 'with.${name}' reads '$${producerId}.execution.checkoutStart', but '${producerId}' is a ${producer.kind} node, which does not execute against the checkout and records no checkout start`;
  }
  return { producerIds: [producerId], readsExecution: true };
}

/**
 * Recursively validate loop_group bodies as scoped sub-DAGs. A loop_group body is
 * sealed for GRAPH edges: its depends_on edges resolve within the body (not the
 * outer DAG), and the body is itself a DAG (unique ids, no cycles). $nodeId.output
 * refs are wider — the accumulated enclosing-scope ids are passed down so body
 * prompts may reference outer nodes (mirrors the executor seeding the scoped output
 * map with outer outputs). Nested loop_groups recurse naturally, accumulating scope.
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
    return `loop_group '${node.id}' body: 'workflow' (sub-run) is not supported inside a loop_group body`;
  }
  // A wait pauses the enclosing loop only as the body's sole terminal sink (#2707 step
  // 3). Anywhere else its resume would replay or skip sibling work.
  const soleSink = loopGroupSoleTerminalSink(node.loop_group.nodes);
  const misplacedPause = node.loop_group.nodes.find(
    (n): n is WaitNode => !isIncludeDirective(n) && isWaitNode(n) && n !== soleSink
  );
  if (misplacedPause) {
    return `loop_group '${node.id}' body: wait node '${misplacedPause.id}' must be the body's sole terminal sink`;
  }
  const nestedWaitGroup = node.loop_group.nodes.find(
    n => !isIncludeDirective(n) && isLoopGroupNode(n) && hasDurableWait(n)
  );
  if (nestedWaitGroup) {
    return `loop_group '${node.id}' body: wait nodes nested below another loop_group are not supported`;
  }
  const { nodesById, enclosingNodes } = scope;
  const scopeNodes = new Map<string, AuthoredNode>([...(enclosingNodes ?? []), ...nodesById]);
  const eligible = new Map(scope.eligibleResumeSources);
  for (const id of scope.transitiveDepsOf(node.id)) {
    const ancestor = nodesById.get(id);
    if (ancestor !== undefined) eligible.set(id, ancestor);
  }
  const bodyError = validateDagStructure(node.loop_group.nodes, {
    enclosingNodes: scopeNodes,
    includeAliases: scope.includeAliases,
    eligibleResumeSources: eligible,
    sessionInputs: scope.sessionInputs,
    loopBodyIds: priorRefIds(node.loop_group.nodes, scope),
    commandContents: scope.commandContents,
  });
  if (bodyError) {
    return `loop_group '${node.id}' body: ${bodyError}`;
  }
  return null;
}
