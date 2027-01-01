/**
 * What is told of a run's direct sub-runs, and in which order: the one shape behind the run's
 * document (`run-document.ts`) and the console's run page. Like a run's summary it is built field
 * by field: the row, its `metadata`, its message, and user and conversation ids never enter it.
 */
import { z } from 'zod';
import { readSubrunMetadata } from './schemas/run-metadata';
import { workflowRunStatusSchema } from './schemas/run-status';
import type { WorkflowRun } from './schemas/workflow-run';

export const subRunSchema = z
  .object({
    id: z.string(),
    workflow: z.string(),
    status: workflowRunStatusSchema,
    nodeId: z
      .string()
      .nullable()
      .describe(
        "The step of the parent that started it, as the parent's `nodes` name it; null when it was not recorded"
      ),
    index: z
      .number()
      .int()
      .nullable()
      .describe(
        "Its zero-based position in the step's fan-out, as `fanOutOutcome` counts them; null for a step that starts one sub-run"
      ),
  })
  .meta({ id: 'SubRun' });
export type SubRun = z.infer<typeof subRunSchema>;

/**
 * `children`, the runs a store found under one parent, oldest first. SQLite stores whole seconds,
 * so the items of a fan-out often start at the same time: those go by their position.
 */
export function subRunsOf(children: readonly WorkflowRun[]): SubRun[] {
  return children
    .map(({ id, workflow_name, status, started_at, metadata }) => {
      const { parentNodeId = null, childIndex = null } = readSubrunMetadata(metadata);
      return {
        startedAt: started_at.getTime(),
        subRun: { id, workflow: workflow_name, status, nodeId: parentNodeId, index: childIndex },
      };
    })
    .sort(
      (left, right) =>
        left.startedAt - right.startedAt || (left.subRun.index ?? -1) - (right.subRun.index ?? -1)
    )
    .map(({ subRun }) => subRun);
}
