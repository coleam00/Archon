import type {
  AuthoredDagNode,
  AuthoredLoopNode,
  AuthoredNode,
  DagNode,
  LoopNode,
} from './dag-node';
import type { AgentNode } from './agent-node';
import type { IncludeDirective } from './include-node';
import { isAgentNode, isIncludeDirective, isLoopNode, isWaitNode } from './node-guards';

/**
 * A loop body's terminal sinks: the entries no other body entry depends on,
 * in body order. A gate or wait only pauses the enclosing loop when it is the SOLE
 * one (#2707 step 3) — see `loopSoleTerminalSink`. Load-time checks and the
 * runtime share this so the two can never disagree about which node a body ends on.
 */
function loopBodySinks<T extends { id: string; depends_on?: readonly string[] }>(
  body: readonly T[]
): T[] {
  const dependedOn = new Set(body.flatMap(n => n.depends_on ?? []));
  return body.filter(n => !dependedOn.has(n.id));
}

/** The body's only terminal sink, or `undefined` when it ends on zero or several. */
export function loopSoleTerminalSink<T extends { id: string; depends_on?: readonly string[] }>(
  body: readonly T[]
): T | undefined {
  const sinks = loopBodySinks(body);
  return sinks.length === 1 ? sinks[0] : undefined;
}

/**
 * The body entries an iteration's output is read from, in body order: the terminal
 * sinks, with a sink that asks a human (an attention wait) read
 * past to the entries it depends on. A pause asks about the work; it is not the work,
 * so the loop's output is the same whether the pause was skipped or answered (#4043).
 * The answer stays on the pause's own output, where `until_bash` and
 * `$LOOP_PREV.<pause>.output` read it.
 */
export function loopRoundOutputNodes<T extends AuthoredNode>(body: readonly T[]): T[] {
  return loopBodySinks(body).flatMap(sink =>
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
function loopOutputNode(loop: LoopNode): DagNode | undefined;
function loopOutputNode(loop: AuthoredLoopNode): AuthoredNode | undefined;
function loopOutputNode(loop: AuthoredLoopNode): AuthoredNode | undefined {
  const only = soleLoopOutputEntry(loop);
  return only !== undefined && isLoopNode(only) ? loopOutputNode(only) : only;
}

function soleLoopOutputEntry(loop: AuthoredLoopNode): AuthoredNode | undefined {
  const entries = loopRoundOutputNodes(loop.loop.nodes);
  return entries.length === 1 ? entries[0] : undefined;
}

/**
 * The prompt or command node whose last session `context: { resume: <loop> }` continues, or
 * the include that stands for it until expansion; undefined when the loop ends on anything
 * else. A nested loop's session stays its own.
 */
export function loopSessionNode(loop: LoopNode): AgentNode | undefined;
export function loopSessionNode(loop: AuthoredLoopNode): AgentNode | IncludeDirective | undefined;
export function loopSessionNode(loop: AuthoredLoopNode): AgentNode | IncludeDirective | undefined {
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
  return isLoopNode(node) ? loopOutputNode(node) : node;
}

/**
 * `node` with `change` applied to its {@link outputContractNode}, inside the loop when it is
 * one; `node` itself when nothing changes or no one node is its contract's.
 */
export function withOutputContractNode(
  node: AuthoredDagNode,
  change: (contract: AuthoredDagNode) => AuthoredDagNode
): AuthoredDagNode {
  if (!isLoopNode(node)) return change(node);
  const entry = soleLoopOutputEntry(node);
  if (entry === undefined || isIncludeDirective(entry)) return node;
  const next = withOutputContractNode(entry, change);
  if (next === entry) return node;
  const nodes = node.loop.nodes.map(child => (child === entry ? next : child));
  return { ...node, loop: { ...node.loop, nodes } };
}

/**
 * Collect the static ids of every node in a loop body, recursing into nested
 * loop bodies. This is the *typo detector* for `$LOOP_PREV.<id>.output.<field>`
 * refs: an id that matches no node anywhere in the (possibly nested) body is a genuine
 * typo, distinct from a real body id that merely has no prior-iteration output yet.
 * The loader refuses a `$LOOP_PREV` ref whose id is outside this set for every enclosing
 * body, so the load check and the runtime agree on which ids a body may name.
 *
 * The transitive set (not just the outer loop's direct ids) is deliberate: nested
 * loop bodies reuse the OUTER loop's prior-iteration snapshot, so a ref inside a
 * nested body may legitimately name an inner-loop node id (which resolves to '' at the
 * outer granularity — see `loopPrevRefToken` in dag/loop-scope.ts). Including descendants keeps
 * such real-but-empty refs lenient while still catching ids that exist nowhere.
 */
export function collectLoopBodyNodeIds(
  nodes: readonly AuthoredNode[],
  into: Set<string> = new Set<string>()
): Set<string> {
  for (const n of nodes) {
    into.add(n.id);
    if (!isIncludeDirective(n) && isLoopNode(n)) collectLoopBodyNodeIds(n.loop.nodes, into);
  }
  return into;
}
