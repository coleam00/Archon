import { readComposedFanOutBody } from '../compiled-command';
import { isLoopNode, type DagNode } from '../schemas';

/** Every node a composed fan-out runs per instance, through nested loops and fan-outs. */
export function composedBodyNodes(nodes: readonly DagNode[]): DagNode[] {
  return allNodes(nodes).flatMap(node => {
    const body = readComposedFanOutBody(node);
    if (body === undefined) return [];
    return [...allNodes(body), ...composedBodyNodes(body)];
  });
}

/** Top-level nodes and every loop body, in authored order. */
export function allNodes(nodes: readonly DagNode[]): DagNode[] {
  return nodes.flatMap(node => [node, ...(isLoopNode(node) ? allNodes(node.loop.nodes) : [])]);
}
