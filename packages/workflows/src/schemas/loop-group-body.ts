import type {
  AuthoredDagNode,
  AuthoredLoopGroupNode,
  AuthoredNode,
  DagNode,
  LoopGroupNode,
} from './dag-node';
import type { AgentNode } from './agent-node';
import type { IncludeDirective } from './include-node';
import { isAgentNode, isIncludeDirective, isLoopGroupNode, isWaitNode } from './node-guards';

/**
 * A loop_group body's terminal sinks: the entries no other body entry depends on,
 * in body order. A gate or wait only pauses the enclosing loop when it is the SOLE
 * one (#2707 step 3) — see `loopGroupSoleTerminalSink`. Load-time checks and the
 * runtime share this so the two can never disagree about which node a body ends on.
 */
function loopGroupBodySinks<T extends { id: string; depends_on?: readonly string[] }>(
  body: readonly T[]
): T[] {
  const dependedOn = new Set(body.flatMap(n => n.depends_on ?? []));
  return body.filter(n => !dependedOn.has(n.id));
}

/** The body's only terminal sink, or `undefined` when it ends on zero or several. */
export function loopGroupSoleTerminalSink<T extends { id: string; depends_on?: readonly string[] }>(
  body: readonly T[]
): T | undefined {
  const sinks = loopGroupBodySinks(body);
  return sinks.length === 1 ? sinks[0] : undefined;
}

/**
 * The body entries an iteration's output is read from, in body order: the terminal
 * sinks, with a sink that asks a human (an attention wait) read
 * past to the entries it depends on. A pause asks about the work; it is not the work,
 * so the group's output is the same whether the pause was skipped or answered (#4043).
 * The answer stays on the pause's own output, where `until_bash` and
 * `$LOOP_PREV.<pause>.output` read it.
 */
export function loopGroupOutputNodes<T extends AuthoredNode>(body: readonly T[]): T[] {
  return loopGroupBodySinks(body).flatMap(sink =>
    isWaitNode(sink) && sink.wait.attention !== undefined
      ? body.filter(n => sink.depends_on?.includes(n.id))
      : [sink]
  );
}

/**
 * The one body node a loop's output, contract and resumable session come from, looking
 * through a nested loop to the node inside it; undefined when the body ends on several. An
 * include not yet expanded is returned as it is: what it ends on is not known until then,
 * and the pass over the expanded graph asks again.
 */
function loopOutputNode(loop: LoopGroupNode): DagNode | undefined;
function loopOutputNode(loop: AuthoredLoopGroupNode): AuthoredNode | undefined;
function loopOutputNode(loop: AuthoredLoopGroupNode): AuthoredNode | undefined {
  const only = soleLoopOutputEntry(loop);
  return only !== undefined && isLoopGroupNode(only) ? loopOutputNode(only) : only;
}

function soleLoopOutputEntry(loop: AuthoredLoopGroupNode): AuthoredNode | undefined {
  const entries = loopGroupOutputNodes(loop.loop_group.nodes);
  return entries.length === 1 ? entries[0] : undefined;
}

/**
 * The prompt or command node whose last session `context: { resume: <loop> }` continues, or
 * the include that stands for it until expansion; undefined when the loop ends on anything
 * else. A nested loop's session stays its own.
 */
export function loopSessionNode(loop: LoopGroupNode): AgentNode | undefined;
export function loopSessionNode(
  loop: AuthoredLoopGroupNode
): AgentNode | IncludeDirective | undefined;
export function loopSessionNode(
  loop: AuthoredLoopGroupNode
): AgentNode | IncludeDirective | undefined {
  const entry = soleLoopOutputEntry(loop);
  return entry !== undefined && (isAgentNode(entry) || isIncludeDirective(entry))
    ? entry
    : undefined;
}

/**
 * The node whose `output_format` is the contract for what `node` outputs: a loop's output
 * node, and every other node itself. Undefined, or an include, as {@link loopOutputNode} says.
 */
export function outputContractNode(node: DagNode): DagNode | undefined;
export function outputContractNode(node: AuthoredNode): AuthoredNode | undefined;
export function outputContractNode(node: AuthoredNode): AuthoredNode | undefined {
  return isLoopGroupNode(node) ? loopOutputNode(node) : node;
}

/**
 * `node` with `change` applied to its {@link outputContractNode}, inside the loop when it is
 * one; `node` itself when nothing changes or no one node is its contract's.
 */
export function withOutputContractNode(
  node: AuthoredDagNode,
  change: (contract: AuthoredDagNode) => AuthoredDagNode
): AuthoredDagNode {
  if (!isLoopGroupNode(node)) return change(node);
  const entry = soleLoopOutputEntry(node);
  if (entry === undefined || isIncludeDirective(entry)) return node;
  const next = withOutputContractNode(entry, change);
  if (next === entry) return node;
  const nodes = node.loop_group.nodes.map(child => (child === entry ? next : child));
  return { ...node, loop_group: { ...node.loop_group, nodes } };
}

/**
 * Collect the static ids of every node in a loop_group body, recursing into nested
 * loop_group bodies. This is the *typo detector* for `$LOOP_PREV.<id>.output.<field>`
 * refs: an id that matches no node anywhere in the (possibly nested) body is a genuine
 * typo, distinct from a real body id that merely has no prior-iteration output yet.
 * The loader refuses a `$LOOP_PREV` ref whose id is outside this set for every enclosing
 * body, so the load check and the runtime agree on which ids a body may name.
 *
 * The transitive set (not just the outer group's direct ids) is deliberate: nested
 * loop_group bodies reuse the OUTER loop's prior-iteration snapshot, so a ref inside a
 * nested body may legitimately name an inner-group node id (which resolves to '' at the
 * outer granularity — see `loopPrevRefToken` in dag/loop-scope.ts). Including descendants keeps
 * such real-but-empty refs lenient while still catching ids that exist nowhere.
 */
export function collectLoopBodyNodeIds(
  nodes: readonly AuthoredNode[],
  into: Set<string> = new Set<string>()
): Set<string> {
  for (const n of nodes) {
    into.add(n.id);
    if (!isIncludeDirective(n) && isLoopGroupNode(n))
      collectLoopBodyNodeIds(n.loop_group.nodes, into);
  }
  return into;
}
