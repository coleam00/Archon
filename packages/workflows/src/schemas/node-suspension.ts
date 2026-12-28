import { isIncludeDirective, isWaitNode, isWorkflowNode, isLoopGroupNode } from './node-guards';
import { type AuthoredNode } from './dag-node';

export function canSuspend(node: AuthoredNode): boolean {
  if (isIncludeDirective(node)) return false;
  if (isWaitNode(node) || isWorkflowNode(node)) return true;
  return isLoopGroupNode(node) && node.loop_group.nodes.some(canSuspend);
}
