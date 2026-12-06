/**
 * Which session a `context: { resume: S }` node continues (#6470).
 *
 * The answer comes from the dependency graph, never from timing, so a run, its retries
 * and its run resume all fork the same point. A node continues the newest completed
 * upstream node that itself resumed S, or S when there is none. Resumers on parallel
 * branches stay unresolved until a later resumer of S joins them: it continues their last
 * shared point and names the branches it gave up. A completed loop_group's owner counts as
 * a resumer for the nodes after the group, under its step path (`group.owner`).
 *
 * S and every fork stay immutable: the provider always forks the chosen session.
 */
import type { DagNode, LoopGroupNode, NodeContext } from '../schemas';
import { isLoopGroupNode, isNodeContextResume, isNodeContextSame } from '../schemas';
import { resolvedBodyNodes } from '../graph-plan';

/**
 * The resumers of a source a point in the graph has seen. Each tip is a chain of session
 * keys after the source, oldest first. More than one tip means resumers on parallel
 * branches that no later resumer has joined yet. `[[]]` is the source itself.
 */
export interface ResumeLineage {
  tips: readonly (readonly string[])[];
}

/** A node's starting point for its source: the key it forks, and the branches it gave up. */
export interface ResumeFork {
  /** The handle key to fork: the shared chain's last key, or the source itself. */
  forkKey: string;
  /** The chain the fork point ends, after the source. */
  chain: readonly string[];
  dropped: readonly string[];
}

export const SOURCE_LINEAGE: ResumeLineage = { tips: [[]] };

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

/**
 * The body nodes of a group that own a session forked from a source outside the body. A
 * completed group exports each one's final session under `<group>.<owner>`, which is also
 * the step path its checkpoint row has. An owner in a nested group stays private to the
 * enclosing body.
 */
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
 * The owner whose final session a completed group passes on for one source: the one every
 * other owner that left a session leads into within the body, so it resolved them. Owners
 * keep private cursors across iterations, so no other ancestry between their final
 * sessions is known; without such an owner they stay diverged branches.
 */
function resolvingOwner(group: LoopGroupNode, owners: readonly string[]): string | undefined {
  const byId = new Map(resolvedBodyNodes(group.loop_group).map(n => [n.id, n]));
  const upstream = (id: string, seen = new Set<string>()): Set<string> => {
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!seen.has(dep)) {
        seen.add(dep);
        upstream(dep, seen);
      }
    }
    return seen;
  };
  return owners.find(candidate => {
    const before = upstream(candidate);
    return owners.every(other => other === candidate || before.has(other));
  });
}

/** Every source a node inside the group resumes, nested groups included. */
export function sourcesResumedWithin(group: LoopGroupNode): ReadonlySet<string> {
  const sources = new Set<string>();
  const walk = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      if (isNodeContextResume(node.context)) sources.add(node.context.resume);
      if (isLoopGroupNode(node)) walk(resolvedBodyNodes(node.loop_group));
    }
  };
  walk(resolvedBodyNodes(group.loop_group));
  return sources;
}

/**
 * The lineage `nodeId` starts from for `sourceId`, within one scope's `nodes`.
 * `leftSession(key)` holds when that key completed and left a session a later node may
 * fork. `entry` is the lineage the scope starts from: the source at top level, and inside
 * a loop_group body the lineage the group itself was reached with.
 */
export function lineageAt(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage = SOURCE_LINEAGE
): ResumeLineage {
  return scopeLineage(nodes, sourceId, leftSession, entry).at(nodeId);
}

/** The point `nodeId`, which resumes `sourceId`, forks. See {@link lineageAt}. */
export function resolveResumeLineage(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage | undefined
): ResumeFork {
  return forkOf(lineageAt(nodes, nodeId, sourceId, leftSession, entry), sourceId);
}

/** Where a lineage meets: its tips' longest common prefix; every tip beyond it is dropped. */
function forkOf(lineage: ResumeLineage, sourceId: string): ResumeFork {
  const [first = [], ...rest] = lineage.tips;
  let shared = first.length;
  for (const tip of rest) {
    let i = 0;
    while (i < shared && i < tip.length && tip[i] === first[i]) i++;
    shared = i;
  }
  const chain = first.slice(0, shared);
  const dropped = lineage.tips.flatMap(tip => (tip.length > shared ? [tip.at(-1) ?? ''] : []));
  return { forkKey: chain.at(-1) ?? sourceId, chain, dropped };
}

/** Lineages of one scope's nodes, memoized so a wide diamond is walked once. */
function scopeLineage(
  nodes: readonly DagNode[],
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage
): { at: (nodeId: string) => ResumeLineage } {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const memo = new Map<string, ResumeLineage>();

  const at = (nodeId: string): ResumeLineage => {
    const deps = byId.get(nodeId)?.depends_on ?? [];
    return deps.length === 0 ? entry : merge(deps.map(out));
  };

  const out = (nodeId: string): ResumeLineage => {
    const known = memo.get(nodeId);
    if (known !== undefined) return known;
    const node = byId.get(nodeId);
    const before = at(nodeId);
    let result = before;
    if (node !== undefined && isNodeContextResume(node.context)) {
      // A resumer joins whatever branches reached it: it continues their shared point.
      if (node.context.resume === sourceId && leftSession(nodeId)) {
        result = { tips: [[...forkOf(before, sourceId).chain, nodeId]] };
      }
    } else if (node !== undefined && isLoopGroupNode(node)) {
      const owners = directResumeOwners(node)
        .filter(o => o.sourceId === sourceId && leftSession(`${nodeId}.${o.ownerId}`))
        .map(o => o.ownerId);
      if (owners.length > 0) {
        const resolver = resolvingOwner(node, owners);
        const base = forkOf(before, sourceId).chain;
        result = {
          tips: (resolver !== undefined ? [resolver] : owners).map(o => [
            ...base,
            `${nodeId}.${o}`,
          ]),
        };
      }
    }
    memo.set(nodeId, result);
    return result;
  };

  return { at };
}

/**
 * The fork chains form a tree rooted at the source. A chain that is a prefix of another
 * is absorbed by it: the longer one already holds its turns. Diverged chains all stay.
 */
function merge(inputs: readonly ResumeLineage[]): ResumeLineage {
  const isStrictPrefix = (a: readonly string[], b: readonly string[]): boolean =>
    a.length < b.length && a.every((key, i) => b[i] === key);
  const all = inputs.flatMap(i => i.tips);
  const distinct = [...new Map(all.map(tip => [tip.join('\n'), tip])).values()];
  return { tips: distinct.filter(tip => !distinct.some(other => isStrictPrefix(tip, other))) };
}
