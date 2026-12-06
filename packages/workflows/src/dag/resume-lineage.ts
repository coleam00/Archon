/**
 * Which session a `context: { resume: S }` node continues (#6470).
 *
 * The answer comes from the dependency graph, never from timing, so a run, its retries
 * and its run resume all fork the same point. A node continues the newest completed
 * upstream node that itself resumed S, or S when there is none. Parallel resumers
 * diverge, so a node downstream of several continues their last shared point and names
 * the branches it dropped. A loop_group owner's final session counts as a resumer for
 * nodes after the group, under {@link exportedOwnerKey}.
 *
 * S and every fork stay immutable: the provider always forks the chosen session.
 */
import type { DagNode, LoopGroupNode, NodeContext } from '../schemas';
import { isLoopGroupNode, isNodeContextResume, isNodeContextSame } from '../schemas';
import { resolvedBodyNodes } from '../graph-plan';

/**
 * The resumers of a source a point in the graph has seen, oldest first, after the source
 * itself; and the resumer branches given up to reach it.
 */
export interface ResumeLineage {
  chain: readonly string[];
  dropped: readonly string[];
}

/** A node's starting point for its source: the session key it forks, and how it got there. */
export interface ResumeFork extends ResumeLineage {
  /** The handle key to fork: the chain's last element, or the source itself. */
  forkKey: string;
}

const EMPTY: ResumeLineage = { chain: [], dropped: [] };

/**
 * The key under which a completed loop_group exports an owner's final session. It equals
 * the step path the owner's session checkpoint is recorded under, so run resume finds it.
 */
export function exportedOwnerKey(groupId: string, ownerId: string): string {
  return `${groupId}.${ownerId}`;
}

/**
 * A loop_group body node owns a private session cursor continued across iterations when
 * it resumes a source outside its own body, or declares `context: same`. A same-body
 * source is forked afresh in every iteration, so its consumer never owns a cursor.
 */
export function ownsBodySessionCursor(
  node: { context?: NodeContext },
  bodyNodeIds: ReadonlySet<string>
): boolean {
  if (isNodeContextSame(node.context)) return true;
  return isNodeContextResume(node.context) && !bodyNodeIds.has(node.context.resume);
}

/** The body nodes of a group that own a session forked from a source outside the body. */
export function directResumeOwners(
  group: LoopGroupNode
): readonly { ownerId: string; sourceId: string }[] {
  const bodyNodes = resolvedBodyNodes(group.loop_group);
  const bodyNodeIds = new Set(bodyNodes.map(n => n.id));
  return bodyNodes.flatMap(n =>
    isNodeContextResume(n.context) && ownsBodySessionCursor(n, bodyNodeIds)
      ? [{ ownerId: n.id, sourceId: n.context.resume }]
      : []
  );
}

/**
 * The starting point of `nodeId`, which resumes `sourceId`, within one scope's `nodes`.
 * `leftSession(key)` holds when that key completed and left a session a later node may
 * fork. `entry` is the lineage the scope starts from: none at top level, and inside a
 * loop_group body the lineage the group itself was reached with.
 */
export function resolveResumeLineage(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage | undefined
): ResumeFork {
  const lineage = scopeLineage(nodes, sourceId, leftSession, entry ?? EMPTY).at(nodeId);
  return { ...lineage, forkKey: lineage.chain.at(-1) ?? sourceId };
}

/** `at(id)` is the lineage a node starts from. Memoized, so a wide diamond is walked once. */
function scopeLineage(
  nodes: readonly DagNode[],
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage
): { at: (nodeId: string) => ResumeLineage } {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const outMemo = new Map<string, ResumeLineage>();

  const at = (nodeId: string): ResumeLineage => {
    const deps = byId.get(nodeId)?.depends_on ?? [];
    return deps.length === 0 ? entry : merge(deps.map(out));
  };

  const out = (nodeId: string): ResumeLineage => {
    const memo = outMemo.get(nodeId);
    if (memo !== undefined) return memo;
    const node = byId.get(nodeId);
    const before = at(nodeId);
    let result = before;
    if (node !== undefined && isNodeContextResume(node.context)) {
      if (node.context.resume === sourceId && leftSession(nodeId)) {
        result = { chain: [...before.chain, nodeId], dropped: [] };
      }
    } else if (node !== undefined && isLoopGroupNode(node)) {
      const exported = directResumeOwners(node)
        .filter(o => o.sourceId === sourceId)
        .map(o => exportedOwnerKey(node.id, o.ownerId))
        .filter(leftSession);
      if (exported.length > 0) {
        result = merge(exported.map(key => ({ chain: [...before.chain, key], dropped: [] })));
      }
    }
    outMemo.set(nodeId, result);
    return result;
  };

  return { at };
}

/**
 * The fork chains form a tree rooted at the source. A chain that is a prefix of another
 * is absorbed by it: the longer one already holds its turns. Chains that diverge meet at
 * their longest common prefix, and each one's tip beyond it is dropped.
 */
function merge(inputs: readonly ResumeLineage[]): ResumeLineage {
  const isStrictPrefix = (a: readonly string[], b: readonly string[]): boolean =>
    a.length < b.length && a.every((key, i) => b[i] === key);
  const distinct = [...new Map(inputs.map(i => [i.chain.join('\n'), i.chain])).values()];
  const tips = distinct.filter(chain => !distinct.some(other => isStrictPrefix(chain, other)));
  const first = tips[0] ?? [];
  let shared = first.length;
  for (const chain of tips) {
    let i = 0;
    while (i < shared && i < chain.length && chain[i] === first[i]) i++;
    shared = i;
  }
  const dropped = new Set(inputs.flatMap(i => i.dropped));
  for (const chain of tips) {
    const tip = chain.at(-1);
    if (chain.length > shared && tip !== undefined) dropped.add(tip);
  }
  return { chain: first.slice(0, shared), dropped: [...dropped] };
}
