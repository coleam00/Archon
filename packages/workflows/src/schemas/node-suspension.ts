import { isIncludeDirective, isWaitNode, isWorkflowNode, isLoopGroupNode } from './node-guards';
import { type DagNode } from './dag-node';
import { type IncludeDirective } from './include-node';

export function canSuspend(node: DagNode | IncludeDirective): boolean {
  if (isIncludeDirective(node)) return false;
  if (isWaitNode(node) || isWorkflowNode(node)) return true;
  return isLoopGroupNode(node) && node.loop_group.nodes.some(canSuspend);
}
