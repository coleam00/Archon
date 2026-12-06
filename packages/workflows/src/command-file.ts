import type { DagNode, IncludeDirective } from './schemas';
import { isAgentNode, isIncludeDirective, isLoopGroupNode, isLoopNode } from './schemas';
import { readComposedFanOutBody } from './compiled-command';

/** One node's use of a command file: where it is, the field that names it, and the name. */
export interface CommandFileUse {
  /**
   * The node's id, or for a node inside a loop group or a composed fan-out body, its path
   * from the top level with ids joined by `/`. A block reached through two wrappers is
   * named once under each, such as `a__fan/fan__ask` and `b__fan/fan__ask`.
   */
  nodeId: string;
  field: 'command' | 'loop.command';
  name: string;
  node: DagNode;
}

/**
 * Every command-file use in a node list, loop_group bodies and composed fan-out bodies
 * included. Include directives are skipped: their commands are read once they expand.
 */
export function commandFileUses(nodes: readonly (DagNode | IncludeDirective)[]): CommandFileUse[] {
  const uses: CommandFileUse[] = [];
  const visit = (node: DagNode | IncludeDirective, path: string): void => {
    if (isIncludeDirective(node)) return;
    const nodeId = path + node.id;
    if (isAgentNode(node) && node.source.kind === 'command') {
      uses.push({ nodeId, field: 'command', name: node.source.name, node });
    } else if (isLoopNode(node) && typeof node.loop.command === 'string') {
      uses.push({ nodeId, field: 'loop.command', name: node.loop.command, node });
    }
    const children = isLoopGroupNode(node)
      ? node.loop_group.nodes
      : (readComposedFanOutBody(node) ?? []);
    for (const child of children) visit(child, `${nodeId}/`);
  };
  for (const node of nodes) visit(node, '');
  return uses;
}

/** The distinct command-file names a node list uses. */
export function collectFileBackedCommandNames(
  nodes: readonly (DagNode | IncludeDirective)[]
): Set<string> {
  return new Set(commandFileUses(nodes).map(use => use.name));
}
