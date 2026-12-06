import type { DagNode, IncludeDirective } from './schemas';
import { isAgentNode, isIncludeDirective, isLoopGroupNode, isLoopNode } from './schemas';
import { readComposedFanOutBody } from './compiled-command';

/** One node's use of a command file: the node, the field that names it, and the name. */
export interface CommandFileUse {
  nodeId: string;
  field: 'command' | 'loop.command';
  name: string;
}

/**
 * Every command-file use in a node list, loop_group bodies and composed fan-out bodies
 * included. Include directives are skipped: their commands are read once they expand.
 */
export function commandFileUses(nodes: readonly (DagNode | IncludeDirective)[]): CommandFileUse[] {
  const uses: CommandFileUse[] = [];
  const visit = (node: DagNode | IncludeDirective): void => {
    if (isIncludeDirective(node)) return;
    if (isAgentNode(node) && node.source.kind === 'command') {
      uses.push({ nodeId: node.id, field: 'command', name: node.source.name });
    } else if (isLoopNode(node) && typeof node.loop.command === 'string') {
      uses.push({ nodeId: node.id, field: 'loop.command', name: node.loop.command });
    }
    if (isLoopGroupNode(node)) node.loop_group.nodes.forEach(visit);
    readComposedFanOutBody(node)?.forEach(visit);
  };
  nodes.forEach(visit);
  return uses;
}

/** The distinct command-file names a node list uses. */
export function collectFileBackedCommandNames(
  nodes: readonly (DagNode | IncludeDirective)[]
): Set<string> {
  return new Set(commandFileUses(nodes).map(use => use.name));
}
