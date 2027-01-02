import { isIncludeDirective, isWaitNode, isWorkflowNode, isLoopNode } from './node-guards';
import { type AuthoredNode } from './dag-node';

export function canSuspend(node: AuthoredNode): boolean {
  if (isIncludeDirective(node)) return false;
  if (isWaitNode(node) || isWorkflowNode(node)) return true;
  return isLoopNode(node) && node.loop.nodes.some(canSuspend);
}
