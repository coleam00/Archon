import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { WORKFLOW_NODE_TYPES, type WorkflowNodeType } from '@archon/paths/telemetry-events';
import { z } from 'zod';
import type { NodeDescriptor } from './schemas/node-execution';

/**
 * A node's kind as the API serves it (the pack graph and the workflow list): the closed
 * list `nodeTypeName` maps every node onto.
 */
export const workflowNodeKindSchema = z.enum(WORKFLOW_NODE_TYPES).meta({ id: 'WorkflowNodeKind' });

/** The word an author writes for a stored node type: {@link STORED_LOOP_KIND} is a `loop:` in the YAML. */
export const authoredNodeWord = (type: string): string =>
  type === STORED_LOOP_KIND ? 'loop' : type;

/**
 * The one classifier from node kind to node type name, for telemetry, the dry-run trace
 * and the API's node `kind` alike. Takes a persisted node descriptor or a live `DagNode`,
 * which carries the same discriminators. A node kind with no case here is a compile
 * error, for every reader.
 */
export function nodeTypeName(node: NodeDescriptor): WorkflowNodeType {
  switch (node.kind) {
    case 'agent':
      return node.source.kind === 'command' ? 'command' : 'prompt';
    case 'exec':
      return node.runtime === 'sh' ? 'bash' : 'script';
    case 'loop':
      return 'loop';
    case STORED_LOOP_KIND:
      return STORED_LOOP_KIND;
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
