/**
 * A run's own fields as every read of a run lists them: each run of an item read
 * (`itemRunSchema` extends them) and `runResult()` (`run-result-document.ts`).
 */
import { z } from 'zod';
import { runPack, runPackSchema } from './run-pack';
import { cancelledByNodeSchema, readCancelledByNode } from './schemas/run-terminal-reason';
import { workflowRunStatusSchema } from './schemas/run-status';
import { displayedRunOutcome, type WorkflowRun } from './schemas/workflow-run';

export const runFieldsSchema = z.object({
  id: z.string(),
  /** The name the run started under: `owner/plugin:<entrypoint>` for an installed pack's workflow. */
  workflow: z.string(),
  /** Match your own pack's runs by `pack.key` and `pack.workflow`; null outside a pack or on older runs. */
  pack: runPackSchema.nullable(),
  status: workflowRunStatusSchema,
  /** The outcome the run completed with, of either form; null until it completes. */
  outcome: z.string().nullable(),
  startedAt: z.string().datetime(),
  /** Null while the run has not ended. */
  completedAt: z.string().datetime().nullable(),
  /** The run's own `cancel:` node that ended it, and its reason; null for every other run. */
  cancelledByNode: cancelledByNodeSchema.nullable(),
});

export function runFields(run: WorkflowRun): z.infer<typeof runFieldsSchema> {
  return {
    id: run.id,
    workflow: run.workflow_name,
    pack: runPack(run),
    status: run.status,
    outcome: displayedRunOutcome(run),
    startedAt: run.started_at.toISOString(),
    completedAt: run.completed_at?.toISOString() ?? null,
    cancelledByNode: readCancelledByNode(run.metadata) ?? null,
  };
}
