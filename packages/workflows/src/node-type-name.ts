import type { WorkflowNodeType } from '@archon/paths';
import type { NodeDescriptor } from './schemas/node-execution';

/**
 * The one classifier from node kind to node type name, for telemetry and the
 * dry-run trace alike. Takes a persisted node descriptor or a live `DagNode`,
 * which carries the same discriminators. A node kind with no case here is a
 * compile error, for both readers.
 */
export function nodeTypeName(node: NodeDescriptor): WorkflowNodeType {
  switch (node.kind) {
    case 'agent':
      return node.source.kind === 'command' ? 'command' : 'prompt';
    case 'exec':
      return node.runtime === 'sh' ? 'bash' : 'script';
    case 'loop':
      return 'loop';
    case 'loop_group':
      return 'loop_group';
    case 'gate':
      return 'approval';
    case 'wait':
      return 'wait';
    case 'halt':
      return 'cancel';
    case 'workflow':
      return 'workflow';
    case 'compose_fan_out':
    case 'compose_fan_out_instance':
      return 'compose_fan_out';
    default: {
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}
