import { requestJson } from '../lib/http';
import { toWorkflow, type WorkflowListResult } from '../primitives/workflow';
export type { WorkflowListResult } from '../primitives/workflow';

export async function listWorkflows(cwd: string): Promise<WorkflowListResult> {
  const res = await requestJson('/api/workflows', 'get', { query: { cwd } });
  return { workflows: res.workflows.map(toWorkflow), recommended: res.recommended ?? [] };
}
