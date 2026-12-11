import { requestJson } from '../lib/http';
import { toWorkflow, type WorkflowListResult } from '../primitives/workflow';
import type { WorkflowGraphNode } from '../primitives/workflow-graph';
export type { WorkflowListResult } from '../primitives/workflow';

export async function listWorkflows(cwd: string): Promise<WorkflowListResult> {
  const res = await requestJson('/api/workflows', 'get', { query: { cwd } });
  return { workflows: res.workflows.map(toWorkflow), recommended: res.recommended ?? [] };
}

/**
 * Get a workflow's DAG structure (nodes + dependencies) for the graph panel.
 *
 * Read from the list, not `GET /api/workflows/{name}`: the two routes serve different
 * things. The by-name route serves the authored definition; the list serves the
 * display summary, whose nodes carry the closed node kind the graph draws.
 */
export async function getWorkflowGraph(name: string, cwd: string): Promise<WorkflowGraphNode[]> {
  const res = await requestJson('/api/workflows', 'get', { query: { cwd } });
  const match = res.workflows.find(w => w.workflow.name === name);
  if (match === undefined) {
    throw new Error(`Workflow not found: ${name}`);
  }
  const nodes = match.workflow.nodes ?? [];
  return nodes.map(
    (n): WorkflowGraphNode => ({
      id: n.id,
      dependsOn: n.depends_on ?? [],
      kind: n.kind,
    })
  );
}
