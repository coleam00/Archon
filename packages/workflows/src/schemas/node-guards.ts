import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import type { AgentNode } from './agent-node';
import type { AuthoredNode } from './dag-node';
import type { ExecNode } from './exec-node';
import type { HaltNode } from './halt-node';
import type { ComposeFanOutNode, IncludeDirective } from './include-node';
import type { WaitNode } from './wait-node';
import type { WorkflowNode } from './workflow-node';

/** Type guard: check if a DAG node is an agent (command-file or inline-prompt) node */
export function isAgentNode(node: AuthoredNode): node is AgentNode {
  return node.kind === 'agent';
}

/** Type guard: check if a DAG node is an exec (bash or script) node */
export function isExecNode(node: AuthoredNode): node is ExecNode {
  return node.kind === 'exec';
}

/** Type guard: check if a DAG node is a durable world-wait node. */
export function isWaitNode(node: AuthoredNode): node is WaitNode {
  return node.kind === 'wait';
}

/** Type guard: check if a DAG node is a halt (workflow termination) node */
export function isHaltNode(node: AuthoredNode): node is HaltNode {
  return node.kind === 'halt';
}

/** Type guard: check if a DAG node is a loop */
export function isLoopNode<N extends AuthoredNode>(
  node: N
): node is Extract<N, { kind: typeof STORED_LOOP_KIND }> {
  return node.kind === STORED_LOOP_KIND;
}

/** Type guard: check if a DAG node is a workflow (runtime sub-run) node */
export function isWorkflowNode(node: AuthoredNode): node is WorkflowNode {
  return node.kind === 'workflow';
}

/** Type guard: check if a node is a runtime-width composed fan-out (include + fan_out) */
export function isComposeFanOutNode(node: AuthoredNode): node is ComposeFanOutNode {
  return node.kind === 'compose_fan_out';
}

/**
 * Type guard: check if a pre-expansion graph entry is an include directive rather
 * than an executable `DagNode`. Normalized includes have their own discriminant even
 * though they are not executable `DagNode`s (#2486).
 */
export function isIncludeDirective(node: AuthoredNode): node is IncludeDirective {
  const candidate = node as { kind?: unknown; include?: unknown };
  return (
    candidate.kind === 'include' ||
    (candidate.kind === undefined && typeof candidate.include === 'string')
  );
}
