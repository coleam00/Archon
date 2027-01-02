import { requestJson } from '../lib/http';
import { toWorkflow, type WorkflowListResult } from '../primitives/workflow';
export type { WorkflowListResult } from '../primitives/workflow';

export async function listWorkflows(cwd: string): Promise<WorkflowListResult> {
  const { workflows, recommended, notStartable, definitions } = await requestJson(
    '/api/workflows',
    'get',
    { query: { cwd } }
  );
  return { workflows: workflows.map(toWorkflow), recommended, notStartable, definitions };
}
