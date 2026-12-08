import { WORKFLOW_NODE_TYPES, type WorkflowNodeType } from '@archon/paths/telemetry-events';
import { z } from 'zod';
import type { NodeDescriptor } from './schemas/node-execution';

/**
 * A node's kind as the API serves it (the pack graph and the workflow list):
 * the closed list `telemetryNodeType` maps every node onto.
 */
export const workflowNodeKindSchema = z.enum(WORKFLOW_NODE_TYPES).meta({ id: 'WorkflowNodeKind' });

/**
 * A node's closed kind, reported by telemetry and served by the API. Takes a persisted
 * node descriptor; a live `DagNode` carries the same discriminators and is accepted too.
 */
export function telemetryNodeType(node: NodeDescriptor): WorkflowNodeType {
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
