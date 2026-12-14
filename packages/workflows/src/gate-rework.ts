import {
  WORKFLOW_SCOPED_FIELDS,
  type WorkflowScopedField,
  attachWorkflowScopedFields,
  readWorkflowScopedFields,
} from './compiled-command';
import type { AgentNode, GateNode } from './schemas';

/**
 * The AI-turn fields a gate hands its rework turn: the workflow-scoped fields minus
 * `persist_session`, which a rework turn never resumes across runs.
 */
const REWORK_TURN_FIELDS = WORKFLOW_SCOPED_FIELDS.map(([, nodeKey]) => nodeKey).filter(
  (field): field is Exclude<WorkflowScopedField, 'persist_session'> => field !== 'persist_session'
);

/**
 * The agent node a gate's rework turn runs. The run and every provider walk build it here,
 * so they agree on its provider: it carries the gate's AI config, whether the gate wrote it
 * or the collapse pushed it from the workflow, and which of the two it was.
 */
export function gateReworkNode(node: GateNode, prompt: string): AgentNode {
  const rework: AgentNode = {
    id: `${node.id}:on_reject`,
    kind: 'agent',
    source: { kind: 'inline', prompt },
    ...(node.depends_on ? { depends_on: node.depends_on } : {}),
    ...(node.idle_timeout ? { idle_timeout: node.idle_timeout } : {}),
  };
  for (const field of REWORK_TURN_FIELDS) {
    if (node[field] !== undefined) Object.assign(rework, { [field]: node[field] });
  }
  attachWorkflowScopedFields(
    rework,
    readWorkflowScopedFields(node).filter(field => field !== 'persist_session')
  );
  return rework;
}
