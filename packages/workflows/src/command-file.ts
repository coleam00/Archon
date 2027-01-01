import type { AuthoredNode } from './schemas';
import { isAgentNode, isIncludeDirective, isLoopGroupNode, isLoopNode } from './schemas';
import {
  COMPILED_LOOP_COMMAND,
  readComposedFanOutBody,
  type LoopWithCompiledCommand,
} from './compiled-command';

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
  /** The names a command node's own `with:` supplies to its body. */
  boundInputs: readonly string[];
  /** A loop's prompt as composition compiled it, with its caller's `with:` values in place. */
  compiledPrompt?: string;
  /**
   * Inside a composed fan-out body. The fan-out node's own `with:` carries every value
   * such a body receives, so what the body reads is decided there, not here.
   */
  inFanOutBody: boolean;
}

/**
 * Every command-file use in a node list, loop_group bodies and composed fan-out bodies
 * included. Include directives are skipped: their commands are read once they expand.
 */
export function commandFileUses(nodes: readonly AuthoredNode[]): CommandFileUse[] {
  const uses: CommandFileUse[] = [];
  const visit = (node: AuthoredNode, path: string, inFanOutBody: boolean): void => {
    if (isIncludeDirective(node)) return;
    const nodeId = path + node.id;
    if (isAgentNode(node) && node.source.kind === 'command') {
      uses.push({
        nodeId,
        field: 'command',
        name: node.source.name,
        boundInputs: Object.keys(node.source.with ?? {}),
        inFanOutBody,
      });
    } else if (isLoopNode(node) && typeof node.loop.command === 'string') {
      const compiled = (node.loop as typeof node.loop & LoopWithCompiledCommand)[
        COMPILED_LOOP_COMMAND
      ];
      uses.push({
        nodeId,
        field: 'loop.command',
        name: node.loop.command,
        boundInputs: [],
        inFanOutBody,
        ...(compiled?.prompt !== undefined ? { compiledPrompt: compiled.prompt } : {}),
      });
    }
    if (isLoopGroupNode(node)) {
      for (const child of node.loop_group.nodes) visit(child, `${nodeId}/`, inFanOutBody);
    }
    for (const child of readComposedFanOutBody(node) ?? []) visit(child, `${nodeId}/`, true);
  };
  for (const node of nodes) visit(node, '', false);
  return uses;
}

/** The distinct command-file names a node list uses. */
export function collectFileBackedCommandNames(nodes: readonly AuthoredNode[]): Set<string> {
  return new Set(commandFileUses(nodes).map(use => use.name));
}
